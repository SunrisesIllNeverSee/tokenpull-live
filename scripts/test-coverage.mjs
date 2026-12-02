// Data coverage: duplicate and gap detection, reconcile (dedupe across rotated months, gap-fill, re-run safety, no receiver restart), the /api/pillars additions,
// retention on the backfill file, and the direct submit rules (turns and provenance sent, 409 on incomplete data, cross-site POST refused). Everything runs in temp folders.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/db.mjs';
import { prune } from '../src/store.mjs';
import { reconcile, formatReport, dropRanges } from '../src/reconcile.mjs';
import { coverageFor } from '../src/coverage.mjs';
import { pillarsView } from '../src/pillars.mjs';
import { submit } from '../src/extras.mjs';
import { createTranscriptIndex, EXCLUDE_TOOLING } from '../src/transcripts.mjs';
import { forget } from '../src/score.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DAY = 864e5, NOW = Date.UTC(2026, 11, 1, 12, 0, 0);   // a fixed "now": 2026-12-01 12:00 UTC
const iso = (ms) => new Date(ms).toISOString();
const nano = (ms) => String(BigInt(ms) * 1000000n);
const line = (r) => JSON.stringify(r) + '\n';
const api = (ms, id, extra = {}) => ({ kind: 'logs', name: 'claude_code.api_request', time: nano(ms), attrs: { 'session.id': 's-live', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 100, cache_read_tokens: 1000, cache_creation_tokens: 50, query_source: 'repl_main_thread', request_id: id, ...extra } });
const prompt = (ms, sid, extra = {}) => ({ kind: 'logs', name: 'claude_code.user_prompt', time: nano(ms), attrs: { 'session.id': sid, prompt_length: 40, ...extra } });
const temp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const write = (f, rows) => fs.writeFileSync(f, rows.map(line).join(''));
const readRows = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const asst = (sid, mid, req, ms, extra = {}) => JSON.stringify({ type: 'assistant', sessionId: sid, timestamp: iso(ms), uuid: `u-${mid}`, requestId: req, ...extra,
  message: { id: mid, model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 50, cache_read_input_tokens: 500, cache_creation_input_tokens: 20 }, content: [{ type: 'text', text: 'ok' }] } });
const user = (sid, uuid, ms, text) => JSON.stringify({ type: 'user', sessionId: sid, timestamp: iso(ms), uuid, message: { role: 'user', content: text } });

// ---- fixture: history (backfill), a rotated month, the live file, and transcripts that show a few requests nobody stored
const dir = temp('coverage-test-'), roots = path.join(dir, 'projects', 'p'); fs.mkdirSync(roots, { recursive: true });
const out = path.join(dir, 'otel.jsonl'), hist = path.join(dir, 'backfill.jsonl'), month = path.join(dir, 'otel-2026-11.jsonl'), dbPath = path.join(dir, 'otel.sqlite');
const T = NOW - 5 * DAY;                                   // 2026-11-26 12:00
write(hist, [prompt(T - 20 * DAY, 'old', { backfill: true }), api(T - 20 * DAY + 1000, 'req_old', { backfill: true, 'session.id': 'old' }),
  api(T - 3 * DAY, 'req_m1', { backfill: true, 'session.id': 's-live' })]);          // re-imported copy of a request that the month file also has (the rotation double count, audit item 23)
write(month, [api(T - 3 * DAY, 'req_m1'), api(T - 3 * DAY + 1000, 'req_m2'), prompt(T - 3 * DAY, 's-live')]);
write(out, [api(T, 'req_l1'), api(T + 1000, 'req_l2'), prompt(T, 's-live'), prompt(T + 5000, 's-live'), api(T + 3600e3, 'req_l2'),
  api(T + 7200e3, 'req_cmp', { query_source: 'compact', output_tokens: 7777 }),                 // a compaction request: not in total or models
  api(T + 7300e3, 'req_ghost', { 'session.id': 'ghost' }),                  // a session with no transcript (an automated one-shot run)
  api(T + 7400e3, 'req_obs', { 'session.id': 's-obs' }),
  api(T + 7500e3, 'req_nosid', { 'session.id': '' })]);                     // no session id: cannot be matched to a transcript, so it stays in the totals                  // a session whose transcript is background tooling   // req_l2 stored twice (a race at the receiver)
