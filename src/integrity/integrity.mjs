#!/usr/bin/env node
// Tokenpull Integrity: checks 1 (record integrity), 2 (source agreement), 3 (human likelihood, humanlike.mjs), 4 (cache pumping),
// 5 (cross-adapter, crossadapter.mjs), 6 (double counting).
// Read-only. Reads Claude Code transcripts and Tokenpull's stored OTel rows; writes one JSON report per window.
// Reports carry counts, scores and flags with a file ordinal and a 1-based line number. Never prompt text, paths, session ids or user ids.
// A flag means "worth a look", not "cheating". See ../DESIGN.md.
//
//   node integrity.mjs run   [--roots a:b] [--data DIR] [--out DIR] [--now ISO] [--max-flags N]
//   node integrity.mjs where <ordinal> --report FILE [--roots a:b]   prints the local path for a file ordinal (this machine only; never written to a report)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const TOOL = 'tokenpull-integrity';
export const VERSION = '0.1.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY = 864e5, GRACE_MS = 10 * 60e3;
export const WINDOWS = { '7d': 7, '30d': 30, '90d': 90, all: 0 };

// ---- thresholds (every one is reported in the output so a run can be reproduced) ----
export const T = {
  backwardsMs: 60e3,          // check 1: a record more than this earlier than the latest record before it in the same file
  futureMs: 10 * 60e3,        // check 1: a record dated more than this after the run
  maxContext: 1_000_000,      // check 1: input + cache_read + cache_creation above this is impossible for any current model
  maxOutput: 128_000,         // check 1: output above this is impossible
  driftAbs: 100, driftRel: 0.01, // check 2: a matched request whose token fields differ by more than both of these
  unverifiedShare: 0.10,      // check 2: transcript-only requests or tokens above this share of the live-covered window
  gapShare: 0.02,             // check 2: tokens in sessions with no telemetry at all (receiver off) above this share of the window
  otelOnlyShare: 0.02,        // check 2: tokens in stored OTel rows no transcript shows, above this share of the window
  robustZ: 3.5,               // check 4: robust z (median/MAD of log values) far outside the operator's own range
  madFloor: 0.05,             // check 4: minimum spread (log10 units) for the robust z
  minUnits: 8,                // check 4: fewer sessions or days than this: no outlier test (too little of the operator's own range)
  minSessionReqs: 20,         // check 4: sessions with fewer requests are pooled per UTC day
  resendRun: 5,               // check 4: this many consecutive requests re-sending the same context (within resendTol) with output <= resendMaxOut
  resendTol: 0.01,
  resendMaxOut: 50,
  loopShare: 0.02,            // check 4: tokens in cross-session re-send loops above this share of the window
  replayMinReqs: 10,          // check 6: sessions with at least this many requests are compared by their token sequence
};

// ---- same population rules as Tokenpull (sigrank-otel src/transcripts.mjs) ----
const EXCLUDE_TOOLING = /(^|[/-])(claude-mem|mem0|claude-self-reflect|basic-memory|memento|cipher-mem|memory-keeper)\b|observer-(sessions|archive)/i;
const isSubagentPath = (rel) => /(^|[/\\])subagents[/\\]/.test(rel);
// Any Claude model id: first-party, dated 2024 ids, Bedrock (anthropic.claude-…-v2:0), Vertex (…@date), gateway prefixes. Other models are context.
const CLAUDE_MODEL = /claude-[a-z0-9]/i;
const idShape = (id) => String(id).replace(/[A-Za-z0-9]+/g, 'x');
const sourceOf = (q = '') => (!q || q === 'main' || q === 'sdk' || q.startsWith('repl_main')) ? 'you'
  : (q.startsWith('agent:') || q.includes('subagent')) ? 'subagents' : q.includes('compact') ? 'compaction' : 'harness';

const home = (p) => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));
function defaultData() {
  try { const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/sigrank-otel/config.json'), 'utf8')); if (c.dataDir) return home(c.dataDir); } catch {}
  return path.join(os.homedir(), '.local/share/sigrank-otel');
}
// Same walk as Tokenpull's walkSync: real directories are walked, symlinked directories are not, and a symlinked .jsonl file is read.
export function listTranscripts(roots) {
  const out = [];
  const walk = (d, root) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, root); else if (e.name.endsWith('.jsonl')) out.push([p, p.slice(root.length + 1), e.isSymbolicLink()]);
    }
  };
  for (const r of roots) walk(r, r);
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out.filter(([, rel]) => !EXCLUDE_TOOLING.test(rel));
}
export const fileListHash = (files) => sha(files.map(([p]) => p).join('\n')).slice(0, 16);

