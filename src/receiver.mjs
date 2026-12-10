#!/usr/bin/env node
// Minimal OTLP/HTTP JSON receiver for Claude Code telemetry.
// Appends every metric datapoint, span, and log record to a JSONL file.
// Usage: node receiver.mjs [port] [out]  (defaults from src/config.mjs)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import v8 from 'node:v8';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { summarize, otelSpan, rowsKey } from './score.mjs';
import { decodeOtlp } from './protobuf.mjs';
import { rotate, prune } from './store.mjs';
import { openStore } from './db.mjs';
import { history as hist } from './history.mjs';
import { sigrankRow } from './sigrank.mjs';
import { pillarsView } from './pillars.mjs';
import { createTranscriptIndex, rootsOf } from './transcripts.mjs';
import { sessionsList, sessionDetail, sessionIds } from './sessions.mjs';
import { loadConfig } from './config.mjs';
import { configureClassifier } from './classify.mjs';
import { usage } from './usage.mjs';
import { deltas, modelDetail, calc, card, artifactCard, submit } from './extras.mjs';
import { gitStatus, gitView } from './git.mjs';
import { createIntegrityJob } from './integrity/job.mjs';
import { windowForDays, summaryOf } from './integrity/index.mjs';
import { artifactView, artifactScan, setTagStore, compactionCounts } from './artifact.mjs';
import { scrub, scrubRes } from './privacy.mjs';
import { makeMasker, loadSalt, guardResponse, ALIAS_RE } from './mask.mjs';
import { mttg, readVerify, verifyStamp, pruneVerify } from './mttg.mjs';
import { readLineage, lineageStamp, loadLineageSalt, sessionHash, pruneLineage } from './lineage.mjs';
import { survival } from './survival.mjs';

const cfg = loadConfig();
configureClassifier(cfg.classify);

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] || cfg.port);
const out = path.resolve(process.argv[3] || cfg.out);
fs.mkdirSync(path.dirname(out), { recursive: true });
// History from transcripts (node backfill.mjs), all strictly before live telemetry began.
const history = path.join(path.dirname(out), 'backfill.jsonl');

// OTLP JSON attribute list -> plain object
const attrs = (list = []) => Object.fromEntries(list.map(({ key, value = {} }) => {
  const v = value.stringValue ?? value.boolValue ?? value.doubleValue ??
    (value.intValue !== undefined ? Number(value.intValue) : undefined) ??
    (value.arrayValue ? value.arrayValue.values : value.kvlistValue);
  return [key, v];
}));
// Identity and content never get written: only attribute keys on the allowlist in privacy.mjs are kept (session.id, token counts, sizes, lengths, enums).
// Everything else, including text, path and command fields and any attribute Claude Code adds later, is dropped before it reaches disk.
const num = (p) => p.asDouble ?? (p.asInt !== undefined ? Number(p.asInt) : undefined);

function flatten(kind, body) {
  const rows = [];
  if (kind === 'metrics') {
    for (const rm of body.resourceMetrics || []) {
      const res = attrs(rm.resource?.attributes);
      for (const sm of rm.scopeMetrics || []) for (const m of sm.metrics || []) {
        const data = m.sum || m.gauge || m.histogram || {};
        for (const p of data.dataPoints || []) rows.push({
          kind, name: m.name, value: num(p) ?? p.sum, temporality: data.aggregationTemporality,
          start: p.startTimeUnixNano, time: p.timeUnixNano, attrs: scrub(attrs(p.attributes)), res: scrubRes(res),
        });
      }
    }
  } else if (kind === 'traces') {
    for (const rs of body.resourceSpans || []) {
      const res = attrs(rs.resource?.attributes);
      for (const ss of rs.scopeSpans || []) for (const s of ss.spans || []) rows.push({
        kind, name: s.name, trace: s.traceId, span: s.spanId, parent: s.parentSpanId,
        start: s.startTimeUnixNano, end: s.endTimeUnixNano, attrs: scrub(attrs(s.attributes)),
        events: (s.events || []).map((e) => ({ name: e.name, attrs: scrub(attrs(e.attributes)) })), res: scrubRes(res),
      });
    }
  } else if (kind === 'logs') {
    for (const rl of body.resourceLogs || []) {
      const res = attrs(rl.resource?.attributes);
      for (const sl of rl.scopeLogs || []) for (const r of sl.logRecords || []) rows.push({
        kind, name: r.body?.stringValue, time: r.timeUnixNano, attrs: scrub(attrs(r.attributes)), res: scrubRes(res),
      });
    }
  }
  return rows;
}