// transcripts: the stored requests, plus two requests OTel never got (receiver downtime), one of them from a session telemetry never saw, plus a test run that is skipped
fs.writeFileSync(path.join(roots, 's-live.jsonl'), [
  user('s-live', 'p1', T - 3 * DAY - 1000, 'a prompt before the gap'),
  asst('s-live', 'm1', 'req_m1', T - 3 * DAY), asst('s-live', 'm2', 'req_m2', T - 3 * DAY + 1000), asst('s-live', 'ml1', 'req_l1', T), asst('s-live', 'ml2', 'req_l2', T + 1000),
  asst('s-live', 'mg1', 'req_gap1', T + 2 * DAY), user('s-live', 'p2', T + 2 * DAY - 500, 'typed during the downtime'),
].join('\n') + '\n');
fs.writeFileSync(path.join(roots, 's-new.jsonl'), [user('s-new', 'p3', T + DAY - 500, 'a session telemetry never saw'), asst('s-new', 'mn1', 'req_gap2', T + DAY)].join('\n') + '\n');
fs.writeFileSync(path.join(roots, 's-test.jsonl'), asst('s-test', 'mt1', 'req_test', T + DAY, { entrypoint: 'sdk-cli' }) + '\n');
const obs = path.join(dir, 'projects', '-Users-x--claude-mem-observer-sessions'); fs.mkdirSync(obs, { recursive: true });
fs.writeFileSync(path.join(obs, 's-obs.jsonl'), [user('s-obs', 'po', T, 'observer prompt'), asst('s-obs', 'mo1', 'req_obs_gap', T + DAY)].join('\n') + '\n');   // tooling: never gap-filled, never counted
fs.writeFileSync(path.join(roots, 'fresh.jsonl'), asst('s-live', 'mf1', 'req_fresh', NOW - 60e3) + '\n');   // a minute old: OTel may not have it yet, never counted as missing
const NOWX = NOW;

// ---- dry run: reports, changes nothing
const snapFiles = () => Object.fromEntries([hist, month, out].map((f) => [f, fs.readFileSync(f, 'utf8')]));
const before = snapFiles();
const dry = reconcile({ out, history: hist, roots: [path.join(dir, 'projects')], apply: false, now: NOWX });
assert.deepEqual(snapFiles(), before, 'dry run writes nothing');
assert.equal(dry.dryRun, true); assert.equal(dry.backup, null);
assert.equal(dry.duplicates.found, 2, 'req_m1 (history copy of a month row) and the second req_l2 are extra copies');
assert.equal(dry.duplicates.planned, 1, 'only the history copy is removed'); assert.equal(dry.duplicates.handledAtRead, 1, 'the copy inside otel.jsonl is never rewritten, the index skips it');
assert.equal(dry.added.requests, 3, 'req_gap1, req_gap2 and the sdk-cli run req_test (sigrank-mcp counts those); the one-minute-old request and the tooling request are left out');
assert.equal(dry.coverage.before['all'].complete, false);
assert.equal(dry.coverage.ifApplied['30d'].complete, true, 'once applied, the 30d window is complete: ' + dry.coverage.ifApplied['30d'].reasons.join('; '));
assert.ok(!dry.coverage.before['7d'].complete && dry.coverage.before['7d'].missingRequests === 3);
assert.match(formatReport(dry), /would be removed/);