// JSONL lines split on "\n" only, like Tokenpull. (node:readline also breaks on U+2028/U+2029, which are legal inside JSON strings.)
export async function* jsonlLines(file) {
  let carry = '';
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 })) {
    const parts = (carry + chunk).split('\n'); carry = parts.pop();
    yield* parts;
  }
  if (carry) yield carry;
}
const num = (v) => (typeof v === 'number' ? v : v == null ? 0 : Number(v));
const isCount = (v) => v == null || (Number.isInteger(v) && v >= 0);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tok = (q) => q.in + q.out + q.cr + q.cc;
const limitCodes = (q) => { const c = [], ctx = q.in + q.cr + q.cc; if (ctx > T.maxContext) c.push('context_over_limit'); if (q.out > T.maxOutput) c.push('output_over_limit'); if (q.out > 0 && ctx === 0) c.push('output_without_input'); return c; };

// ---------------- pass A: transcripts ----------------
export async function readTranscripts(files, { onFile, now = Date.now() } = {}) {
  const reqs = new Map();      // requestId -> { ms, model, in, out, cr, cc, done, f, l, sid, mid, sub, n, nf }
  const recs = [];             // check 1 flags: [check, code, f, l, ms]
  const msgToReq = new Map(); let zeroCopies = 0, nonClaude = 0, noTimeOrModel = 0, symlinked = 0;
  const stats = { files: files.length, lines: 0, records: 0, malformed: 0, subagentFiles: 0, sessions: new Set() };
  for (let f = 0; f < files.length; f++) {
    const [file, rel, link] = files[f]; const sub = isSubagentPath(rel); if (sub) stats.subagentFiles++; if (link) symlinked++;
    const uuids = new Map(); let maxMs = 0, lastMs = 0, l = 0; const pendingParents = [], ids = [];
    for await (const line of jsonlLines(file)) {
      l++; if (!line.trim()) continue; stats.lines++;
      let r; try { r = JSON.parse(line); } catch { stats.malformed++; recs.push(['record', 'malformed_json', f, l, lastMs || -1]); continue; }
      if (!r || typeof r !== 'object') continue;
      stats.records++;
      const ms = Date.parse(r.timestamp || '') || 0;
      if (r.sessionId) stats.sessions.add(r.sessionId);
      if (ms) {
        lastMs = ms;
        if (ms > now + T.futureMs) recs.push(['record', 'time_in_future', f, l, now]);
        // Attachments carry the time of the thing attached, not of the record, so they are not held to file order.
        else if (maxMs && ms < maxMs - T.backwardsMs && r.type !== 'attachment') recs.push(['record', 'time_backwards', f, l, ms]);
        if (ms > maxMs && ms <= now + T.futureMs) maxMs = ms;
      }
      if (r.uuid) {
        const h = sha(line).slice(0, 16), o = uuids.get(r.uuid);
        if (o && o !== h) recs.push(['record', 'uuid_conflict', f, l, ms]);
        if (!o) uuids.set(r.uuid, h);
      }
      if (r.parentUuid) pendingParents.push([r.parentUuid, l, ms]);
      if (r.type !== 'assistant' || !r.message?.usage) continue;
      const m = r.message, u = m.usage, id = r.requestId;
      if (m.model === '<synthetic>') continue;
      if (!id || !m.id) { recs.push(['record', 'usage_without_ids', f, l, ms]); continue; }
      // Tokenpull's requestOf() drops records without a time or a model: they are never scored, so they are counted, not checked.
      if (!ms || !m.model) { noTimeOrModel++; continue; }
      ids.push([idShape(id), idShape(m.id), l, ms]);
      if (!CLAUDE_MODEL.test(m.model)) nonClaude++;
      if (![u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens].every(isCount)) recs.push(['record', 'bad_token_value', f, l, ms]);
      const q = { ms, model: m.model, in: num(u.input_tokens), out: num(u.output_tokens), cr: num(u.cache_read_input_tokens), cc: num(u.cache_creation_input_tokens),
        done: m.stop_reason != null, f, l, sid: r.sessionId || '', mid: m.id, sub, n: 1, nf: 1, lastF: f };
      for (const c of limitCodes(q)) recs.push(['record', c, f, l, ms]);
      const om = msgToReq.get(m.id); if (om && om !== id) recs.push(['record', 'message_id_reused', f, l, ms]); else if (!om) msgToReq.set(m.id, id);
      const o = reqs.get(id), zero = tok(q) === 0;
      if (!o) { q.zero = zero; reqs.set(id, q); continue; }
      o.n++; if (o.lastF !== f) { o.nf++; o.lastF = f; }
      if (q.ms < o.ms) o.ms = q.ms;   // the earliest copy dates the request, as in Tokenpull
      if (o.mid !== q.mid) recs.push(['record', 'request_id_reused', f, l, ms]);
      // Copies of one request (one record per content block, resumed/forked/rewound sessions): finished copies must agree on usage.
      // Copies written with all-zero usage (seen in forked and rewound files) are counted, not compared, and never replace real numbers.
      if (zero) { zeroCopies++; continue; }
      if (o.zero) { Object.assign(o, { in: q.in, out: q.out, cr: q.cr, cc: q.cc, done: q.done, zero: false }); continue; }
      if (o.done && q.done && (o.in !== q.in || o.out !== q.out || o.cr !== q.cr || o.cc !== q.cc)) recs.push(['record', 'usage_conflict', f, l, ms]);
      if (q.done && (!o.done || q.out > o.out)) Object.assign(o, { in: q.in, out: q.out, cr: q.cr, cc: q.cc, done: true });
    }
    // A parent that never appears in the file. Compaction and session starts use parentUuid null, so they are not counted here.
    for (const [p, pl, pms] of pendingParents) if (!uuids.has(p)) recs.push(['record', 'broken_parent_chain', f, pl, pms || maxMs]);
    // Ids are checked against the shape the rest of the same file uses (first-party, Bedrock, Vertex and gateways differ).
    if (ids.length >= 3) for (const k of [0, 1]) {
      const cnt = new Map(); for (const x of ids) cnt.set(x[k], (cnt.get(x[k]) || 0) + 1);
      const major = [...cnt].sort((a, b) => b[1] - a[1])[0][0];
      for (const x of ids) if (x[k] !== major) recs.push(['record', k ? 'odd_message_id' : 'odd_request_id', f, x[2], x[3]]);
    }
    for (const r of recs) if (r[4] === -1) r[4] = maxMs;
    onFile?.(f);
  }
  return { reqs, recs, files: files.length, stats: { ...stats, sessions: stats.sessions.size, zeroUsageCopies: zeroCopies, nonClaudeModelRequests: nonClaude, droppedNoTimeOrModel: noTimeOrModel, symlinkedFiles: symlinked } };
}

