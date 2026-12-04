// Tokenpull Integrity inside Tokenpull: the vendored tool is unchanged, the view/summary cut-downs carry no text, the CLI exits 0 with flags,
// and the receiver answers /api/integrity from a background run. All data is synthetic, in a temp folder; the live receiver and data are never touched.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { viewOf, summaryOf, runAll, formatView, windowForDays, toolHash, WINDOW_NAMES } from '../src/integrity/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '../src');

// 1. the vendored file is the source file, byte for byte (sidecar records where it came from)
const vend = JSON.parse(fs.readFileSync(path.join(src, 'integrity/VENDORED.json'), 'utf8'));
for (const [f, sha] of Object.entries(vend.files)) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(src, 'integrity', f))).digest('hex'), sha, `${f} differs from VENDORED.json: update both together, never edit a vendored file`);
assert.deepEqual(Object.keys(vend.files).sort(), ['humanlike.mjs', 'integrity.mjs', 'model/human-v1.json']);
assert.ok(!fs.existsSync(path.join(src, 'integrity/crossadapter.mjs')), 'check 5 is dev-only and not vendored');
assert.match(vend.commit, /^[0-9a-f]{7,}$/);
assert.equal(toolHash(), '62deaa86ac08746e'); assert.match(toolHash(), /^[0-9a-f]{16}$/); assert.notEqual(toolHash(), vend.files['integrity.mjs'].slice(0, 16), 'the hash covers all three vendored files');
assert.deepEqual(WINDOW_NAMES, ['7d', '30d', '90d', 'all']);
assert.deepEqual([0, 1, 7, 30, 90].map(windowForDays), ['all', '7d', '7d', '30d', '90d']);

// 2. view and summary: generic over checks, numbers and short codes only, locations as file ordinal + line only, nothing else survives
const SECRET = '/Users/someone/secret-project/SECRET-PROMPT-TEXT';
const rep = { tool: 't', version: '9', hash: 'abc', window: '7d', from: null, to: '2026-01-01T00:00:00Z', population: { requests: 5, sessions: 2, paths: SECRET },
  checks: {
    record_integrity: { flags: 2, score: 0.99, codes: { time_backwards: 2, [SECRET]: 'x' }, sample: [{ code: 'time_backwards', file: 3, line: 9, path: SECRET, text: SECRET }, { code: 'bad', file: SECRET, line: 1 }, { file: 1, line: 1 }], notes: SECRET },
    a_check_added_later: { flags: 0, codes: {}, sample: [], extra: SECRET },
    odd: { flags: 'many', score: 'high', codes: null },
  } };
const v = viewOf(rep), s = summaryOf(v);
assert.deepEqual(Object.keys(v.checks), ['record_integrity', 'a_check_added_later', 'odd'], 'every check in the report is carried, none hardcoded');
assert.deepEqual(v.checks.record_integrity, { flags: 2, score: 0.99, codes: { time_backwards: 2 }, sample: [{ code: 'time_backwards', file: 3, line: 9 }] });
assert.deepEqual(v.checks.odd, { flags: 0, codes: {}, sample: [] });
assert.deepEqual(v.population, { requests: 5, sessions: 2 });
assert.ok(!JSON.stringify(v).includes('SECRET') && !JSON.stringify(s).includes('SECRET'));
assert.ok(!('sample' in s.checks.record_integrity) && !/"(line|file)"/.test(JSON.stringify(s)), 'the snapshot summary has no file ordinals or line numbers');
assert.deepEqual(s.checks.record_integrity, { flags: 2, score: 0.99, codes: { time_backwards: 2 } });
const nr = viewOf({ tool: 't', version: '1', hash: 'h', window: '7d', population: { requests: 1, fromTranscripts: 1, storedOnly: 0, transcriptFiles: 2, note: SECRET }, checks: { source_agreement: { status: 'not_run', reason: SECRET }, double_counting: { flags: 0, codes: {}, dayFingerprints: [{ day: 'x', sha256: SECRET }], fingerprint: SECRET } } });
assert.deepEqual(nr.checks.source_agreement, { flags: 0, status: 'not_run', codes: {}, sample: [] }); assert.match(formatView(nr), /source_agreement\s+not run/);
assert.deepEqual(nr.population, { requests: 1, fromTranscripts: 1, storedOnly: 0, transcriptFiles: 2 });
assert.ok(!JSON.stringify(nr).includes('SECRET') && !/dayFingerprints|sha256/.test(JSON.stringify(nr)), 'day fingerprints and reasons stay out');
assert.match(formatView(v), /record_integrity\s+flags\s+2\s+score 0\.9900\s+time_backwards 2/);