// ---- the receiver's row index before reconcile: coverage sees the duplicates and the gap
let store = openStore({ dbPath, history: hist, out }); store.syncAll();
const txIndex = createTranscriptIndex({ roots: [path.join(dir, 'projects')], cachePath: path.join(dir, 'transcript-index.json') });
const snap = await txIndex.scanNow();
assert.equal(snap.reqs.size, 8, 'transcripts: 7 requests (sdk-cli run included) + the fresh one; the tooling request is not one of them'); assert.ok(snap.tooling.has('s-obs') && !snap.sessions.has('s-obs') && snap.sessions.has('s-live') && snap.sessions.has('s-test'));
assert.equal(snap.prompts.size, 3, 'typed prompts: p1, p2, p3 (the tooling prompt is not one)'); assert.ok(snap.reqs.has('req_test'), 'sdk-cli runs are in the population, as in sigrank-mcp');
assert.ok(fs.existsSync(path.join(dir, 'transcript-index.json')), 'the index is kept in the data folder');
assert.equal(createTranscriptIndex({ roots: [path.join(dir, 'projects')], cachePath: path.join(dir, 'transcript-index.json') }).snapshot().reqs.size, 8, 'a restart reads the kept copy');
const cov0 = coverageFor(store.rows, snap, { sinceMs: NOW - 7 * DAY, now: NOW });
assert.equal(cov0.complete, false); assert.equal(cov0.duplicates, 0, 'req_l2 twice inside otel.jsonl is skipped by the index; req_m1 (history + month) is 8 days old');
assert.equal(coverageFor(store.rows, snap, { sinceMs: NOW - 30 * DAY, now: NOW }).duplicates, 1, 'the history copy of req_m1 shows in the 30d window'); assert.equal(cov0.missingRequests, 3);
assert.ok(cov0.gapDays.length === 0 || cov0.gapDays.every((d) => d >= iso(NOW - 8 * DAY).slice(0, 10)));
assert.ok(cov0.reasons.some((r) => /not stored/.test(r)));
assert.equal(store.rows.duplicateRequests(0).count, 1);
assert.equal(store.rows.hasRequest('req_m2'), true); assert.equal(store.rows.hasRequest('req_nope'), false);
const v0 = store.rows.version;
// gap days: a day with transcript activity and no stored row at all
const gapSnap = { ...snap, days: new Set([...snap.days, '2026-11-20']) };   // pretend a transcript shows activity on a day with no rows (the fixture's history has rows on day -20 only)
assert.ok(coverageFor(store.rows, gapSnap, { sinceMs: NOW - 30 * DAY, now: NOW }).gapDays.includes('2026-11-20'));
const pend = coverageFor(store.rows, { ready: false, status: 'pending', reqs: new Map(), days: new Set() }, { sinceMs: NOW - 7 * DAY, now: NOW });
assert.equal(pend.complete, false); assert.ok(pend.reasons.some((r) => /still running/.test(r)), 'a pending transcript check is never "complete"');
assert.equal(coverageFor(store.rows, null, { sinceMs: 0, now: NOW }).complete, false);

// ---- apply: rotated-month duplicate removed, gaps filled, backup written, receiver index follows without a restart
const rep = reconcile({ out, history: hist, roots: [path.join(dir, 'projects')], apply: true, now: NOWX });
assert.equal(rep.applied, true); assert.ok(rep.backup && fs.existsSync(path.join(rep.backup, 'backfill.jsonl')) && !fs.existsSync(path.join(rep.backup, 'otel.jsonl')), 'files that change are backed up first; otel.jsonl is not one of them');
assert.equal(rep.duplicates.removed, 1); assert.deepEqual(rep.duplicates.aborted, []);
assert.equal(fs.readFileSync(out, 'utf8'), before[out], 'otel.jsonl is never rewritten');
const ids = (rows) => rows.filter((r) => r.name === 'claude_code.api_request').map((r) => r.attrs.request_id);
const all = [...readRows(hist), ...readRows(month), ...readRows(out)], rids = ids(all);
assert.deepEqual(rids.filter((x, i) => rids.indexOf(x) !== i), ['req_l2'], 'the only repeat left is the copy inside otel.jsonl, which the index skips');
assert.deepEqual(['req_gap1', 'req_gap2', 'req_test'].filter((x) => rids.includes(x)), ['req_gap1', 'req_gap2', 'req_test'], 'downtime requests and the sdk-cli run filled');
assert.ok(!rids.includes('req_fresh') && !rids.includes('req_obs_gap'));
assert.equal(readRows(month).filter((r) => r.attrs?.request_id === 'req_m1').length, 1, 'the live OTel row is the one kept, the history copy went');
assert.ok(!readRows(hist).some((r) => r.attrs?.request_id === 'req_m1'));
// prompts: only from a session telemetry never saw (s-new), not the one typed in a live session after the first live event
const added = readRows(hist).filter((r) => r.name === 'claude_code.user_prompt' && r.attrs['session.id'] === 's-new');
assert.equal(added.length, 1);
assert.ok(!readRows(hist).some((r) => r.name === 'claude_code.user_prompt' && r.time === nano(T + 2 * DAY - 500)), 'a prompt typed in a live session is never added beside live events');
store.refresh(true);   // the running receiver does this every second: no restart
assert.equal(store.rows.duplicateRequests(0).count, 0, 'the receiver index follows the rewritten files');
assert.ok(store.rows.version > v0, 'the row set version moved, so cached answers are rebuilt');
assert.equal(store.rows.hasRequest('req_gap1'), true);
assert.equal(store.count, readRows(hist).length + readRows(month).length + readRows(out).length - 1, 'the repeated request inside otel.jsonl is not indexed twice');
const cov1 = coverageFor(store.rows, snap, { sinceMs: NOW - 7 * DAY, now: NOW });
assert.equal(cov1.complete, true, cov1.reasons.join('; '));
assert.equal(coverageFor(store.rows, snap, { sinceMs: 0, now: NOW }).complete, true);
// re-run: nothing to add or remove, files untouched (audit items 23 and 26: backfill is safe to repeat, also after a month rolled over)
const mid = snapFiles();
const again = reconcile({ out, history: hist, roots: [path.join(dir, 'projects')], apply: true, now: NOWX });
assert.equal(again.added.rows, 0); assert.equal(again.duplicates.planned, 0); assert.equal(again.duplicates.removed, 0); assert.equal(again.backup, null); assert.deepEqual(snapFiles(), mid);