// ---------------- pass B: stored OTel rows ----------------
export function otelFiles(dataDir) {
  let names = []; try { names = fs.readdirSync(dataDir); } catch {}
  const months = names.filter((n) => /^otel-\d{4}-\d{2}\.jsonl$/.test(n)).sort();
  return ['backfill.jsonl', ...months, 'otel.jsonl'].map((n) => path.join(dataDir, n)).filter((p) => fs.existsSync(p));
}
export async function readOtel(paths) {
  const rows = new Map();   // request_id -> { ms, in, out, cr, cc, live, src, sid, copies, liveCopies, disagree }
  let firstLive = Infinity; const liveMinutes = new Set(); const st = { files: paths.length, apiRows: 0, liveRows: 0, backfillRows: 0 };
  for (const p of paths) {
    for await (const line of jsonlLines(p)) {
      if (!line.trim()) continue;
      const isApi = line.includes('"claude_code.api_request"');
      if (!isApi && !line.includes('"kind":"logs"')) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      const a = r?.attrs; if (!a) continue;
      let ms = 0; try { ms = Number(BigInt(r.time || r.end || 0) / 1000000n); } catch {} if (!ms) ms = Date.parse(a['event.timestamp'] || '') || 0;
      const live = !a.backfill;
      if (live && ms) { if (ms < firstLive) firstLive = ms; liveMinutes.add(Math.floor(ms / 60e3)); }
      if (!isApi || !a.request_id) continue;
      st.apiRows++; live ? st.liveRows++ : st.backfillRows++;
      const q = { ms, in: num(a.input_tokens), out: num(a.output_tokens), cr: num(a.cache_read_tokens), cc: num(a.cache_creation_tokens), live, src: sourceOf(a.query_source), sid: a['session.id'] || '' };
      const o = rows.get(a.request_id);
      if (!o) { rows.set(a.request_id, { ...q, copies: 1, liveCopies: live ? 1 : 0, disagree: false }); continue; }
      o.copies++;
      if (live) {
        if (o.live && (o.in !== q.in || o.out !== q.out || o.cr !== q.cr || o.cc !== q.cc)) o.disagree = true;
        o.liveCopies++; if (!o.live) Object.assign(o, q);
      }
    }
  }
  return { rows, firstLive: isFinite(firstLive) ? firstLive : null, liveMinutes, stats: st };
}

// ---------------- robust outliers ----------------
const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export function robustZ(values) {
  const med = median(values), mad = median(values.map((v) => Math.abs(v - med)));
  const m = Math.max(mad, T.madFloor);   // identical units give MAD 0; the floor keeps the test alive
  return { med, mad, n: values.length, z: (v) => (values.length >= T.minUnits ? (0.6745 * (v - med)) / m : 0) };
}
export const yieldOf = (t) => (t.in > 0 ? (t.cr * t.out) / (t.in * t.in) : null);
const near = (a, b) => Math.abs(a - b) <= T.resendTol * Math.max(a, b);