// Public leaderboard via the SignalAF MCP endpoint (read-only), cached 5 min per window.
const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')); } catch { return {}; } })();
const BOARD_URL = 'https://signalaf.com/api/plugins/sigrank/mcp';
const MY_CODENAME = cfg.codename;
const boardCache = new Map();
async function board(win) {
  const hit = boardCache.get(win);
  if (hit && Date.now() - hit.at < 300000) return hit.data;
  try { return await boardFetch(win); }
  catch (e) { if (hit) return hit.data; throw e; } // upstream slow or down: serve the last good copy
}
async function boardFetch(win) {
  const r = await fetch(BOARD_URL, { method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_leaderboard', arguments: { window: win, limit: 25, view: 'total' } } }) });
  const text = await r.text();
  const line = text.split('\n').find((l) => l.startsWith('data:')) || text;
  const payload = JSON.parse(JSON.parse(line.replace(/^data:\s*/, '')).result.content[0].text);
  const entries = (payload.data?.entries || []).map((e) => ({
    rank: e.rank, name: e.display_name, codename: e.codename, cls: e.class_tier, archetype: e.archetype,
    pillars: e.pillars, metrics: e.metrics, ratio: e.operating_ratio,
    you: !!MY_CODENAME && e.codename === MY_CODENAME, observedAt: e.provenance?.observed_at || null, // day-level board snapshot date
  }));
  const data = { window: win, field: entries.length, top: entries[0] || null, you: entries.find((e) => e.you) || null, entries };
  boardCache.set(win, { at: Date.now(), data });
  return data;
}

// SQLite row index (src/db.mjs): derived from the JSONL files, rebuilt from them if missing or corrupt, brought up to date incrementally.
const t0 = performance.now();
const store = openStore({ dbPath: path.join(path.dirname(out), 'otel.sqlite'), history, out, log: (m) => console.log(m) });
// Monthly rollover (never deletes) at start and daily; retention only if retentionDays is set. Files that changed are re-synced right after.
// Verify lines carry no time, so retention keeps those whose result row survives, plus the newest few (src/mttg.mjs pruneVerify).
const maintain = () => { try { rotate(out); prune(out, cfg.retentionDays, Date.now(), history); store.syncAll();
    if (cfg.retentionDays) { const ids = new Set(); for (const r of store.rows) if (r.name === 'claude_code.tool_result' && r.attrs?.tool_use_id) ids.add(r.attrs.tool_use_id); pruneVerify(cfg.verify, ids); }
    if (cfg.retentionDays) pruneLineage(cfg.lineage, Date.now() - cfg.retentionDays * 864e5); store.ledger.close(); } catch (e) { console.error(`[maintain] ${e.message}`); } };
maintain(); setInterval(maintain, 36e5).unref();
// Transcript request index for the coverage check (built in the background; a copy is kept in the data folder).
const tx = createTranscriptIndex({ roots: rootsOf(cfg), cachePath: path.join(path.dirname(out), 'transcript-index.json') });
setTagStore(store.tags); setInterval(() => { try { store.tags.prune(Date.now() - 14 * 864e5); } catch {} }, 36e5).unref();  // resolved live-call tags (id, time, category name) survive a restart; two weeks is plenty
// Request-sized garbage (rows streamed out of SQLite) is short-lived but V8 keeps the grown heap: collect after the startup import and
// 5 s after the last request, so steady RSS tracks live data. Falls back to a no-op if the runtime refuses the flag.
let gc = () => {}; try {  v8.setFlagsFromString('--expose-gc'); gc = vm.runInNewContext('gc'); } catch {}
let gcTimer = null; const gcSoon = () => { clearTimeout(gcTimer); gcTimer = setTimeout(gc, 5000); gcTimer.unref(); };
gc();
console.log(`[db] ${store.count} rows indexed in ${Math.round(performance.now() - t0)} ms${store.rebuilt ? ' (rebuilt)' : ''}`);

const json = (res, code, d) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(d));
const allRows = () => { store.refresh(); return store.rows; };  // stat pass at most once a second; ingest syncs its own append immediately
// Cache responses per URL; recompute only when the row count changed (entries also expire after 60s (windows) or 10 min).
const memo = new Map();
// Bounded by count and bytes (oldest first), so a few big responses cannot pin tens of MB.
const MEMO_MAX = 200, MEMO_BYTES = 32 << 20; let memoBytes = 0;
const sizeOf = (e) => (e.r[2] ? e.r[2].length : 0);
function remember(k, e) {
  const old = memo.get(k); if (old) { memoBytes -= sizeOf(old); memo.delete(k); }
  memo.set(k, e); memoBytes += sizeOf(e);
  while (memo.size > MEMO_MAX || (memoBytes > MEMO_BYTES && memo.size > 1)) { const [fk, fe] = memo.entries().next().value; memo.delete(fk); memoBytes -= sizeOf(fe); }
}
function cached(res, u, make, stamp = '') {
  const local = isLocal(res.req);
  const rows = allRows(), days = Number(u.searchParams.get('days') || 0), k = u.pathname + u.search + stamp + (local ? '' : '|public'), hit = memo.get(k);
  let r = hit && hit.n === rowsKey(rows) && Date.now() - hit.at < (days ? 6e4 : 6e5) ? hit.r : null;
  if (!r) { r = make(rows); if (!local && r[1] === J) r = [r[0], r[1], maskProjects(r[2])]; remember(k, { n: rowsKey(rows), at: Date.now(), r }); }
  res.writeHead(r[0], r[1]).end(r[2]);
}
// Off this machine, project names (cwd folder = repo name) become stable per-process aliases: same project, same alias, no name.
const { mask: maskProjects, sessionAlias, scrubIds } = makeMasker(undefined, loadSalt(path.join(path.dirname(out), 'alias.salt')));
// Alias -> real session id, for the public page's click-through. Only an alias is accepted off this machine.
// Rebuilt when the row index changes size, and once more (at most every 5 s) on a miss, so a rotate or prune that keeps the count the same cannot leave it stale.
// Two ids with the same alias are ambiguous: neither resolves (and it is logged), instead of opening the wrong session.
let aliasMap = { n: '', at: 0, m: new Map() };
function buildAliases(rows) {
  const m = new Map();
  for (const id of sessionIds(rows)) { const al = sessionAlias(id); m.set(al, m.has(al) && m.get(al) !== id ? null : id); if (m.get(al) === null) console.error('[alias] collision on ' + al); }
  aliasMap = { n: rowsKey(rows), at: Date.now(), m };
}
const resolveAlias = (a) => {
  if (!ALIAS_RE.test(a || '')) return null;
  const rows = allRows();
  if (aliasMap.n !== rowsKey(rows)) buildAliases(rows);
  if (!aliasMap.m.has(a) && Date.now() - aliasMap.at > 5000) buildAliases(rows);
  return aliasMap.m.get(a) || null;
};
// git-local shadow counts (src/git.mjs): answered from cache, never waits on git. Same window and OTel-paired span as the dashboard.
let spanMemo = { at: 0 };
const dataSpan = () => { if (Date.now() - spanMemo.at > 6e4) spanMemo = { at: Date.now(), ...otelSpan(allRows()) }; return spanMemo; };
function gitWindows(days) {
  const now = Date.now(), sp = dataSpan(), since = days ? now - days * 864e5 : (isFinite(sp.any) ? sp.any : now - 90 * 864e5);
  const paired = isFinite(sp.otel) && sp.otel > since ? sp.otel : since;  // OTel counters exist only from here; the paired git span matches them
  return { since, paired };
}
const WINDOWS = [0, 1, 7, 30, 90];  // the dashboard's windows: /api/git and /api/artifact start background work per window, so nothing else is accepted
// Integrity checks (src/integrity/): run in a child process, answered from the last finished run.
const integrityJob = cfg.integrity?.enabled ? createIntegrityJob() : null;
// The worker child must not outlive the receiver.
process.on('exit', () => integrityJob?.stop());
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { integrityJob?.stop(); process.exit(128 + (sig === 'SIGINT' ? 2 : 15)); });
const J = { 'content-type': 'application/json' };
const ok = (d, code = 200) => [code, J, JSON.stringify(d)];