// ---- N2: the first live event and the sessions telemetry saw come from every file, not just otel.jsonl (a month rolled over)
assert.equal(again.stored.cutoffMs, T - 3 * DAY, 'cutoff is the first live event in the rotated month');

// ---- pillars: existing fields intact, new fields added
forget(out); forget(hist);
const view = pillarsView(store.rows, '7d', { tx: txIndex, now: NOW });
for (const k of ['source', 'window', 'sinceMs', 'grade', 'grades', 'total', 'models']) assert.ok(k in view, `existing field ${k}`);
assert.equal(view.source, 'otel-cc'); assert.deepEqual(Object.keys(view.total).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'requests']);
assert.equal(view.turnsSource, 'real'); assert.equal(view.turns, 2, 'typed prompts p2 and p3 fall in the 7d window'); assert.equal(view.sessions, 2);
assert.equal(view.total.requests, 6, '7d: l1, l2, gap1, gap2, the sdk-cli run, the row with no session id. Left out: the compaction request, the session with no transcript, the tooling session');
assert.equal(view.compaction.requests, 1, 'compaction is shown apart'); assert.equal(view.compaction.output, 7777);
assert.equal(view.total.output, 450, 'l1 100 + l2 100 + gap1 50 + gap2 50 + test 50 + no-session 100: the 7,777 compaction tokens are not in it');
for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'requests']) assert.equal(Object.values(view.models).reduce((n, m) => n + m[k], 0), view.total[k], `models sum to total (${k})`);
assert.equal(view.provenance.reported + view.provenance.logged, view.total.requests, 'provenance adds up to the request total');
assert.equal(view.provenance.logged, 3); assert.equal(view.provenance.reported, 3);
assert.equal(typeof view.coverage.complete, 'boolean'); assert.ok(Array.isArray(view.coverage.gapDays) && Array.isArray(view.coverage.reasons));
for (const k of ['windowStartMs', 'firstLiveMs', 'firstAnyMs', 'duplicates']) assert.ok(k in view.coverage, `coverage.${k}`);
assert.equal(pillarsView(store.rows, 'nope'), null);
// all window: typed transcript prompts p1, p2, p3 + the backfilled prompt from before any transcript ('old'); the live prompt events are not what is counted
const vall = pillarsView(store.rows, 'all', { tx: txIndex, now: NOW });
assert.equal(vall.turns, 4); assert.equal(vall.sessions, 3);
// a plain array of rows works the same way as the SQLite row set
const arr = [...store.rows], va = pillarsView(arr, '7d', { tx: txIndex, now: NOW });
assert.deepEqual([va.total, va.turns, va.sessions, va.coverage.complete, va.provenance], [view.total, view.turns, view.sessions, view.coverage.complete, view.provenance]);
// retention: transcripts older than the cutoff are not expected to be stored, windows clamp to it, and reconcile does not bring such rows back
const vr = pillarsView(store.rows, '30d', { tx: txIndex, now: NOW, retentionDays: 3 });
assert.ok(vr.coverage.reasons.some((x) => /retention/.test(x)) && vr.coverage.windowStartMs === NOW - 3 * DAY);
const dr = reconcile({ out, history: hist, roots: [path.join(dir, 'projects')], apply: false, retentionDays: 3, now: NOWX });
assert.ok(dr.coverage.before['7d'].reasons.some((x) => /retention/.test(x)) && dr.coverage.before['30d'].windowStartMs === NOW - 3 * DAY);
// a rescan that fails after a good one marks the snapshot stale: complete is false and the reason says why
const stale = coverageFor(store.rows, { ...snap, stale: true, error: 'boom' }, { sinceMs: NOW - 7 * DAY, now: NOW });
assert.equal(stale.complete, false); assert.ok(stale.reasons.some((x) => /rescan failed \(boom\)/.test(x)));
assert.equal(pillarsView(store.rows, '7d', { tx: null, now: NOW }).turns, null, 'no transcript check, no turns');
assert.equal(pillarsView(store.rows, '7d', { tx: null, now: NOW }).turnsSource, 'none');
const none = pillarsView(openStore({ dbPath: path.join(dir, 'empty.sqlite'), history: path.join(dir, 'h2.jsonl'), out: path.join(dir, 'o2.jsonl') }).rows, '7d', { now: NOW });
assert.equal(none.turns, null); assert.equal(none.turnsSource, 'none'); assert.equal(none.coverage.complete, false);