// ---------------- checks for one window ----------------
export function evaluate({ tx, otel, windowName, now, maxFlags = 200, human = null, crossAdapter = null }) {
  const days = WINDOWS[windowName], since = days ? now - days * DAY : 0;
  const inWin = (ms) => ms && ms >= since && ms <= now;
  const winReqs = [...tx.reqs].filter(([, q]) => inWin(q.ms));
  const cap = (arr) => arr.slice(0, maxFlags).map(([code, f, l, extra]) => ({ code, file: f, line: l, ...(extra || {}) }));
  const ratio = (a, b) => (b ? +(a / b).toFixed(4) : null);

  // The scored set: what Tokenpull's stored rows count. Every transcript request, with the live OTel numbers where the transcript only
  // has a streaming-start copy, plus stored OTel rows no transcript shows (harness calls are not scored by Tokenpull, so not here either).
  const scored = new Map();
  for (const [id, q] of winReqs) {
    const o = otel?.rows.get(id), useOtel = o && !q.done;
    scored.set(id, { ms: q.ms, sid: q.sid, f: q.f, l: q.l, in: useOtel ? o.in : q.in, out: useOtel ? o.out : q.out, cr: useOtel ? o.cr : q.cr, cc: useOtel ? o.cc : q.cc, from: 'transcript' });
  }
  const otelOnly = [];
  if (otel) for (const [id, o] of otel.rows) {
    if (o.src === 'harness' || !inWin(o.ms) || tx.reqs.has(id)) continue;
    const s = { ms: o.ms, sid: o.sid, f: null, l: null, in: o.in, out: o.out, cr: o.cr, cc: o.cc, from: 'otel', src: o.src };
    scored.set(id, s); otelOnly.push(s);
  }
  const S = [...scored.values()], totalTok = S.reduce((a, q) => a + tok(q), 0);

  // ---- check 1: record integrity ----
  // File-level codes (one flag per file, with the record count and first line); request-level codes are one flag per record.
  const FILE_LEVEL = new Set(['malformed_json', 'time_backwards', 'broken_parent_chain', 'odd_request_id', 'odd_message_id']);
  const c1raw = tx.recs.filter(([, , , , ms]) => inWin(ms)), c1records = {}, grouped = new Map(), c1 = [];
  for (const [, code, f, l] of c1raw) {
    c1records[code] = (c1records[code] || 0) + 1;
    if (!FILE_LEVEL.has(code)) { c1.push([code, f, l]); continue; }
    const k = code + ':' + f, g = grouped.get(k); if (g) g[3].records++; else { const e = [code, f, l, { records: 1 }]; grouped.set(k, e); c1.push(e); }
  }
  // Stored rows with no transcript get the same impossible-number limits (no file or line to point at).
  for (const q of otelOnly) for (const c of limitCodes(q)) { c1.push(['stored_' + c, null, null]); c1records['stored_' + c] = (c1records['stored_' + c] || 0) + 1; }
  const c1codes = {}; for (const [c] of c1) c1codes[c] = (c1codes[c] || 0) + 1;
  const filesInWin = new Set(winReqs.map(([, q]) => q.f)), flaggedFiles = new Set(c1.map(([, f]) => f).filter((f) => f != null));

  // ---- check 2: source agreement (only where live telemetry was running) ----
  const c2 = [], c2codes = {}; const add2 = (code, f, l, extra) => { c2codes[code] = (c2codes[code] || 0) + 1; c2.push([code, f, l, extra]); };
  const info2 = {}; const note2 = (k, n = 1) => { info2[k] = (info2[k] || 0) + n; };
  const live = { compared: 0, matched: 0, exact: 0, unmatched: 0, unmatchedTok: 0, comparedTok: 0, gapTok: 0, downtimeMinutes: new Set(), txOnlyDowntime: 0, units: 0 };
  const sums = { tx: { in: 0, out: 0, cr: 0, cc: 0 }, otel: { in: 0, out: 0, cr: 0, cc: 0 } };
  let c2result = { status: 'not_run', reason: 'no live OTel rows found: nothing to compare transcripts with. A report without this check must not earn an "integrity checked" mark.' };
  if (otel && otel.firstLive) {
    const from = Math.max(since, otel.firstLive), to = now - GRACE_MS;
    const liveNear = (ms) => { const m = Math.floor(ms / 60e3); for (let d = -5; d <= 5; d++) if (otel.liveMinutes.has(m + d)) return true; return false; };
    // Units: each session id AND each file (the cheater picks session ids, not how many files they write).
    const units = new Map(); const acc = (key, q, ok, nearLive) => { const u = units.get(key) || units.set(key, { m: 0, u: 0, near: 0, tok: 0, f: q.f, l: q.l }).get(key); if (ok) u.m++; else { u.u++; u.tok += tok(q); if (nearLive) u.near++; } };
    for (const [id, q] of winReqs) {
      if (q.ms < from || q.ms > to) continue;
      const sq = scored.get(id);
      live.compared++; live.comparedTok += tok(sq);
      const o = otel.rows.get(id);
      if (!o || !o.liveCopies) {
        const nl = liveNear(q.ms);
        acc('s:' + q.sid, q, false, nl); acc('f:' + q.f, q, false, nl);
        live.unmatched++; live.unmatchedTok += tok(sq);
        if (!nl) { live.txOnlyDowntime++; live.downtimeMinutes.add(Math.floor(q.ms / 60e3)); }
        else note2(o ? 'request_transcript_only_backfilled' : 'request_transcript_only');
        continue;
      }
      live.matched++; acc('s:' + q.sid, q, true); acc('f:' + q.f, q, true);
      if (o.disagree) add2('stored_copies_disagree', q.f, q.l);
      const diffs = ['in', 'out', 'cr', 'cc'].filter((k) => { const d = Math.abs(q[k] - o[k]); return d > T.driftAbs && d > T.driftRel * Math.max(q[k], o[k]); });
      if (q.done) for (const k of ['in', 'out', 'cr', 'cc']) { sums.tx[k] += q[k]; sums.otel[k] += o[k]; }
      if (!diffs.length) { if (q.in === o.in && q.out === o.out && q.cr === o.cr && q.cc === o.cc) live.exact++; continue; }
      if (q.done) { add2('token_mismatch', q.f, q.l, { fields: diffs }); continue; }
      // A streaming-start copy undercounts output (a known transcript limit, context). One that claims MORE than telemetry is not that.
      if (['in', 'out', 'cr', 'cc'].some((k) => q[k] > o[k] && diffs.includes(k))) add2('unfinished_exceeds_otel', q.f, q.l, { fields: diffs });
      else note2('unfinished_in_transcript');
    }
    // Unit level: a fabricated or replayed session (or file) has no live telemetry at all; a receiver that drops a batch leaves a few unmatched.
    const seen = new Set();
    for (const [key, u] of units) {
      live.units += key.startsWith('s:') ? 1 : 0;
      const tag = `${u.f}:${u.l}`; if (seen.has(tag)) continue;
      if (u.m === 0 && u.u >= 3) {
        if (u.near) { add2('session_without_otel', u.f, u.l, { requests: u.u }); seen.add(tag); }
        else { note2('sessions_in_receiver_gap'); live.gapTok += u.tok; }
      } else if (u.u >= 5 && u.u / (u.m + u.u) > 0.25 && u.near >= 5) { add2('session_mostly_transcript_only', u.f, u.l, { matched: u.m, unmatched: u.u }); seen.add(tag); }
    }
    // Window level: many small fabrications stay under the unit rules, so the unverified share of the window is limited too.
    const reqShare = ratio(live.unmatched, live.compared), tokShare = ratio(live.unmatchedTok, live.comparedTok), gapShare = ratio(live.gapTok, totalTok);
    if (reqShare > T.unverifiedShare || tokShare > T.unverifiedShare) add2('window_unverified_share', null, null, { requests: reqShare, tokens: tokShare });
    if (gapShare > T.gapShare) add2('window_receiver_gap_share', null, null, { tokens: gapShare, minutes: live.downtimeMinutes.size });
    // Stored rows no transcript shows. Headless runs that write no transcript are normal, but they carry few tokens.
    const ooFrom = otelOnly.filter((q) => q.ms >= from && q.ms <= to && q.src !== 'compaction'), ooTok = ooFrom.reduce((a, q) => a + tok(q), 0);
    note2('stored_rows_without_transcript', ooFrom.length);
    const ooShare = ratio(ooTok, totalTok);
    if (ooShare > T.otelOnlyShare) add2('stored_only_token_share', null, null, { tokens: ooShare, requests: ooFrom.length });
    const c2div = {}; for (const k of ['in', 'out', 'cr', 'cc']) c2div[k] = sums.otel[k] ? +((sums.tx[k] - sums.otel[k]) / sums.otel[k]).toFixed(5) : null;
    c2result = {
      flags: c2.length, unit: 'session or file', unitsCompared: live.units, score: live.units ? +Math.max(0, 1 - c2.length / live.units).toFixed(4) : null, codes: c2codes,
      requestAgreement: ratio(live.matched, live.compared), unverifiedShare: { requests: reqShare, tokens: tokShare }, receiverGapTokenShare: gapShare, storedOnlyTokenShare: ooShare,
      liveFrom: new Date(otel.firstLive).toISOString().slice(0, 10), compared: live.compared, matched: live.matched, exactMatch: live.exact,
      receiverDowntime: { minutes: live.downtimeMinutes.size, requests: live.txOnlyDowntime }, context: info2, totalDivergenceMatchedFinished: c2div, sample: cap(c2),
    };
  }

  // ---- check 4: cache pumping (over the scored set: transcripts, unfinished copies with telemetry numbers, stored-only rows) ----
  const c4 = [], c4codes = {}; const add4 = (code, f, l, extra) => { c4codes[code] = (c4codes[code] || 0) + 1; c4.push([code, f, l, extra]); };
  const bySess = new Map(), byDay = new Map();
  for (const q of S) {
    (bySess.get(q.sid) || bySess.set(q.sid, []).get(q.sid)).push(q);
    const d = new Date(q.ms).toISOString().slice(0, 10), t = byDay.get(d) || byDay.set(d, { in: 0, out: 0, cr: 0, n: 0 }).get(d);
    t.in += q.in; t.out += q.out; t.cr += q.cr; t.n++;
  }
  const resent = (a, b) => b.cr > 0 && near(a.in, b.in) && near(a.cr, b.cr) && near(a.cc, b.cc) && a.out <= T.resendMaxOut && b.out <= T.resendMaxOut;
  // (a) the same context re-sent in a session: consecutive requests with the same context (within 1 %) and almost no output
  for (const list of bySess.values()) {
    list.sort((a, b) => a.ms - b.ms);
    let run = 1;
    for (let i = 1; i <= list.length; i++) {
      if (list[i] && resent(list[i - 1], list[i])) run++; else { if (run >= T.resendRun) { const s = list[i - run]; add4('context_resent', s.f, s.l, { run }); } run = 1; }
    }
  }
  // (b) the same across sessions: a loop of one-request runs re-sending one context. Headless loops are normal (hooks, tools) and small;
  // the flag is on their share of the window's tokens, the runs themselves are context.
  const loops = { runs: 0, requests: 0, tokens: 0 };
  {
    const all = [...S].sort((a, b) => a.ms - b.ms); let run = 1, sids = new Set(), t = 0;
    for (let i = 1; i <= all.length; i++) {
      if (all[i] && resent(all[i - 1], all[i])) { if (run === 1) t = tok(all[i - 1]); run++; t += tok(all[i]); sids.add(all[i - 1].sid); sids.add(all[i].sid); }
      else { if (run >= T.resendRun && sids.size > 1) { loops.runs++; loops.requests += run; loops.tokens += t; } run = 1; sids = new Set(); t = 0; }
    }
  }
  const loopShare = totalTok ? +(loops.tokens / totalTok).toFixed(4) : 0;
  if (loopShare > T.loopShare) add4('context_resent_across_sessions', null, null, { tokens: loopShare, runs: loops.runs, requests: loops.requests });
  // (c) sessions (short ones pooled per UTC day) far outside the operator's own: cache read per output, and Yield (input's lever)
  const units = []; const shortByDay = new Map();
  for (const list of bySess.values()) {
    if (list.length >= T.minSessionReqs) units.push(list);
    else for (const q of list) { const d = new Date(q.ms).toISOString().slice(0, 10); (shortByDay.get(d) || shortByDay.set(d, []).get(d)).push(q); }
  }
  for (const list of shortByDay.values()) if (list.length >= T.minSessionReqs) units.push(list);
  const U = units.map((l) => { const t = l.reduce((s, q) => ({ in: s.in + q.in, cr: s.cr + q.cr, out: s.out + q.out }), { in: 0, cr: 0, out: 0 }); const first = l.find((q) => q.f != null) || l[0]; return { first, n: l.length, r: Math.log10((t.cr + 1) / (t.out + 1)), y: Math.log10((yieldOf(t) ?? 0) + 1) }; });
  const zr = robustZ(U.map((u) => u.r)), zy = robustZ(U.map((u) => u.y));
  for (const u of U) {
    const a = zr.z(u.r), b = zy.z(u.y);
    if (a > T.robustZ) add4('session_cache_ratio_outlier', u.first.f, u.first.l, { z: +a.toFixed(2), requests: u.n });
    else if (b > T.robustZ) add4('session_yield_outlier', u.first.f, u.first.l, { z: +b.toFixed(2), requests: u.n });
  }
  // (d) days whose pooled Yield is far outside the operator's own days (logged input)
  const dayY = [...byDay].map(([d, t]) => [d, yieldOf(t), t.n]).filter(([, y, n]) => y && n >= T.minSessionReqs);
  const dz = robustZ(dayY.map(([, y]) => Math.log10(y)));
  const dayOutliers = dayY.map(([d, y, n]) => ({ day: d, z: +dz.z(Math.log10(y)).toFixed(2), requests: n })).filter((x) => x.z > T.robustZ);
  if (dayOutliers.length) c4codes.day_yield_outlier = dayOutliers.length;

  // ---- check 6: double counting ----
  const c6 = [], c6codes = {}; const add6 = (code, f, l, extra) => { c6codes[code] = (c6codes[code] || 0) + 1; c6.push([code, f, l, extra]); };
  let storedDup = 0;
  if (otel) for (const [, o] of otel.rows) if (inWin(o.ms) && o.copies > 1) storedDup++;   // any request id stored more than once, live or backfill
  if (storedDup) add6('stored_more_than_once', null, null, { requests: storedDup });
  // Replays with fresh ids: two sessions with the same sequence of token numbers. Forks share request ids and are already one request.
  const seqs = new Map();
  for (const list of bySess.values()) {
    if (list.length < T.replayMinReqs) continue;
    const key = sha(list.map((q) => `${q.in},${q.out},${q.cr},${q.cc}`).join(';')), first = list.find((q) => q.f != null) || list[0];
    if (seqs.has(key)) add6('session_replayed', first.f, first.l, { requests: list.length }); else seqs.set(key, true);
  }
  const copied = winReqs.filter(([, q]) => q.nf > 1).length;
  // Per-UTC-day fingerprints of the scored request set: a server (or a later run) can find overlapping windows and requests sent from two devices.
  const perDay = new Map(); for (const [id, q] of scored) { const d = new Date(q.ms).toISOString().slice(0, 10); (perDay.get(d) || perDay.set(d, []).get(d)).push(id); }
  const dayPrints = Object.fromEntries([...perDay].sort().map(([d, ids]) => [d, { requests: ids.length, sha256: sha(ids.sort().join('\n')).slice(0, 32) }]));

  // ---- check 3: human-operator likelihood (phase 2; humanlike.mjs) ----
  let c3 = { status: 'not_run', reason: 'no calibrated model (node humanlike.mjs calibrate)' };
  if (human) {
    const ws = human.sessions.filter((x) => inWin(x.lastMs) && x.prompts > 0), sc = ws.filter((x) => x.p != null);
    const prompts = ws.reduce((a, x) => a + x.prompts, 0), scoredPrompts = sc.reduce((a, x) => a + x.prompts, 0);
    const flagged = sc.filter((x) => x.p < human.model.flagBelow).sort((a, b) => a.p - b.p);
    const humanPrompts = sc.filter((x) => x.p >= human.model.threshold).reduce((a, x) => a + x.prompts, 0);
    c3 = {
      flags: flagged.length, unit: 'session', model: human.model.model, sessionsScored: sc.length,
      score: scoredPrompts ? +(humanPrompts / scoredPrompts).toFixed(4) : null,
      coverage: { typedPrompts: prompts, inScoredSessions: scoredPrompts, note: `sessions with fewer than ${human.minPrompts} typed prompts are not scored` },
      distribution: { below02: flagged.length, from02to05: sc.filter((x) => x.p >= human.model.flagBelow && x.p < human.model.threshold).length, atOrAbove05: sc.filter((x) => x.p >= human.model.threshold).length },
      codes: flagged.length ? { likely_scripted_session: flagged.length } : {},
      calibration: { ...human.model.calibration.cv5, note: 'calibrated on one operator; false-alarm rate on other operators not yet measured' },
      sample: flagged.slice(0, maxFlags).map((x) => ({ code: 'likely_scripted_session', file: x.ordinal, line: x.firstLine, p: +x.p.toFixed(3), prompts: x.prompts })),
    };
  }
  const n4 = c4.length + dayOutliers.length, units4 = U.length + dayY.length;
  return {
    tool: TOOL, version: VERSION, hash: TOOL_HASH, window: windowName, from: since ? new Date(since).toISOString() : null, to: new Date(now).toISOString(),
    population: { requests: scored.size, fromTranscripts: winReqs.length, storedOnly: otelOnly.length, sessions: bySess.size, transcriptFiles: filesInWin.size },
    checks: {
      record_integrity: { flags: c1.length, unit: 'file (request-level codes count per record)', score: filesInWin.size ? +Math.max(0, 1 - flaggedFiles.size / filesInWin.size).toFixed(4) : null, codes: c1codes, records: c1records, sample: cap(c1) },
      source_agreement: c2result,
      cache_pumping: {
        flags: n4, unit: 'session, pooled day or day', unitsScored: units4, score: units4 ? +Math.max(0, 1 - n4 / units4).toFixed(4) : null, codes: c4codes,
        operatorRange: { log10CacheReadPerOutput: { median: +(zr.med || 0).toFixed(3), mad: +(zr.mad || 0).toFixed(3), units: zr.n }, dayLog10Yield: { median: +(dz.med || 0).toFixed(3), mad: +(dz.mad || 0).toFixed(3), days: dz.n } },
        note: 'compares the operator with their own range only; uniform inflation needs a reference range across operators (phase 4)',
        crossSessionLoops: { ...loops, tokenShare: loopShare }, dayOutliers, sample: cap(c4),
      },
      human_likelihood: c3,
      ...(crossAdapter ? { cross_adapter: crossAdapter } : {}),
      double_counting: { flags: c6.length, unit: 'request set or session', score: scored.size ? +Math.max(0, 1 - (storedDup + c6.length) / scored.size).toFixed(4) : null, codes: c6codes, requestsCopiedAcrossTranscripts: copied, dayFingerprints: dayPrints, sample: cap(c6) },
    },
    thresholds: T,
  };
}