// Read-only from anywhere but this machine: a tunnel or proxy (Host not loopback) gets the dashboard and GET /api/*
// only. No OTLP ingest, no submit, no config. Claude Code always posts to 127.0.0.1, so local ingest is unaffected.
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const isLocal = (req) => LOCAL_HOST.test(req.headers.host || '') && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'];

// No Origin (curl, the CLI) is fine; a browser request must come from a loopback page, and never be marked cross-site.
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const sameOrigin = (req) => {
  const o = req.headers.origin, site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return !o || LOCAL_ORIGIN.test(o);
};

http.createServer(async (req, res) => {
  gcSoon();
  const u = new URL(req.url, 'http://x');
  // Off this machine nothing carries a real session id: every body is scrubbed on the way out, whatever route produced it (src/mask.mjs guardResponse).
  if (!isLocal(req)) guardResponse(res, scrubIds);
  if (!isLocal(req) && (req.method !== 'GET' || u.pathname === '/api/config')) { req.resume(); return json(res, 403, { error: 'read-only outside localhost' }); }
  if (req.method === 'POST' && u.pathname === '/api/submit') {
    // A web page open in the browser can POST to 127.0.0.1 (the Host header is loopback): browsers still send Origin / Sec-Fetch-Site, so a cross-site request is refused here.
    if (!sameOrigin(req)) { req.resume(); return json(res, 403, { error: 'cross-site request refused' }); }
    tx.scan();
    try { const r = await submit(allRows(), cfg, { days: Number(u.searchParams.get('days') || 0), dryRun: u.searchParams.get('dryRun') !== '0', tx }); json(res, r.status, r.body); }
    catch (e) { console.error(`[submit] ${e.stack}`); json(res, 500, { error: e.message }); }
    req.resume(); return;
  }
  if (req.method === 'GET') {
    const days = Number(u.searchParams.get('days') || 0);
    const sinceMs = days ? Date.now() - days * 864e5 : 0;
    try {
      // Daily ledger (src/ledger.mjs): stored totals per day / ISO week / month, existing field names only. Local only (no tunnel).
      if (u.pathname === '/api/ledger') {
        if (!isLocal(req)) return json(res, 403, { error: 'local only' });
        const unit = u.searchParams.get('unit') || 'day';
        if (!['day', 'week', 'month'].includes(unit)) return json(res, 400, { error: 'unit must be day|week|month' });
        allRows();
        return json(res, 200, { unit, rows: store.ledger.periods(unit, u.searchParams.get('from') || '', u.searchParams.get('to') || '\uffff') });
      }
      // Time to green (src/mttg.mjs): verify runs from the local hook joined to Bash results by tool_use_id. Counts and durations only; not part of /api/pillars.
      if (u.pathname === '/api/verify') return cached(res, u, (rows) => ok(mttg(rows, readVerify(cfg.verify), { sinceMs })), `|v${verifyStamp(cfg.verify)}`);
      // Edit survival (src/survival.mjs): share of accepted added lines still present after later edits, from the opt-in lineage hook (hashes only). Verification (D-10) sits beside it, never inside it. Local only; not part of /api/pillars.
      if (u.pathname === '/api/survival') {
        if (!isLocal(req)) return json(res, 403, { error: 'local only' });
        return cached(res, u, (rows) => {
          const salt = loadLineageSalt(cfg.lineageSalt, { create: false }), v = mttg(rows, readVerify(cfg.verify), { sinceMs });
          return ok(survival(readLineage(cfg.lineage), rows, { sinceMs, verify: v, sessionKey: salt ? (id) => sessionHash(salt, id) : null }));
        }, `|l${lineageStamp(cfg.lineage)}|v${verifyStamp(cfg.verify)}`);
      }
      if (u.pathname === '/api/deltas') return cached(res, u, (rows) => ok(deltas(rows)));
      if (u.pathname === '/api/model') return cached(res, u, (rows) => {
        const d = modelDetail(rows, u.searchParams.get('name') || '', { sinceMs, windowDays: days });
        return ok(d || {}, d ? 200 : 404);
      });
      if (u.pathname === '/api/calc') return cached(res, u, (rows) => ok(calc(rows, Number(u.searchParams.get('target')) || 0, { sinceMs })));
      if (u.pathname === '/card.svg') return cached(res, u, (rows) => [200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=60' },
        card(rows, hist(rows).dailies, { days, theme: u.searchParams.get('theme'), name: cfg.codename })]);
      if (u.pathname === '/artifact-card.svg') { const w = gitWindows(days);
        return res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=60' }).end(artifactCard({ days, ...artifactView(allRows(), { since: w.since, paired: w.paired }) }, { days, theme: u.searchParams.get('theme') })); }
      if (u.pathname === '/api/sessions' || u.pathname === '/api/session') {
        artifactScan();  // compaction counts come from the transcript read (src/artifact.mjs); starts it if it is stale, never waits on it
        const compacts = compactionCounts(sinceMs);
        return cached(res, u, (rows) => {
          // Off this machine a session is asked for by its alias only; a real id is never accepted there.
          const id = isLocal(req) ? u.searchParams.get('id') : resolveAlias(u.searchParams.get('id'));
          const d = u.pathname === '/api/sessions' ? sessionsList(rows, { sinceMs, compacts }) : (id ? sessionDetail(rows, id, { sinceMs, compacts }) : null);
          return ok(d || {}, d ? 200 : 404);
        }, `|c${compacts?.v ?? ''}`);
      }
      if (u.pathname === '/api/sigrank') {
        // sigrank-mcp is optional. Without it (or for 24h) the YOU row is computed from live OTel counts for the selected window.
        if (days !== 1 && cfg.mcpPath) return json(res, 200, sigrankRow(days));
        const t = summarize(allRows(), { sinceMs, windowDays: days }).total;
        return json(res, 200, { window: days === 1 ? '24h' : days ? `${days}d` : 'all', source: 'otel', grade: 'computed', inputs: t.grade, inputGrades: t.grades, row: t.board.logged, t: { output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, requests: t.requests, cost: t.cost } });
      }
      if (u.pathname === '/api/git') {
        if (!WINDOWS.includes(days)) return json(res, 400, { error: 'days must be one of 0, 1, 7, 30, 90' });
        const w = gitWindows(days), local = isLocal(req), whole = gitStatus(cfg, w.since, `w${days}`), same = w.paired === w.since;
        return json(res, 200, { grade: 'git-local', rules: 'docs/git-counting-rules.md', days, window: gitView(whole, { local }),
          paired: { same, ...(same ? gitView(whole, { local }) : gitView(gitStatus(cfg, w.paired, `p${days}`), { local })) } });
      }
      // Tier-2 derived artifact measurement (src/artifact.mjs): class x day aggregates from transcript edit payloads. Answers from cache, never waits on the scan.
      if (u.pathname === '/api/artifact') {
        if (!WINDOWS.includes(days)) return json(res, 400, { error: 'days must be one of 0, 1, 7, 30, 90' });
        const w = gitWindows(days), body = JSON.stringify({ days, ...artifactView(allRows(), { since: w.since, paired: w.paired, days }) });
        return res.writeHead(200, J).end(isLocal(req) ? body : maskProjects(body)); }  // off this machine: project folder names become aliases
      // Integrity checks (src/integrity/): counts, scores and file ordinal + line per check, for one window. Never waits on the run: status is pending until the first one finishes.
      if (u.pathname === '/api/integrity') {
        const summary = u.searchParams.get('summary') === '1';
        if (u.searchParams.get('all') === '1') {   // every window in one answer (the run covers them all): what the Integrity matrix reads
          if (!integrityJob) return json(res, 200, { status: 'off' });
          const s = integrityJob(), ws = s.run?.windows;
          return json(res, 200, { status: s.status, refreshing: s.refreshing, startedAt: s.startedAt, error: s.error, summary, ranAt: s.run?.ranAt ?? null, seconds: s.run?.seconds ?? null,
            windows: ws ? Object.fromEntries(Object.entries(ws).map(([k, v]) => [k, summary ? summaryOf(v) : v])) : null });
        }
        if (!WINDOWS.includes(days)) return json(res, 400, { error: 'days must be one of 0, 1, 7, 30, 90' });
        if (!integrityJob) return json(res, 200, { status: 'off', days });
        const w = windowForDays(days), s = integrityJob(), v = s.run?.windows?.[w];
        return json(res, 200, { status: s.status, refreshing: s.refreshing, startedAt: s.startedAt, error: s.error, days, window: w, ranAt: s.run?.ranAt ?? null, seconds: s.run?.seconds ?? null,
          report: v ? (summary ? summaryOf(v) : v) : null }); }
      // Claude Code's own /usage panel numbers, reproduced from transcripts.
      if (u.pathname === '/api/usage') return json(res, 200, usage(days));
      if (u.pathname === '/api/summary') return cached(res, u, (rows) => ok({ ...summarize(rows, { sinceMs, windowDays: days }), ...hist(rows) }));
      // Board-comparable pillars for sigrank-mcp's `otel` source (logged input; harness calls excluded, like transcripts).
      // Also: real turns and sessions, how much was reported live vs rebuilt from transcripts, and whether the stored data is complete (src/pillars.mjs). The transcript check runs
      // in the background; the cache key carries its state, so the answer is rebuilt when the check finishes.
      if (u.pathname === '/api/pillars') { tx.scan(); return cached(res, u, (rows) => {
        const window = u.searchParams.get('window') || '7d';
        const body = pillarsView(rows, window, { tx, retentionDays: cfg.retentionDays });
        return body ? ok(body) : ok({ error: 'window must be 7d|30d|90d|all' }, 400);
      }, tx.stamp); }
      if (u.pathname === '/api/config') return json(res, 200, { port, dataDir: cfg.dataDir, out, codename: cfg.codename, cascadePath: cfg.cascadePath,
        retentionDays: cfg.retentionDays, allowSubmit: cfg.allowSubmit, sigrankMcp: !!cfg.mcpPath, version: pkg.version });
    } catch (e) { console.error(`[${u.pathname}] ${e.stack}`); return json(res, 500, { error: e.message }); }
    if (u.pathname === '/api/board') {
      const win = { 1: '7d', 7: '7d', 30: '30d', 90: '90d', 0: 'all' }[u.searchParams.get('days') || '7'] || '7d';
      try { const d = await board(win); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(d)); }
      catch (e) { console.error(`[board] ${e.message}`); res.writeHead(502).end('{}'); }
      return;
    }
    if (['/docs/git-counting-rules.md', '/docs/artifact-measurement.md', '/docs/classification.md', '/docs/cost-estimate.md'].includes(u.pathname)) {
      try { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(fs.readFileSync(path.join(here, '..', 'docs', path.basename(u.pathname)))); }
      catch { res.writeHead(404).end(); }
      return;
    }
    if (u.pathname === '/' || u.pathname === '/dashboard') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });  // always revalidate: the page changes with the code
      res.end(fs.readFileSync(path.join(here, 'dashboard.html')));
      return;
    }
  }
  const kind = { '/v1/metrics': 'metrics', '/v1/traces': 'traces', '/v1/logs': 'logs' }[req.url];
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (!kind || req.method !== 'POST') { res.writeHead(404).end(); return; }
    const type = req.headers['content-type'] || '', proto = /protobuf/.test(type);
    if (!proto && !type.includes('json')) {
      console.error(`[${kind}] got ${type}; use http/json or http/protobuf`);
      res.writeHead(415).end(); return;
    }
    try {
      let body = Buffer.concat(chunks);
      const enc = (req.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip' || enc === 'x-gzip') body = zlib.gunzipSync(body, { maxOutputLength: 256 << 20 });
      else if (enc === 'deflate') body = zlib.inflateSync(body, { maxOutputLength: 256 << 20 });
      else if (enc && enc !== 'identity') { res.writeHead(415).end(); return; }
      const rows = flatten(kind, proto ? decodeOtlp(kind, body) : JSON.parse(body.toString('utf8')));
      // Hook/plugin bookkeeping is ~40% of volume and unused by scoring; skip it.
      const keep = rows.filter((r) => !/claude_code\.(hook_|plugin_loaded|mcp_server_connection|managed_settings)/.test(r.name || ''));
      if (keep.length) { fs.appendFileSync(out, keep.map((r) => JSON.stringify(r)).join('\n') + '\n'); store.syncFile(out); }
      proto ? res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end() : res.writeHead(200, J).end('{}');
    } catch (e) {
      console.error(`[${kind}] bad payload: ${e.message}`);
      res.writeHead(400).end();
    }
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`tokenpull-otel receiver on http://127.0.0.1:${port} (dashboard at /) -> ${out}`);
  setTimeout(() => { try { gitStatus(cfg, gitWindows(7).since, 'w7'); artifactScan(); tx.scan(); } catch {} }, 2000).unref();  // warm the 7d git count in the background
});