// ---- retention applies to the backfill file too (audit item 29)
{
  const d2 = temp('coverage-prune-'), o = path.join(d2, 'otel.jsonl'), h = path.join(d2, 'backfill.jsonl');
  write(h, [api(NOW - 40 * DAY, 'a', { backfill: true }), api(NOW - 2 * DAY, 'b', { backfill: true })]); write(o, [api(NOW - 1 * DAY, 'c')]);
  assert.equal(prune(o, 30, NOW), 0, 'without the history path nothing in it is touched');
  assert.equal(prune(o, 30, NOW, h), 1); assert.deepEqual(ids(readRows(h)), ['b']);
  assert.equal(prune(o, 1, NOW, h), 1); assert.ok(fs.existsSync(h), 'the backfill file is emptied, never deleted');
  fs.rmSync(d2, { recursive: true, force: true });
}

// ---- direct submit: same rules as the MCP path. A fake sigrank-mcp checkout, a local ingest server, nothing leaves the machine.
{
  const mcp = temp('coverage-mcp-'); fs.mkdirSync(path.join(mcp, 'submit'), { recursive: true }); fs.mkdirSync(path.join(mcp, 'identity'), { recursive: true });
  fs.writeFileSync(path.join(mcp, 'submit/index.mjs'), `export const buildPayload = (w, p, msgs, id, plat, opts = {}) => ({ window: { type: w }, codename: id.codename, raw_telemetry: { turns_total: opts.turns ?? msgs, sessions_count: opts.sessions ?? 1, tokens_output: p.output }, agent: { snapshot_hash: '' } });\n`);
  fs.writeFileSync(path.join(mcp, 'identity/sign.mjs'), `export const snapshotHash = () => 'h'; export const signPayload = () => 'sig';\n`);
  fs.writeFileSync(path.join(mcp, 'identity/keystore.mjs'), `export const loadIdentity = () => ({ codename: 'test-op', device_id: 'd', operator_id: 'o', agent_version: 'v', public_key: 'k', private_key_pkcs8_b64: 'x' });\n`);
  let got = null;
  const ingest = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)).on('end', () => { got = JSON.parse(b); res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); }); });
  await new Promise((r) => ingest.listen(0, '127.0.0.1', r)); process.env.SIGRANK_API_BASE = `http://127.0.0.1:${ingest.address().port}`;
  const cfg = { mcpPath: mcp, allowSubmit: true, codename: 'test-op' };
  const run = (opts) => submit(store.rows, cfg, { days: 7, tx: txIndex, now: NOW, ...opts });
  // the receiver rows are complete now (above); make a second store that is not
  const d3 = temp('coverage-bad-'), o3 = path.join(d3, 'otel.jsonl'), h3 = path.join(d3, 'backfill.jsonl');
  write(o3, [api(Date.now() - 3600e3, 'x1'), prompt(Date.now() - 3600e3, 's1')]); write(h3, [api(Date.now() - 3000e3, 'x1', { backfill: true })]);   // the same request id in two files
  const bad = openStore({ dbPath: path.join(d3, 'otel.sqlite'), history: h3, out: o3 }); bad.syncAll();
  const dryRes = await submit(bad.rows, cfg, { days: 7, dryRun: true, tx: txIndex, now: Date.now() });
  assert.equal(dryRes.status, 200); assert.equal(dryRes.body.status, 'dry_run'); assert.equal(dryRes.body.publication_eligible, false); assert.ok(dryRes.body.reasons.length);
  assert.equal(dryRes.body.payload.metadata.source, 'otel-cc'); assert.equal(dryRes.body.payload.metadata.turns_source, 'real');
  assert.deepEqual(Object.keys(dryRes.body.payload.metadata.provenance).sort(), ['logged', 'reported']); assert.equal(dryRes.body.payload.metadata.coverage.complete, false);
  assert.equal(dryRes.body.payload.raw_telemetry.turns_total, dryRes.body.turns, 'real turns (typed transcript prompts) are passed to the payload builder, not the request count'); assert.ok(dryRes.body.turns > 0);
  const refused = await submit(bad.rows, cfg, { days: 7, dryRun: false, tx: txIndex, now: Date.now() });
  assert.equal(refused.status, 409); assert.equal(refused.body.status, 'coverage_incomplete'); assert.equal(refused.body.sent, false); assert.ok(refused.body.reasons.some((r) => /more than once/.test(r)));
  assert.equal(got, null, 'nothing was sent');
  // complete data: sent, with provenance and coverage in the metadata
  const okRes = await run({ dryRun: false });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.body).slice(0, 300)); assert.equal(okRes.body.sent, true);
  assert.equal(got.metadata.source, 'otel-cc'); assert.equal(got.metadata.turns_source, 'real'); assert.equal(got.metadata.coverage.complete, true); assert.equal(got.raw_telemetry.turns_total, 2);
  assert.equal(got.metadata.provenance.reported + got.metadata.provenance.logged, view.total.requests);
  await new Promise((r) => ingest.close(r)); delete process.env.SIGRANK_API_BASE;
  bad.close(); fs.rmSync(d3, { recursive: true, force: true }); fs.rmSync(mcp, { recursive: true, force: true });
}
store.close();