// The tool hash covers everything that decides a result: this file, the check-3 code and its model (when present).
export function toolHash(dir = HERE) {
  const h = crypto.createHash('sha256');
  for (const f of ['integrity.mjs', 'humanlike.mjs', path.join('model', 'human-v1.json')]) {
    const p = path.join(dir, f); h.update(f + '\0'); h.update(fs.existsSync(p) ? fs.readFileSync(p) : Buffer.alloc(0)); h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}
let TOOL_HASH = toolHash();
const flagsLine = (r) => Object.entries(r.checks).map(([k, c]) => `${k} ${c.flags ?? c.status}`).join(' · ');

async function main(argv) {
  const [cmd, ...rest] = argv; const opt = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) opt[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] == null ? true : rest[++i]; else (opt._ ||= []).push(rest[i]);
  const roots = (opt.roots ? String(opt.roots).split(path.delimiter) : ['~/.claude/projects']).map(home);
  if (cmd === 'where') {
    // Ordinals are positions in the sorted transcript list at run time: refuse when the list has changed since the report was written.
    const files = listTranscripts(roots), want = opt.report ? JSON.parse(fs.readFileSync(home(String(opt.report)), 'utf8')).input?.fileListHash : null;
    if (!want) { console.error('pass --report <report.json> so the file list can be checked'); return 2; }
    if (want !== fileListHash(files)) { console.error('the transcript list changed since this report was written: run the checks again'); return 2; }
    const f = files[Number(opt._?.[0])]; if (!f) { console.error('no such ordinal'); return 2; }
    console.log(f[0]); return 0;
  }
  if (cmd !== 'run') { console.error('usage: node integrity.mjs run [--roots a:b] [--data DIR] [--out DIR] [--now ISO] [--max-flags N] | where <ordinal>'); return 2; }
  const now = opt.now ? Date.parse(opt.now) : Date.now();
  const dataDir = opt.data ? home(String(opt.data)) : defaultData();
  const outDir = opt.out ? home(String(opt.out)) : path.join(HERE, 'reports');
  const files = listTranscripts(roots);
  const t0 = Date.now();
  process.stderr.write(`transcripts: ${files.length} files\n`);
  const tx = await readTranscripts(files, { now, onFile: (f) => { if (f % 250 === 0) process.stderr.write(`  ${f}/${files.length} ${((Date.now() - t0) / 1e3).toFixed(0)}s\n`); } });
  const op = otelFiles(dataDir);
  process.stderr.write(`otel: ${op.length} files\n`);
  const otel = op.length ? await readOtel(op) : null;
  // Check 3: score main-session files when a calibrated model exists.
  let human = null;
  const { MODEL_PATH, MIN_PROMPTS, scoreSessions } = await import('./humanlike.mjs');
  const modelPath = opt.model ? home(String(opt.model)) : MODEL_PATH;
  if (fs.existsSync(modelPath)) {
    const model = JSON.parse(fs.readFileSync(modelPath, 'utf8')), ord = new Map(files.map(([p], i) => [p, i]));
    const sessions = (await scoreSessions(roots, model)).map((x) => ({ ...x, ordinal: ord.get(x.path) ?? null, path: undefined }));
    human = { model, minPrompts: MIN_PROMPTS, sessions };
    process.stderr.write(`human likelihood: ${sessions.filter((x) => x.p != null).length} sessions scored\n`);
  }
  // Check 5: cross-adapter conformance when crossadapter.mjs is present (phase 3).
  let crossAdapter = null;
  if (fs.existsSync(path.join(HERE, 'crossadapter.mjs')) && !opt['no-cross-adapter']) {
    try { const ca = await import('./crossadapter.mjs'); if (typeof ca.checkCrossAdapter === 'function') crossAdapter = await ca.checkCrossAdapter({}); }
    catch (e) { crossAdapter = { status: 'not_run', reason: `cross-adapter check failed: ${e.message}` }; }
  }
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date(now).toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const listHash = fileListHash(files);
  for (const w of Object.keys(WINDOWS)) {
    const rep = evaluate({ tx, otel, windowName: w, now, maxFlags: Number(opt['max-flags'] || 200), human, crossAdapter });
    rep.input = { transcripts: { ...tx.stats }, fileListHash: listHash, otel: otel?.stats || null };
    const out = path.join(outDir, `${stamp}_${w}.json`);
    fs.writeFileSync(out, JSON.stringify(rep, null, 2) + '\n');
    console.log(`${w.padEnd(4)} requests ${String(rep.population.requests).padStart(7)} · ${flagsLine(rep)} → ${path.relative(process.cwd(), out)}`);
  }
  process.stderr.write(`done in ${((Date.now() - t0) / 1e3).toFixed(0)}s\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.stack || e.message); process.exitCode = 2; });