// 3. a synthetic corpus: one clean session and one with a planted problem (a non-JSON line holding secret text, a bad request id)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-test-'));
const proj = path.join(tmp, 'projects', '-secret-project-name'), data = path.join(tmp, 'data');
fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(data);
const now = Date.now(), iso = (ms) => new Date(ms).toISOString();
const rec = (sid, i, req, extra = {}) => [
  { type: 'user', uuid: `u${sid}${i}`, parentUuid: i ? `a${sid}${i - 1}` : null, sessionId: sid, timestamp: iso(now - 3e6 + i * 6e4), message: { role: 'user', content: 'SECRET-PROMPT-TEXT' } },
  { type: 'assistant', uuid: `a${sid}${i}`, parentUuid: `u${sid}${i}`, sessionId: sid, timestamp: iso(now - 3e6 + i * 6e4 + 3e4), requestId: req,
    message: { id: `msg_${String(i).padStart(12, 'M')}${sid}`, model: 'claude-opus-5-5', role: 'assistant', stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 300 + i, cache_read_input_tokens: 20000 + i * 900, cache_creation_input_tokens: 1500 }, ...extra } }];
const lines = (sid, bad) => { const o = []; for (let i = 0; i < 6; i++) o.push(...rec(sid, i, `req_${sid}${String(i).padStart(14, 'R')}`)); if (bad) { o.push('{not json SECRET-PROMPT-TEXT'); o.push(...rec(sid, 9, 'bad-id')); } return o.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'; };
fs.writeFileSync(path.join(proj, 'clean.jsonl'), lines('c', false)); fs.writeFileSync(path.join(proj, 'planted.jsonl'), lines('p', true));
const cfg = { dataDir: data, backfill: { roots: [path.join(tmp, 'projects')] } };
const run = await runAll(cfg, { now });
assert.equal(run.tool, 'tokenpull-integrity'); assert.match(run.hash, /^[0-9a-f]{16}$/); assert.deepEqual(Object.keys(run.windows), WINDOW_NAMES);
const w7 = run.windows['7d'];
assert.ok(w7.checks.record_integrity.flags >= 2, JSON.stringify(w7.checks.record_integrity));
assert.ok(w7.checks.record_integrity.codes.malformed_json >= 1 && w7.checks.record_integrity.sample.length >= 1);
assert.equal(w7.hash, run.hash);
for (const x of w7.checks.record_integrity.sample) assert.deepEqual(Object.keys(x).sort(), ['code', 'file', 'line']);
assert.ok(!/SECRET|secret-project|integrity-test-|msg_|req_/.test(JSON.stringify(run)), 'no text, path or id in a run');

// 4. CLI: exits 0 even with flags; prints one screen or JSON; bad window exits 2
const cli = path.join(src, 'cli.mjs');
const env = { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: data, SIGRANK_OTEL_BACKFILL_ROOTS: path.join(tmp, 'projects'), SIGRANK_OTEL_PORT: '' };
const c1 = spawnSync(process.execPath, [cli, 'integrity', '--window', '30d'], { env, encoding: 'utf8' });
assert.equal(c1.status, 0, c1.stderr); assert.match(c1.stdout, /window 30d/); assert.match(c1.stdout, /record_integrity\s+flags\s+[1-9]/);
const c2 = spawnSync(process.execPath, [cli, 'integrity', '--json'], { env, encoding: 'utf8' });
assert.equal(c2.status, 0, c2.stderr);
const j = JSON.parse(c2.stdout); assert.equal(j.window, '7d'); assert.ok(j.checks.record_integrity.flags >= 2);
assert.ok(!/SECRET|secret-project|integrity-test-/.test(c1.stdout + c2.stdout), 'CLI output carries no text or paths');
const c3 = spawnSync(process.execPath, [cli, 'integrity', '--window', '5d'], { env, encoding: 'utf8' });
assert.equal(c3.status, 2); assert.match(c3.stderr, /--window needs one of/);

// 5. receiver: /api/integrity never waits on the run (pending first), answers ready from the child process, scrubbed; off when disabled; bad days refused
const port = await new Promise((r) => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const n = srv.address().port; srv.close(() => r(n)); }); }), base = `http://127.0.0.1:${port}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const start = async (extra = {}) => {
  const p = spawn(process.execPath, [path.join(src, 'receiver.mjs'), String(port)], { env: { ...env, SIGRANK_OTEL_PORT: String(port), SIGRANK_OTEL_MCP_PATH: path.join(tmp, 'none'), ...extra }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/config'); return p; } catch { await sleep(100); } }
  throw new Error('receiver did not start');
};
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill('SIGTERM'); });
let p = await start();
try {
  assert.equal((await fetch(base + '/api/integrity?days=5')).status, 400);
  const first = await (await fetch(base + '/api/integrity?days=7')).json();
  assert.ok(['pending', 'ready'].includes(first.status));
  let r = first; for (let i = 0; i < 300 && r.status !== 'ready'; i++) { await sleep(200); r = await (await fetch(base + '/api/integrity?days=7')).json(); }
  assert.equal(r.status, 'ready', JSON.stringify(r)); assert.equal(r.window, '7d'); assert.ok(r.ranAt && r.report.checks.record_integrity.flags >= 2);
  assert.ok(r.report.checks.record_integrity.sample.length);
  const sm = await (await fetch(base + '/api/integrity?days=0&summary=1')).json();
  assert.equal(sm.window, 'all'); assert.ok(!('sample' in sm.report.checks.record_integrity));
  const al = await (await fetch(base + '/api/integrity?all=1&summary=1')).json();
  assert.equal(al.status, 'ready'); assert.deepEqual(Object.keys(al.windows), WINDOW_NAMES, 'one answer carries every window');
  assert.ok(al.windows['7d'].checks.record_integrity.flags >= 2 && !JSON.stringify(al).includes('"sample"'), 'summary=1 drops sample locations');
  assert.ok(Object.values((await (await fetch(base + '/api/integrity?all=1')).json()).windows['7d'].checks).some((c) => c.sample.length));
  assert.ok(!/SECRET|secret-project|integrity-test-/.test(JSON.stringify([r, sm, al])), 'the API carries no text or paths');
} finally { await stop(p); }
p = await start({ SIGRANK_OTEL_INTEGRITY: '0' });
try { assert.deepEqual(await (await fetch(base + '/api/integrity?days=7')).json(), { status: 'off', days: 7 }); } finally { await stop(p); }

// 5b. the worker never outlives the receiver: a stopped job kills its child; a stale 'close' cannot clear a newer run; stopping the receiver mid-run leaves no worker
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidsOf = (pat) => spawnSync('pgrep', ['-f', pat], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
const sleeper = path.join(tmp, 'sleeper-worker.mjs'); fs.writeFileSync(sleeper, "process.stdin.resume(); setInterval(() => {}, 1000);");
{
  const { createIntegrityJob } = await import('../src/integrity/job.mjs');
  const job = createIntegrityJob({ worker: sleeper });
  assert.equal(job().status, 'pending'); await sleep(500);
  const [kid] = pidsOf(sleeper); assert.ok(kid && alive(kid), 'the job started its worker');
  job.stop(); await sleep(300); assert.ok(!alive(kid), 'job.stop() kills the running worker');
  assert.equal(job().status, 'pending', 'after stop a new run can start'); await sleep(300);
  job.stop(); await sleep(200); assert.deepEqual(pidsOf(sleeper), []);
}
{
  const big = path.join(tmp, 'big', 'projects', '-p'); fs.mkdirSync(big, { recursive: true }); fs.mkdirSync(path.join(tmp, 'bigdata'));
  fs.writeFileSync(path.join(big, 'big.jsonl'), '{"type":"user","timestamp":"2026-01-01T00:00:00Z"}\n'.repeat(3_000_000));
  const penv = { SIGRANK_OTEL_BACKFILL_ROOTS: path.join(tmp, 'big', 'projects'), SIGRANK_OTEL_DATA_DIR: path.join(tmp, 'bigdata') };
  const pr = await start(penv);
  try {
    fetch(base + '/api/integrity?days=7').catch(() => {}); await sleep(1500);
    const kids = spawnSync('pgrep', ['-P', String(pr.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
    assert.ok(kids.length === 1 && alive(kids[0]), 'a worker is running mid-run');
    await stop(pr); await sleep(500);
    assert.ok(!alive(kids[0]), 'stopping the receiver mid-run leaves no worker process');
  } finally { try { pr.kill('SIGKILL'); } catch {} }
}

// 6. the page and the export carry it: a panel, no hardcoded check names, a summary-only block in snapshots
const html = fs.readFileSync(path.join(src, 'dashboard.html'), 'utf8'), exp = fs.readFileSync(path.join(src, 'export.mjs'), 'utf8');
assert.ok(html.includes('data-v="integrity"') && html.includes('function renderIntegrity') && html.includes('/api/integrity?all=1') && html.includes('data-ik') && html.includes('var(--orange)') && html.includes('var(--lime)'));
const panel = html.slice(html.indexOf('const IWIN'), html.indexOf('const MICON'));
assert.ok(panel.includes('Object.keys(W[w].checks') && /not_run/.test(panel), 'checks and windows come from the data');
assert.ok(!/record_integrity|source_agreement|cache_pumping|double_counting|human_likelihood|cross_adapter/.test(panel), 'the panel iterates the checks it is given');
assert.ok(exp.includes('/api/integrity?all=1&summary=1') && exp.includes("put('/api/integrity?all=1'") && exp.includes('integrity: integrityBlock'), 'snapshots carry the summary block');
// 7. render the panel against fixtures: matrix cells, selection in place, stale-after-error, empty windows, no TypeError
{
  const a = html.indexOf('const IWIN'), b = html.indexOf('\nconst MICON');
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmt = (n, d = 0) => Number(n).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
  const mk = new Function('esc', 'fmt', 'S', `let IN = S.IN, inSel = null; const days = S.days; ${html.slice(a, b)}; return { render: renderIntegrity, sel: () => inSel };`);
  const fx = (o = {}) => ({ status: 'ready', summary: false, ranAt: '2026-12-04T00:00:00Z', seconds: 3, windows: Object.fromEntries(['7d', '30d', '90d', 'all'].map((w) => [w, { tool: 't', version: '1', hash: 'h', window: w, population: { requests: 10, sessions: 2 }, checks: {
    alpha_check: { flags: w === '7d' ? 2 : 0, score: 0.9, codes: { some_code: 2 }, sample: w === '7d' ? [{ code: 'some_code', file: 1234, line: 56789 }] : [] },
    beta_check: { flags: 0, status: 'not_run', codes: {}, sample: [] }, gamma_check: { flags: 0, codes: {}, sample: [], note: 'calibrated on one operator' } } }])), ...o });
  const draw = (IN, days = 7) => { const el = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null }; const r = mk(esc, fmt, { IN, days }); r.render(el); return { html: el.innerHTML, sel: r.sel() }; };
  const ok = draw(fx());
  assert.deepEqual(ok.sel, { k: 'alpha_check', w: '7d' }, 'default is the first flagged cell of the current window');
  assert.match(ok.html, /alpha check/); assert.match(ok.html, />—<\/button>/); assert.match(ok.html, />✓<\/button>/); assert.match(ok.html, /var\(--orange\)/);
  assert.match(ok.html, /file 1,234:56,789|file 1234:56789/); assert.match(ok.html, /Calibrated on one operator/);
  assert.ok(!/Locations are not included/.test(ok.html), 'live view does not claim a snapshot');
  const nosamp = (IN) => ({ ...IN, windows: Object.fromEntries(Object.entries(IN.windows).map(([w, v]) => [w, { ...v, checks: Object.fromEntries(Object.entries(v.checks).map(([k, c]) => [k, { ...c, sample: [] }])) }])) });
  assert.match(draw(nosamp(fx({ summary: true }))).html, /Locations are not included in a shared snapshot/);
  assert.match(draw(nosamp(fx())).html, /No location recorded/);
  const stale = draw({ ...fx(), status: 'error', error: 'the receiver did not answer (HTTP 500)' });
  assert.match(stale.html, /Stale: the receiver did not answer/); assert.match(stale.html, /<table class="imx"/);
  for (const bad of [{ status: 'ready', windows: {} }, { status: 'ready', windows: null }, { status: 'ready', windows: { '7d': { checks: {} } } }, { status: 'pending', windows: null }, { status: 'error', error: 'boom', windows: null }]) assert.doesNotThrow(() => draw(bad), JSON.stringify(bad));
  assert.match(draw({ status: 'error', error: 'boom', windows: null }).html, /The last run failed: boom/);
  assert.match(draw(fx(), 1).html, /24h has no window of its own/);
  assert.match(draw(fx({ windows: { '7d': { ...fx().windows['7d'], checks: { x: { flags: 1, codes: {}, sample: [{ code: '<b>', file: '<i>', line: 1 }] } } } } })).html, /&lt;i&gt;/, 'locations are escaped');
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log('ok (integrity)');