// ---- receiver: /api/pillars fields, cross-site POST /api/submit refused. Temp HOME and data folder.
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
{
  const d4 = temp('coverage-recv-'), home = path.join(d4, 'home'); fs.mkdirSync(home, { recursive: true });
  const o4 = path.join(d4, 'otel.jsonl'); write(o4, [api(Date.now() - 8 * DAY, 'q0'), api(Date.now() - 3600e3, 'q1'), prompt(Date.now() - 3600e3, 'sq')]);   // data older than the window start, so the 7d window is reached
  const tp = path.join(d4, 'projects', 'p'); fs.mkdirSync(tp, { recursive: true });
  fs.writeFileSync(tp + '/s-live.jsonl', [user('s-live', 'rp1', Date.now() - 3600e3, 'typed'), asst('s-live', 'rm1', 'q1', Date.now() - 3600e3)].join('\n') + '\n');
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(here, '../src/receiver.mjs'), String(port), o4], { env: { ...process.env, HOME: home, SIGRANK_OTEL_DATA_DIR: d4, SIGRANK_OTEL_BACKFILL_ROOTS: path.join(d4, 'projects'), SIGRANK_OTEL_GIT: '0' }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/config')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
    let p;
    for (let i = 0; i < 50; i++) { p = await (await fetch(base + '/api/pillars?window=7d')).json(); if (p.coverage?.reasons && !p.coverage.reasons.some((r) => /still running/.test(r))) break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(p.source, 'otel-cc'); assert.equal(p.turns, 1); assert.equal(p.sessions, 1); assert.equal(p.turnsSource, 'real');
    assert.deepEqual(p.provenance, { reported: 1, logged: 0 }); assert.equal(p.coverage.complete, true, p.coverage.reasons.join('; '));
    assert.equal((await fetch(base + '/api/pillars?window=bad')).status, 400);
    const evil = await fetch(base + '/api/submit?days=7', { method: 'POST', headers: { origin: 'https://evil.example' } });
    assert.equal(evil.status, 403); assert.match((await evil.json()).error, /cross-site/);
    const site = await fetch(base + '/api/submit?days=7', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(site.status, 403);
    const same = await fetch(base + '/api/submit?days=7', { method: 'POST', headers: { origin: base } });
    assert.notEqual(same.status, 403, 'the dashboard itself is not refused');
  } finally { child.kill(); }
  fs.rmSync(d4, { recursive: true, force: true });
}

// ---- CLI: reconcile --dry-run prints the report and changes nothing
{
  const d5 = temp('coverage-cli-'), home = path.join(d5, 'home'); fs.mkdirSync(home, { recursive: true });
  const o5 = path.join(d5, 'otel.jsonl'); write(o5, [api(Date.now() - 3600e3, 'c1'), api(Date.now() - 3500e3, 'c1')]);
  const r = spawnSync(process.execPath, [path.join(here, '../src/cli.mjs'), 'reconcile', '--dry-run'], { env: { ...process.env, HOME: home, SIGRANK_OTEL_DATA_DIR: d5, SIGRANK_OTEL_BACKFILL_ROOTS: path.join(d5, 'none') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /duplicates: 1 extra row/); assert.match(r.stdout, /0 would be removed, 1 inside otel.jsonl left in place/); assert.match(r.stdout, /coverage now:/); assert.match(r.stdout, /Nothing was changed/);
  assert.equal(readRows(o5).length, 2);
  const w = spawnSync(process.execPath, [path.join(here, '../src/cli.mjs'), 'reconcile'], { env: { ...process.env, HOME: home, SIGRANK_OTEL_DATA_DIR: d5, SIGRANK_OTEL_BACKFILL_ROOTS: path.join(d5, 'none') }, encoding: 'utf8' });
  assert.equal(w.status, 0, w.stderr); assert.equal(readRows(o5).length, 2, 'otel.jsonl is never rewritten: the repeat stays in the file (the index skips it)');
  fs.rmSync(d5, { recursive: true, force: true });
}

// ---- a rewrite is abandoned when the file changed since it was read; the tooling list is sigrank-mcp's, letter for letter
{
  const d6 = temp('coverage-drop-'), f = path.join(d6, 'x.jsonl'); fs.writeFileSync(f, 'a\nb\nc\n');
  const st = fs.statSync(f);
  assert.equal(dropRanges(f, [[2, 4]], st.size, st.ino), true); assert.equal(fs.readFileSync(f, 'utf8'), 'a\nc\n');
  const st2 = fs.statSync(f); fs.appendFileSync(f, 'd\n');
  assert.equal(dropRanges(f, [[0, 2]], st2.size, st2.ino), false, 'grew since it was read'); assert.equal(fs.readFileSync(f, 'utf8'), 'a\nc\nd\n');
  const st3 = fs.statSync(f); fs.renameSync(f, f + '.old'); fs.writeFileSync(f, 'a\nc\nd\n');
  assert.equal(dropRanges(f, [[0, 2]], st3.size, st3.ino), false, 'replaced by another file of the same size');
  fs.rmSync(d6, { recursive: true, force: true });
  assert.equal(EXCLUDE_TOOLING.source, "(^|[/-])(claude-mem|mem0|claude-self-reflect|basic-memory|memento|cipher-mem|memory-keeper)\\b|observer-(sessions|archive)"); assert.equal(EXCLUDE_TOOLING.flags, 'i');
}

// ---- the kept copy of the transcript index is saved at most every few minutes, and the cache stamp moves when the index does
{
  const d7 = temp('coverage-save-'), pr = path.join(d7, 'projects'); fs.mkdirSync(pr, { recursive: true }); const kept = path.join(d7, 'idx.json');
  fs.writeFileSync(path.join(pr, 'a.jsonl'), asst('sa', 'ma1', 'req_a1', NOW - DAY) + '\n');
  const ix = createTranscriptIndex({ roots: [pr], cachePath: kept, saveEvery: 3_600_000 });
  const s0 = ix.stamp; await ix.scanNow(); const s1 = ix.stamp; assert.notEqual(s0, s1); assert.ok(fs.existsSync(kept), 'first save right away');
  const first = fs.readFileSync(kept, 'utf8');
  fs.appendFileSync(path.join(pr, 'a.jsonl'), asst('sa', 'ma2', 'req_a2', NOW - DAY + 1000) + '\n');
  const snapB = await ix.scanNow(); assert.equal(snapB.reqs.size, 2); assert.notEqual(ix.stamp, s1, 'the stamp carries the version');
  assert.equal(fs.readFileSync(kept, 'utf8'), first, 'the second save waits (debounced)');
  fs.rmSync(d7, { recursive: true, force: true });
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('ok (coverage)');
