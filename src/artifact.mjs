// Tier-2 artifact measurement ("derived"): how much of Claude's output was generated file text, from transcript tool payloads.
// Counts ONLY generated text: Edit new_string (never old_string), Write content, MultiEdit edits[].new_string, NotebookEdit new_source.
// Transcripts are read at compute time; only per-edit numbers (class, day, chars, lines) are kept. Never content, paths or file names.
// One exception to "nothing identifies a file": each edit carries an opaque file id (a salted hash of the path, salt random per process, never stored or served as a path)
// so edits can be counted per file (rewrite detection). The id cannot be reversed to a path and changes at every restart.
// Tier 2b (operations): Bash/Monitor commands and MCP calls are categorized in memory by src/operations.mjs; only category, day, call count and char count are kept.
// Method, class mapping and constants: docs/artifact-measurement.md. Never blocks a request: artifactView() answers from cache.
import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { sourceOf, rowGrade, msOf, rowsKey } from './score.mjs';
import { classify, CLASSES, CLASSIFIER_VERSION } from './classify.mjs';
import { operation, CATEGORIES, OPS_VERSION, ORCH_TOOLS } from './operations.mjs';
import { rateOf, PRICING_VERSION } from './pricing.mjs';
import { projectOf, cwdOf } from './sessions.mjs';
import { repoNameOf } from './git.mjs';

export const RULES_VERSION = 'artifact-derived/6';
export { CLASSES };
export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

// The class of a file comes from the shared classifier (src/classify.mjs, docs/classification.md): path role first, extension second.

// Fallback tokens per character when the operator's own data cannot support a fit: the slope already used for typed prompts (score.mjs typedTokens).
export const FALLBACK_TPC = 0.454;
const MIN_FIT_N = 30, MIN_FIT_R2 = 0.5, MIN_GEN = 200, DOMINANT = 0.9, NONGEN_MAX = 0.1;

let ROOT = path.join(os.homedir(), '.claude/projects');
const TTL = 60e3;
const str = (v) => (typeof v === 'string' ? v : '');
const nlines = (s) => { if (!s) return 0; let n = 1; for (let i = 0; i < s.length - 1; i++) if (s.charCodeAt(i) === 10) n++; return n; };  // a trailing newline does not start a line
const localDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const FSALT = randomBytes(8).toString('hex');
const fileId = (p) => (typeof p === 'string' && p ? 'f-' + createHash('sha1').update(FSALT + p).digest('hex').slice(0, 12) : null);
// Generated text of one tool_use block: { cls, chars, lines } or null. The file path is read only to pick the class, then dropped.
function generated(b) {
  const i = b.input || {}; let texts;
  if (b.name === 'Edit') texts = [str(i.new_string)];
  else if (b.name === 'Write') texts = [str(i.content)];
  else if (b.name === 'MultiEdit') texts = (Array.isArray(i.edits) ? i.edits : []).map((e) => str(e?.new_string));
  else if (b.name === 'NotebookEdit') texts = i.edit_mode === 'delete' ? [] : [str(i.new_source)];
  else return null;
  const cls = b.name === 'NotebookEdit' ? (i.cell_type === 'markdown' ? 'docs' : 'code') : classify(i.file_path);
  return { cls, fid: fileId(b.name === 'NotebookEdit' ? i.notebook_path : i.file_path), write: b.name === 'Write', chars: texts.reduce((n, t) => n + t.length, 0), lines: texts.reduce((n, t) => n + nlines(t), 0) };
}

// --- transcript scan: per-file state, parsed incrementally (only appended bytes are read again) ---
let projectFor = projectOf;  // session id -> project folder name, the same labels the sessions endpoint uses (tests replace it)
let repoFor = (sid) => repoNameOf(cwdOf(sid));  // session id -> git repo name by the session's working-directory path (null until the git collector has resolved that path)
const files = new Map();   // file -> { offset, first, edits: Map(id -> edit), ops: Map(id -> operation), reqs: Map(requestId -> { g, nonGen }), texts: Map(record uuid -> { sid, ms, talk, think, tb, opaque }) }
const state = { status: 'pending', at: 0, running: false, version: 0, error: null, scanned: 0, merged: null, progress: null };  // progress: { done, total } transcript files during the first read

async function readFrom(file, start, onLines) {
  let carry = [], consumed = 0;  // carry: pieces of a line that has not ended yet (a multi-MB line is joined once, not once per chunk)
  for await (const chunk of fs.createReadStream(file, { start, highWaterMark: 1 << 20 })) {
    const cut = chunk.lastIndexOf(10);
    if (cut < 0) { carry.push(Buffer.from(chunk)); continue; }
    const head = carry.length ? Buffer.concat([...carry, chunk.subarray(0, cut)]) : chunk.subarray(0, cut);
    onLines(head.toString('utf8').split('\n')); consumed += head.length + 1;
    carry = cut + 1 < chunk.length ? [Buffer.from(chunk.subarray(cut + 1))] : [];
  }
  return start + consumed;
}
function parseLines(f, lines) {
  for (const line of lines) {
    if (!line) continue;
    // Compaction: a system record with compactMetadata. Only the trigger, the two token counts, the time and the session are kept; the summary text is never read.
    if (!f.sys && line.includes('"type":"system"')) f.sys = true;  // any system record seen: proves this Claude Code version writes them, so "no compaction" is a real 0
    if (line.includes('"compact_boundary"')) {
      try {
        const r = JSON.parse(line), c = r.compactMetadata, ms = Date.parse(r.timestamp || '');
        if (r.type === 'system' && r.subtype === 'compact_boundary' && c && ms) {
          const n = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
          f.compacts.set(r.uuid || `${r.sessionId}|${r.timestamp}`, { sid: r.sessionId || f.sid || '', ms, trig: c.trigger === 'manual' ? 'manual' : c.trigger === 'auto' ? 'auto' : null, pre: n(c.preTokens), post: n(c.postTokens) });
        }
      } catch {}
      continue;
    }
    if ((f.edits.size || f.ops.size) && line.includes('"type":"user"') && line.includes('"tool_result"')) {  // a result line always follows its tool_use; only a failed result needs parsing
      if (line.includes('"is_error":true')) {
        try { for (const b of JSON.parse(line).message?.content || []) if (b?.type === 'tool_result' && b.is_error) { const e = f.edits.get(b.tool_use_id) || f.ops.get(b.tool_use_id); if (e) e.err = true; } } catch {}
      }
      continue;
    }
    if (!line.includes('"type":"assistant"')) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.type !== 'assistant' || !Array.isArray(r.message?.content)) continue;
    const ms = Date.parse(r.timestamp || ''); if (ms < f.first) f.first = ms;
    const q = r.requestId ? (f.reqs.get(r.requestId) ?? { g: Object.fromEntries(CLASSES.map((c) => [c, 0])), nonGen: 0 }) : null;
    let talk = 0, think = 0, tb = 0, opaque = 0;  // tier 2c: only character counts of the text written back to the user and of readable reasoning; the text itself is dropped
    for (const b of r.message.content) {
      if (b?.type === 'text') { const n = str(b.text).length; talk += n; if (q) q.nonGen += n; continue; }
      if (b?.type === 'thinking' || b?.type === 'redacted_thinking') { tb++; const n = b.type === 'thinking' ? str(b.thinking).length : 0; if (n) think += n; else opaque++; continue; }
      if (b?.type !== 'tool_use') continue;
      const g = generated(b);
      if (!g) {
        if (q) q.nonGen += JSON.stringify(b.input ?? {}).length + str(b.name).length;  // the fit still treats every non-file-text argument as non-generated, so tier 2b cannot move the rate
        const o = ms && !f.ops.has(b.id) ? operation(b) : null;  // tier 2b: command or MCP input text is read here, classed in memory, and only the category and length are kept
        if (o) f.ops.set(b.id, { sid: r.sessionId || '', ms, cat: o.cat, via: o.via, chars: o.chars, fp: o.files?.length ? o.files : null, err: false });
        continue;
      }
      if (!ms || f.edits.has(b.id)) continue;
      f.edits.set(b.id, { sid: r.sessionId || '', ms, cls: g.cls, chars: g.chars, lines: g.lines, fid: g.fid, w: g.write, err: false });
      if (q) q.g[g.cls] += g.chars;
    }
    if (q) f.reqs.set(r.requestId, q);
    if (ms && r.uuid && (talk || tb) && !f.texts.has(r.uuid)) f.texts.set(r.uuid, { sid: r.sessionId || '', ms, talk, think, tb, opaque });
  }
}
async function* walk(dir) {
  let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) yield* walk(p); else if (e.name.endsWith('.jsonl')) yield p; }
}
// Reads the bytes a transcript gained since the last read (the whole file when it is new or was truncated).
async function advance(file) {
  let st; try { st = await fs.promises.stat(file); } catch { return null; }
  let f = files.get(file);
  if (!f || st.size < f.offset) { const b = path.basename(file, '.jsonl'); f = { offset: 0, first: Infinity, sid: SID.test(b) ? b : null, sys: false, edits: new Map(), ops: new Map(), reqs: new Map(), texts: new Map(), compacts: new Map() }; files.set(file, f); }
  if (st.size > f.offset) { try { f.offset = await readFrom(file, f.offset, (ls) => parseLines(f, ls)); } catch {} }
  return f;
}
// Merge across files: resumed and forked sessions copy earlier records into new files, so de-duplicate by id.
function mergeFile(m, f) {
  if (f.first < (m.first ?? Infinity)) m.first = f.first;
  for (const [id, e] of f.edits) { const o = m.edits.get(id); if (!o) m.edits.set(id, { ...e }); else o.err ||= e.err; }
  for (const [id, e] of f.ops) { const o = m.ops.get(id); if (!o) m.ops.set(id, { ...e }); else o.err ||= e.err; }
  for (const [id, c] of f.compacts || []) if (!m.compacts.has(id)) m.compacts.set(id, c);  // forked sessions copy records: one per record uuid
  if (f.sys) m.sawSystem = true;
  if (f.sid) m.seen.add(f.sid);  // sessions whose transcript was read: a session with no compactions there is 0, one never read is unknown
  for (const [id, t] of f.texts) if (!m.texts.has(id)) m.texts.set(id, t);  // resumed and forked sessions copy records: one per record uuid
  for (const [id, q] of f.reqs) { const o = m.reqs.get(id), tot = (x) => CLASSES.reduce((n, c) => n + x.g[c], 0); if (!o || tot(q) > tot(o)) m.reqs.set(id, q); }
}
async function scanAll() {
  const seen = new Set(), list = [];
  try {
  for await (const file of walk(ROOT)) list.push(file);
  const prog = state.progress = { done: 0, total: list.length };
  for (const file of list) { seen.add(file); try { await advance(file); } catch {} prog.done++; }  // one vanished or unreadable file must not abort the scan
  for (const k of [...files.keys()]) if (!seen.has(k)) files.delete(k);
  const m = { edits: new Map(), ops: new Map(), reqs: new Map(), texts: new Map(), compacts: new Map(), seen: new Set(), sawSystem: false, first: null };
  for (const f of files.values()) mergeFile(m, f);
  if (m.first === Infinity) m.first = null;
  state.merged = m; state.scanned = files.size; state.version++;
  } finally { state.progress = null; }
}

// --- targeted read: the live feed's newest calls are not in the minute-old merge, so their sessions' transcripts are read right away ---
// Only the files of the named sessions are touched (a session is `<id>.jsonl` in a project folder, plus the files under a `<id>/` folder beside it), only appended bytes are read,
// and only the changed files are merged into the cache. It never runs beside a full scan, and the full scan stays the source of truth.
const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function sessionFiles(sid) {
  const out = [];
  if (!SID.test(sid)) return out;
  let dirs; try { dirs = await fs.promises.readdir(ROOT, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const base = path.join(ROOT, d.name), own = path.join(base, sid + '.jsonl');
    try { await fs.promises.access(own); out.push(own); } catch {}
    try { await fs.promises.access(path.join(base, sid)); for await (const p of walk(path.join(base, sid))) out.push(p); } catch {}
  }
  return out;
}
let refreshing = false, refreshAt = 0;
export async function artifactRefreshSessions(sids, { minGapMs = 4000 } = {}) {
  if (!state.merged || state.running || refreshing || Date.now() - refreshAt < minGapMs) return false;
  refreshing = true; refreshAt = Date.now();
  try {
    let changed = false;
    for (const sid of sids) for (const file of await sessionFiles(sid)) {
      const before = files.get(file)?.offset ?? -1, f = await advance(file);
      if (!f || f.offset === before) continue;
      mergeFile(state.merged, f); changed = true;
    }
    if (changed) state.version++;
    return changed;
  } catch { return false; } finally { refreshing = false; refreshAt = Date.now(); }
}
// Starts a background refresh when the cache is older than TTL. Safe to call on every request.
export function artifactScan() {
  if (state.running || Date.now() - state.at < TTL) return;
  state.running = true;
  scanAll().then(() => { state.status = 'ready'; state.error = null; }).catch((e) => { state.error = e.message; if (!state.merged) state.status = 'error'; })
    .finally(() => { state.running = false; state.at = Date.now(); });
}

// --- OTel side: tool_decision events (by tool_use_id), reported api_request rows (output tokens by request_id, per time and session) ---
let idxMemo = { n: -1 };
function otelIndex(rows) {
  const key = rowsKey(rows);
  if (idxMemo.n === key) return idxMemo;
  const dec = new Map(), out = new Map(), api = [], prompts = []; let live0 = Infinity;  // live0: first live (non-backfill) event of the kinds read here
  for (const r of (rows.named ? rows.named(['claude_code.tool_decision', 'claude_code.api_request', 'claude_code.user_prompt']) : rows)) {
    const a = r.attrs || {};
    // Turns: one claude_code.user_prompt event per prompt you send (OTel), or one backfilled typed transcript message from before telemetry began. Only time, session and the backfill flag are kept.
    if (!a.backfill) { const t = msOf(r); if (t && t < live0) live0 = t; }
    if (r.name === 'claude_code.user_prompt') { const ms = msOf(r); if (ms) prompts.push({ ms, sid: a['session.id'] || '', bf: !!a.backfill }); continue; }
    if (a.backfill) continue;
    if (r.name === 'claude_code.tool_decision') { if (a.tool_use_id) dec.set(a.tool_use_id, a.decision === 'reject' ? 'reject' : 'accept'); }  // by id only: for MCP calls OTel's tool_name is generic
    else if (r.name === 'claude_code.api_request' && rowGrade(r) === 'reported') {
      const o = +a.output_tokens || 0; if (a.request_id) out.set(a.request_id, o);
      if (sourceOf(a.query_source) !== 'harness') api.push({ ms: msOf(r), sid: a['session.id'] || '', out: o, model: a.model || '' });  // same population as summarize().ship.outputReported
    }
  }
  return (idxMemo = { n: key, dec, out, api, prompts, live0 });
}

// --- chars -> tokens: fit from the operator's own data ---
// Joins transcript requests (generated chars) to the reported output_tokens of the same request_id, keeps requests that are almost all
// generated file text, and fits output_tokens = a + b * chars by least squares. The slope b is tokens per character; the intercept absorbs
// per-request overhead (tool-call wrapper, thinking). Fit per class where a class has enough requests, else pooled, else the constant.
function ols(P) {
  const n = P.length; let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of P) { sx += p.x; sy += p.y; sxx += p.x * p.x; sxy += p.x * p.y; }
  const den = n * sxx - sx * sx; if (!(n > 1) || !den) return null;
  const b = (n * sxy - sx * sy) / den, a = (sy - b * sx) / n, my = sy / n;
  let ss = 0, res = 0; for (const p of P) { ss += (p.y - my) ** 2; res += (p.y - a - b * p.x) ** 2; }
  return { n, slope: b, intercept: a, r2: ss ? 1 - res / ss : 0 };
}
const usable = (f) => f && f.n >= MIN_FIT_N && f.slope > 0 && f.r2 >= MIN_FIT_R2;
let fitMemo = { k: '' };
function ratioFit(idx) {
  const k = `${state.version}|${idx.n}`;
  if (fitMemo.k === k) return fitMemo.v;
  const pts = { all: [], ...Object.fromEntries(CLASSES.map((c) => [c, []])) };
  for (const [id, q] of state.merged?.reqs || []) {
    const y = idx.out.get(id); if (y == null) continue;
    const gen = CLASSES.reduce((n, c) => n + q.g[c], 0);
    if (gen < MIN_GEN || q.nonGen > NONGEN_MAX * gen) continue;  // keep requests that are nearly all generated file text
    pts.all.push({ x: gen, y });
    for (const c of CLASSES) if (q.g[c] >= DOMINANT * gen) pts[c].push({ x: gen, y });
  }
  const pooled = ols(pts.all), tpc = {}, fit = {}, source = {};
  for (const c of CLASSES) {
    const f = ols(pts[c]); fit[c] = f && { n: f.n, r2: round(f.r2, 3), intercept: Math.round(f.intercept), tokensPerChar: round(f.slope, 4) };
    if (usable(f)) { tpc[c] = f.slope; source[c] = 'class fit'; }
    else if (usable(pooled)) { tpc[c] = pooled.slope; source[c] = 'pooled fit'; }
    else { tpc[c] = FALLBACK_TPC; source[c] = 'constant'; }
  }
  const ops = usable(pooled) ? { tpc: pooled.slope, source: 'pooled fit' } : { tpc: FALLBACK_TPC, source: 'constant' };  // tier 2b always uses the pooled rate
  const v = { tpc, source, fit, ops, pooled: pooled && { n: pooled.n, r2: round(pooled.r2, 3), intercept: Math.round(pooled.intercept), tokensPerChar: round(pooled.slope, 4) } };
  fitMemo = { k, v };
  return v;
}
const round = (x, d) => (x == null || !isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

// --- turns: one turn = one prompt you sent (claude_code.user_prompt). Tool results, subagent messages and the model's own replies are not prompts and never appear. ---
// Paired spans count only live OTel events (reported). The whole window also counts backfilled transcript prompts, but only those before the first live event (idx.live0):
// src/backfill.mjs also writes prompts of sessions OTel never saw after that point, and counting them beside live events could double count a re-run backfill, so they are left out.
// Medians and maxima are over sessions that had at least one turn in the span (a prompt with no session id counts toward the total only). Nothing computable is 0: it is null.
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((p, q) => p - q), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
function turnStats(idx, sinceMs, untilMs, withBackfill) {
  const per = new Map(), daily = {}; let total = 0, backfilled = 0;
  for (const p of idx.prompts) {
    if (p.ms < sinceMs || p.ms >= untilMs || (p.bf && (!withBackfill || p.ms >= idx.live0))) continue;
    total++; if (p.bf) backfilled++;
    if (p.sid) per.set(p.sid, (per.get(p.sid) || 0) + 1);
    const d = localDay(p.ms); daily[d] = (daily[d] || 0) + 1;
  }
  const counts = [...per.values()], multi = counts.filter((n) => n >= 2);
  // single: sessions with exactly one turn (usually one-shot runs such as claude -p or SDK calls); medianMulti: median over the sessions with two or more.
  return { total: total || null, backfilled, sessions: per.size || null, median: median(counts), max: counts.length ? Math.max(...counts) : null,
    single: counts.length ? counts.length - multi.length : null, multiSessions: multi.length || null, medianMulti: median(multi),
    daily: Object.entries(daily).sort().map(([day, n]) => ({ day, n })) };
}

// --- compactions: one per compact_boundary record in the transcripts (reported by Claude Code itself: trigger, tokens before and after) ---
// Only counts and token numbers are kept. Share dropped = 1 - post/pre for each compaction that has both numbers; the typical value is the median.
// Nothing computable is 0: it is null. Same session filter as the other blocks (the paired span counts only sessions that sent telemetry).
function compactStats(sinceMs, untilMs, sids) {
  const per = new Map(), drops = [], events = []; let total = 0, auto = 0, manual = 0;
  for (const [, c] of state.merged?.compacts || []) {
    if (c.ms < sinceMs || c.ms >= untilMs || (sids && !sids.has(c.sid))) continue;
    events.push({ ms: c.ms, sid: c.sid, trigger: c.trig, pre: c.pre, post: c.post });
    total++; if (c.trig === 'auto') auto++; else if (c.trig === 'manual') manual++;
    if (c.sid) per.set(c.sid, (per.get(c.sid) || 0) + 1);
    if (c.pre > 0 && c.post != null && c.post <= c.pre) drops.push(1 - c.post / c.pre);
  }
  const counts = [...per.values()];
  // A span that starts after the earliest transcript on disk was fully readable, so "no compactions" is a real 0; before that it is unknown (null).
  const covered = state.merged?.sawSystem && state.merged.first != null && sinceMs >= state.merged.first, zero = covered ? 0 : null;
  return { total: total || zero, auto: total || covered ? auto : null, manual: total || covered ? manual : null, sessions: per.size || zero, sessions4: counts.length ? counts.filter((n) => n >= 4).length : zero,
    max: counts.length ? Math.max(...counts) : null, medianDropShare: median(drops), dropN: drops.length,
    // Each compaction with its time (ms since epoch), oldest first, at most 200 (the newest). Added for inference: when in a session context was compacted, and how much it dropped.
    events: events.sort((x, y) => x.ms - y.ms).slice(-200) };
}
// Per-session counts for the session rows: { get(sid), v }. get is the number of compactions in the window, 0 if that session's transcript was read and had none, null if it was not read. null when no transcript read happened yet.
export function compactionCounts(sinceMs = 0) {
  const m = state.merged; if (!m?.compacts) return null;
  const per = new Map(); for (const [, c] of m.compacts) if (c.ms >= sinceMs && c.sid) per.set(c.sid, (per.get(c.sid) || 0) + 1);
  return { v: `${state.version}|${sinceMs}`, get: (sid) => per.get(sid) ?? (m.sawSystem && m.seen?.has(sid) ? 0 : null) };
}

// One repo name when every session of the project resolves to the same repo; 'mixed' when they disagree (the same folder name in two repos); null when none resolved.
const repoOfProject = (set) => { const r = [...set].filter(Boolean), u = new Set(r); return !r.length ? null : u.size === 1 && r.length === set.size ? r[0] : 'mixed'; };

// --- per-file edit counts (for rewrite detection) ---
// Counted edits (not rejected, not failed) per file id in the span. A file edited many times, or written whole (Write) after it already existed, is a rewrite candidate.
// Served: how many distinct files, how many were edited 2+ times, the most edits to one file, a histogram of edits per file, and the 10 most-edited files as opaque ids with
// class, edit and write counts, chars and first/last time. Ids are salted hashes (see above): they say "same file", never which file. Nothing computable is null.
function fileEditStats(byFile) {
  if (!byFile.size) return { distinct: 0, edited2plus: 0, writes: 0, maxEdits: null, histogram: [], top: [] };
  const hist = new Map(); let two = 0, writes = 0, max = 0;
  for (const t of byFile.values()) { hist.set(t.edits, (hist.get(t.edits) || 0) + 1); if (t.edits >= 2) two++; writes += t.writes; if (t.edits > max) max = t.edits; }
  const top = [...byFile.entries()].sort((x, y) => y[1].edits - x[1].edits || y[1].chars - x[1].chars).slice(0, 10)
    .map(([id, t]) => ({ file: id, cls: t.cls, edits: t.edits, writes: t.writes, chars: t.chars, firstMs: t.firstMs, lastMs: t.lastMs }));
  return { distinct: byFile.size, edited2plus: two, writes, maxEdits: max, histogram: [...hist.entries()].sort((x, y) => x[0] - y[0]).map(([edits, files]) => ({ edits, files })), top };
}

// --- view ---
const blankClass = () => ({ edits: 0, chars: 0, lines: 0 });
const blankOp = () => ({ calls: 0, chars: 0 });
function block(idx, tpc, opsTpc, sinceMs, paired, untilMs = Infinity) {
  const cls = Object.fromEntries(CLASSES.map((c) => [c, blankClass()])), daily = {};
  const edits = { seen: 0, joined: 0, unjoined: 0, rejected: 0, failed: 0, counted: 0, countedJoined: 0, countedUnjoined: 0 };
  const ops = Object.fromEntries(CATEGORIES.map((c) => [c, blankOp()])), opsDaily = {}, via = { shell: 0, mcp: 0, agent: 0 }, heredoc = blankOp();
  const calls = { seen: 0, joined: 0, unjoined: 0, rejected: 0, failed: 0, failedChars: 0, counted: 0, countedJoined: 0, countedUnjoined: 0 };
  const sids = paired ? new Set(idx.api.filter((x) => x.ms >= sinceMs && x.ms < untilMs).map((x) => x.sid)) : null;  // numerator and denominator come from the same sessions
  const byProj = new Map(), pj = (sid) => { let n = projs.get(sid); if (n === undefined) projs.set(sid, (n = projectFor(sid) || 'unknown')); let t = byProj.get(n); if (!t) byProj.set(n, (t = { files: 0, commands: 0, edits: 0, calls: 0, repos: new Set() })); let r = repos.get(sid); if (r === undefined) repos.set(sid, (r = repoFor(sid))); t.repos.add(r); return t; }, repos = new Map(), projs = new Map();
  const byFile = new Map();  // opaque file id -> { cls, edits, writes, chars, firstMs, lastMs } over the counted edits
  for (const [id, e] of state.merged?.edits || []) {
    if (e.ms < sinceMs || e.ms >= untilMs || (sids && !sids.has(e.sid))) continue;
    const d = idx.dec.get(id); edits.seen++; d ? edits.joined++ : edits.unjoined++;
    if (d === 'reject') { edits.rejected++; continue; }
    if (e.err) { edits.failed++; continue; }
    edits.counted++; d ? edits.countedJoined++ : edits.countedUnjoined++;
    const day = (daily[localDay(e.ms)] ??= Object.fromEntries(CLASSES.map((c) => [c, blankClass()])));
    for (const t of [cls[e.cls], day[e.cls]]) { t.edits++; t.chars += e.chars; t.lines += e.lines; }
    { const t = pj(e.sid); t.files += e.chars * tpc[e.cls]; t.edits++; }
    if (e.fid) { const t = byFile.get(e.fid) ?? byFile.set(e.fid, { cls: e.cls, edits: 0, writes: 0, chars: 0, firstMs: e.ms, lastMs: e.ms }).get(e.fid); t.edits++; if (e.w) t.writes++; t.chars += e.chars; if (e.ms < t.firstMs) t.firstMs = e.ms; if (e.ms > t.lastMs) t.lastMs = e.ms; }
  }
  for (const [id, e] of state.merged?.ops || []) {  // tier 2b: same filters as the edits above (paired sessions, rejected, failed), same join by tool_use_id
    if (e.ms < sinceMs || e.ms >= untilMs || (sids && !sids.has(e.sid))) continue;
    const d = idx.dec.get(id); calls.seen++; d ? calls.joined++ : calls.unjoined++;
    if (d === 'reject') { calls.rejected++; continue; }
    if (e.err) { calls.failed++; calls.failedChars += e.chars; continue; }
    calls.counted++; d ? calls.countedJoined++ : calls.countedUnjoined++; via[e.via]++;
    const day = (opsDaily[localDay(e.ms)] ??= Object.fromEntries(CATEGORIES.map((c) => [c, blankOp()])));
    // Heredoc bodies written into a file are counted under the write (file-ops, or service-config on a system path), not under the call's own category:
    // `cat > t.py <<EOF ... EOF` followed by a test run is one call (build-test-run) whose file text is file-ops. Chars are conserved; the call is counted once.
    let moved = 0; for (const [c, n] of e.fp || []) { moved += n; for (const t of [ops[c], day[c]]) t.chars += n; }
    for (const t of [ops[e.cat], day[e.cat]]) { t.calls++; t.chars += e.chars - moved; }
    if (moved) { heredoc.calls++; heredoc.chars += moved; }
    if (e.cat !== 'inspection' || moved) { const t = pj(e.sid); t.commands += (e.cat === 'inspection' ? moved : e.chars) * opsTpc; t.calls++; }
  }
  // tier 2c: text written back to the user, and readable reasoning (thinking blocks with text; encrypted ones carry none and are only counted)
  const text = { talkChars: 0, thinkChars: 0, records: 0, reasoningBlocks: 0, reasoningOpaque: 0 }, textDaily = {};
  for (const [, t] of state.merged?.texts || []) {
    if (t.ms < sinceMs || t.ms >= untilMs || (sids && !sids.has(t.sid))) continue;
    text.records++; text.talkChars += t.talk; text.thinkChars += t.think; text.reasoningBlocks += t.tb; text.reasoningOpaque += t.opaque;
    const d = (textDaily[localDay(t.ms)] ??= { talk: 0, think: 0 }); d.talk += t.talk; d.think += t.think;
  }
  const tok = (o, c) => ({ ...o, tokens: Math.round(o.chars * tpc[c]) });
  const otok = (o) => ({ ...o, tokens: Math.round(o.chars * opsTpc) });
  const classes = Object.fromEntries(CLASSES.map((c) => [c, tok(cls[c], c)]));
  const sum = (f) => CLASSES.reduce((n, c) => n + f(classes[c]), 0);
  classes.total = { edits: sum((x) => x.edits), chars: sum((x) => x.chars), lines: sum((x) => x.lines), tokens: sum((x) => x.tokens) };
  const cats = Object.fromEntries(CATEGORIES.map((c) => [c, otok(ops[c])]));
  const osum = (cs) => { const t = cs.reduce((n, c) => ({ calls: n.calls + ops[c].calls, chars: n.chars + ops[c].chars }), blankOp()); return otok(t); };
  const work = CATEGORIES.filter((c) => c !== 'inspection');
  const operations = { calls: { ...calls, failedTokens: Math.round(calls.failedChars * opsTpc) }, via, categories: cats,
    work: osum(work), inspection: osum(['inspection']), total: osum(CATEGORIES), heredocFiles: otok(heredoc),
    daily: Object.entries(opsDaily).sort().map(([day, d]) => ({ day, ...Object.fromEntries(CATEGORIES.map((c) => [c, otok(d[c])])) })) };
  const projects = { list: [...byProj.entries()].map(([project, t]) => ({ project, repo: repoOfProject(t.repos), files: Math.round(t.files), commands: Math.round(t.commands), tokens: Math.round(t.files + t.commands), edits: t.edits, calls: t.calls })).filter((x) => x.tokens > 0 || x.edits || x.calls).sort((x, y) => y.tokens - x.tokens) };
  text.talkTokens = Math.round(text.talkChars * opsTpc); text.thinkTokens = Math.round(text.thinkChars * opsTpc);
  text.daily = Object.entries(textDaily).sort().map(([day, d]) => ({ day, talk: Math.round(d.talk * opsTpc), reasoning: Math.round(d.think * opsTpc) }));
  return { sinceMs, edits, classes, operations, text, projects, fileEdits: fileEditStats(byFile), turns: turnStats(idx, sinceMs, untilMs, !paired), compactions: compactStats(sinceMs, untilMs, sids),
    daily: Object.entries(daily).sort().map(([day, d]) => ({ day, ...Object.fromEntries(CLASSES.map((c) => [c, tok(d[c], c)])) })) };
}

// The slices of one block's reported output, in the order of the bar. Each is { tokens, share }. Unattributed = reported output - every attributed slice, never negative.
// Failed calls are carved out of what is left: their argument tokens are inside it by construction. If the estimates overshoot reported output, the slices sum to more than 100% and `overrun` says so.
export const SLICES = ['files', 'work', 'look', 'talk', 'reasoning', 'failed', 'resid'];
// Blended output-token price over the reported rows of a span: sum(output tokens x the model's output rate) / sum(output tokens), $ per million.
// Output tokens only (never input or cache). Models with no known rate are left out of the average and reported as unpriced; local models are $0.
function outputPrice(idx, fromMs, untilMs = Infinity) {
  let tok = 0, usd = 0, unpriced = 0;
  for (const x of idx.api) {
    if (x.ms < fromMs || x.ms >= untilMs || !(x.out > 0)) continue;
    const r = x.model && !x.model.startsWith('claude-') ? [0, 0] : rateOf(x.model)?.r;
    if (!r) { unpriced += x.out; continue; }
    tok += x.out; usd += x.out * r[1] / 1e6;
  }
  return { perMTok: tok ? usd / tok * 1e6 : null, pricedTokens: tok, unpricedTokens: unpriced, version: PRICING_VERSION };
}
// Change against the previous equal window (7, 30 or 90 days only): the same paired block over [now - 2d, now - d), as share points.
// Hidden unless reported output and transcripts cover at least half of that earlier window, because a share over a thin slice would not be comparable.
function previousWindow(idx, tpc, otpc, days, cur, nowMs, tpcFrom) {
  if (![7, 30, 90].includes(days)) return null;
  const len = days * 864e5, until = nowMs - len, from = until - len;
  const apiFrom = idx.api.reduce((m, x) => Math.min(m, x.ms), Infinity), start = Math.max(from, apiFrom, tpcFrom ?? 0);
  const coverage = Math.max(0, Math.min(1, (until - start) / len));
  const b = block(idx, tpc, otpc, from, true, until);
  const out = idx.api.reduce((n, x) => (x.ms >= from && x.ms < until ? n + x.out : n), 0);
  if (!(out > 0) || coverage < 0.5) return { available: false, coverage: round(coverage, 2), fromMs: from, untilMs: until, reportedOutput: out };
  const slices = sliceSet(b, out, outputPrice(idx, from, until));
  const delta = Object.fromEntries(SLICES.map((k) => [k, cur.slices[k].share == null ? null : (cur.slices[k].share - (slices[k].share || 0)) * 100]));  // percentage points
  return { available: true, coverage: round(coverage, 2), fromMs: from, untilMs: until, reportedOutput: out, slices, delta };
}
// By project: where file text and commands went per project (the cwd folder name the sessions endpoint shows). Top 10 by tokens, the rest as `others`.
// Share is of reported output. Off this machine the receiver turns every `project` value into a per-process alias, never the folder name.
function projectView(list, out, price) {
  const add = (x) => ({ ...x, share: out > 0 ? x.tokens / out : null, usd: price?.perMTok != null ? x.tokens * price.perMTok / 1e6 : null });
  const top = list.slice(0, 10).map(add), rest = list.slice(10);
  const o = rest.reduce((n, x) => ({ files: n.files + x.files, commands: n.commands + x.commands, tokens: n.tokens + x.tokens, edits: n.edits + x.edits, calls: n.calls + x.calls }), { files: 0, commands: 0, tokens: 0, edits: 0, calls: 0 });
  return { list: top, others: rest.length ? { count: rest.length, ...add(o) } : null, count: list.length };
}
// Live-call tags: the category tier 2 / 2b gave a recent call, by tool_use_id, so the live feed can use the same sorting as the tables.
// The OTel tool_result event carries the tool name, a success flag and the id but no command text (and a generic name for MCP calls), so for most calls the category
// comes from the transcript read, joined by id. Values are 'writes' (a file edit), 'failed', or an operations category (inspection included). Nothing else leaves: no ids of other calls, no names, no text.
let tagMemo = { v: -1 };
function callTags(nowMs) {
  if (tagMemo.v === state.version) return tagMemo.t;
  const from = nowMs - 3 * 36e5, got = [];
  for (const [id, e] of state.merged.edits) if (e.ms >= from) got.push([e.ms, id, e.err ? 'failed' : 'writes']);
  for (const [id, e] of state.merged.ops) if (e.ms >= from) got.push([e.ms, id, e.err ? 'failed' : e.cat]);
  got.sort((x, y) => y[0] - x[0]);
  return (tagMemo = { v: state.version, t: Object.fromEntries(got.slice(0, 400).map(([, id, tag]) => [id, tag])) }).t;
}

// Tags that outlive a restart: resolved tags are kept in the row index (src/db.mjs `calltags`: id, time, category name) and read back when the transcript cache is empty or behind.
let tagStore = null; const savedTags = new Map();
export function setTagStore(s) { tagStore = s; savedTags.clear(); }

// Without the transcript, the category rules still decide some calls from the tool name alone (docs/artifact-measurement.md, "Live calls"):
// a failed call is failed whatever it was; the four file tools are writes; Read/Grep/Glob and the other read-only tools are looks; delegation (Agent, Task, Workflow, SendMessage) is orchestration.
// Bash and Monitor need the command text, and an MCP call arrives under the generic name `mcp_tool` (server and tool are not in the event), so those wait for the transcript.
const FILE_TOOLS = new Set(EDIT_TOOLS), LOOK_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'ToolSearch', 'TodoRead']);
const SHELL_TOOLS = new Set(['Bash', 'Monitor']);
export function toolTag(tool, ok) {
  if (!ok) return { tag: 'failed', src: 'event' };
  if (FILE_TOOLS.has(tool)) return { tag: 'writes', src: 'tool' };
  if (LOOK_TOOLS.has(tool)) return { tag: 'inspection', src: 'tool' };
  if (ORCH_TOOLS.includes(tool)) return { tag: 'orchestration', src: 'tool' };
  if (SHELL_TOOLS.has(tool)) return { tag: 'command', src: 'pending' };
  if (tool === 'mcp_tool' || String(tool).startsWith('mcp__')) return { tag: 'mcp', src: 'pending' };
  return { tag: 'other', src: 'unsorted' };  // a harness tool the tables do not sort (skills, scheduling, questions)
}
// The newest tool calls of the last three hours, each { tag, src }: src is 'transcript' (matched by id), 'saved' (matched earlier, kept across a restart), 'event' (the call failed),
// 'tool' (decided by the tool name), 'unsorted' (a tool the tables do not sort) or 'pending' (needs the transcript: a shell command or an MCP call not read yet).
let liveMemo = { k: '' };
function liveCalls(rows, nowMs) {
  const from = nowMs - 3 * 36e5, recent = [];
  for (const r of (typeof rows.since === 'function' ? rows.since(from) : rows)) {
    if (r.name !== 'claude_code.tool_result' || !r.attrs?.tool_use_id) continue;
    const ms = msOf(r); if (ms >= from) recent.push([ms, r]);
  }
  recent.sort((x, y) => y[0] - x[0]); recent.length = Math.min(recent.length, 80);
  const key = `${state.version}|${recent.length}|${recent[0]?.[1].attrs.tool_use_id}|${recent.at(-1)?.[1].attrs.tool_use_id}|${tagStore ? 1 : 0}`;
  if (liveMemo.k === key) return liveMemo.v;
  const mem = state.merged ? callTags(nowMs) : {}, saved = tagStore ? tagStore.recent(from, 800) : new Map();
  const calls = {}, fresh = [], pendingSids = new Set();
  for (const [ms, r] of recent) {
    const a = r.attrs, id = a.tool_use_id, ok = a.success === 'true' || a.success === true;
    let v;
    if (mem[id]) v = { tag: mem[id], src: 'transcript' };
    else if (saved.has(id)) v = { tag: saved.get(id), src: 'saved' };
    else v = toolTag(a.tool_name, ok);
    if (!ok && v.src !== 'transcript') v = { tag: 'failed', src: 'event' };
    calls[id] = v;
    if (v.src === 'transcript' && savedTags.get(id) !== v.tag && saved.get(id) !== v.tag) fresh.push([id, ms, v.tag]);
    if (v.src === 'pending' && a['session.id']) pendingSids.add(a['session.id']);
  }
  if (tagStore && fresh.length) { try { tagStore.save(fresh); if (savedTags.size > 4000) savedTags.clear(); for (const [id, , tag] of fresh) savedTags.set(id, tag); } catch {} }
  const v = { calls, pendingSids };
  return (liveMemo = { k: key, v }).v;
}
function sliceSet(p, out, price) {
  const O = p.operations, T = p.text, left = Math.max(0, out - p.classes.total.tokens - O.total.tokens - T.talkTokens - T.thinkTokens);
  const failed = Math.min(O.calls.failedTokens || 0, left);
  const tokens = { files: p.classes.total.tokens, work: O.work.tokens, look: O.inspection.tokens, talk: T.talkTokens, reasoning: T.thinkTokens, failed, resid: left - failed };
  return Object.fromEntries(SLICES.map((k) => [k, { tokens: tokens[k], share: out > 0 ? tokens[k] / out : null, usd: price?.perMTok != null ? tokens[k] * price.perMTok / 1e6 : null }]));
}

// win = { since, paired } (ms). `paired` starts where OTel exists: code share and the residual only make sense there, because
// reported output tokens exist only from then on. The whole window is shown separately, like the git counts.
export function artifactView(rows, win) {
  artifactScan();
  const base = { grade: 'derived', rules: 'docs/artifact-measurement.md', rulesVersion: RULES_VERSION, classifier: CLASSIFIER_VERSION, operationsRules: OPS_VERSION, status: state.status, error: state.error,
    scannedAt: state.at || null, transcripts: state.scanned, progress: state.progress && { ...state.progress } };
  // The newest calls are tagged now from what is known; the sessions of calls that still need the transcript are read right away in the background (cheap: only appended bytes).
  const live = liveCalls(rows, win.now ?? Date.now());
  if (live.pendingSids.size) artifactRefreshSessions(live.pendingSids);
  if (!state.merged) return { ...base, liveCalls: live.calls };
  const idx = otelIndex(rows), fit = ratioFit(idx), tpc = fit.tpc;
  const otpc = fit.ops.tpc, whole = block(idx, tpc, otpc, win.since, false), same = win.paired <= win.since;
  delete whole.projects;  // per-project rows are served for the paired span only
  const p = same ? block(idx, tpc, otpc, win.since, true) : block(idx, tpc, otpc, win.paired, true);
  const out = idx.api.reduce((n, x) => (x.ms >= p.sinceMs ? n + x.out : n), 0);  // reported output tokens in the paired span
  const price = outputPrice(idx, p.sinceMs);
  const share = (t) => (out > 0 ? t / out : null), art = p.classes.total.tokens, O = p.operations, T = p.text, ops2 = out - art - O.total.tokens, before = out - art;
  const resid = ops2 - T.talkTokens - T.thinkTokens;  // tier 3: whatever neither tier 2, 2b nor 2c explains
  // Output tokens per turn: reported output of the span (main thread and subagents, harness excluded) over the turns in the same span. Both are reported counts.
  p.turns.outputPerTurn = p.turns.total && out > 0 ? out / p.turns.total : null;
  whole.turns.outputPerTurn = null;  // only the paired span has reported output to divide
  const paired = { same, ...p, reportedOutput: out,
    shares: { ...Object.fromEntries(CLASSES.map((c) => [c, share(p.classes[c].tokens)])), artifact: share(art),
      operations: { ...Object.fromEntries(CATEGORIES.map((c) => [c, share(O.categories[c].tokens)])), work: share(O.work.tokens), inspection: share(O.inspection.tokens), total: share(O.total.tokens) } },
    price, slices: sliceSet(p, out, price), projects: projectView(p.projects.list, out, price),
    // Tier 3: by difference, not measured. Reported output minus tier-2 file text, ALL tier-2b operations (inspection included), and tier-2c text to the user and readable reasoning.
    // If the estimates overshoot reported output the residual is floored at 0 and flagged. `beforeOperations` is the tier-2-only residual and `beforeText` the residual before tier 2c, for comparison.
    residual: { tokens: Math.max(0, resid), share: share(Math.max(0, resid)), overrun: resid < 0, beforeOperations: { tokens: Math.max(0, before), share: share(Math.max(0, before)) }, beforeText: { tokens: Math.max(0, ops2), share: share(Math.max(0, ops2)) },
      reasoning: { blocks: T.reasoningBlocks, opaque: T.reasoningOpaque, readableChars: T.thinkChars } } };
  const previous = win.days ? previousWindow(idx, tpc, otpc, win.days, paired, win.now ?? Date.now(), state.merged.first) : null;
  return { ...base, ratio: { tokensPerChar: Object.fromEntries(CLASSES.map((c) => [c, round(tpc[c], 4)])), charsPerToken: Object.fromEntries(CLASSES.map((c) => [c, round(1 / tpc[c], 2)])),
      source: fit.source, fit: fit.fit, pooled: fit.pooled, fallback: FALLBACK_TPC,
      operations: { tokensPerChar: round(otpc, 4), charsPerToken: round(1 / otpc, 2), source: fit.ops.source },
      price: { method: 'blended output-token price: sum of output tokens x each model\'s output rate (src/pricing.mjs) / output tokens, over the paired span. Output tokens only: input and cache are not included.', version: PRICING_VERSION },
      text: { tokensPerChar: round(otpc, 4), charsPerToken: round(1 / otpc, 2), source: fit.ops.source },  // tier 2c converts with the pooled rate too
      method: 'least squares of reported output_tokens on generated chars, per request_id, over requests that are nearly all generated file text' },
    // Earliest transcript record on disk: transcripts are not kept forever, so edits before this are unknown, not zero.
    transcriptsFromMs: state.merged.first,
    window: whole, paired, previous, callTags: callTags(win.now ?? Date.now()), liveCalls: live.calls };
}

// Test hook: scripts/test-artifact.mjs loads a synthetic transcript read instead of scanning ~/.claude/projects.
export const __test = {
  root(dir) { ROOT = dir; files.clear(); },
  scan: async () => { await scanAll(); state.status = 'ready'; state.at = Date.now(); },
  refresh: (sids) => artifactRefreshSessions(sids, { minGapMs: 0 }),
  restart() { state.progress = null; refreshAt = 0; state.merged = null; state.status = 'pending'; state.at = 0; state.running = false; files.clear(); savedTags.clear(); tagMemo = { v: -1 }; liveMemo = { k: '' }; fitMemo = { k: '' }; idxMemo = { n: -1 }; },
  projectOf(fn) { projectFor = fn; },
  repoOf(fn) { repoFor = fn; },
  load(m) { state.merged = { edits: new Map(), ops: new Map(), reqs: new Map(), texts: new Map(), compacts: new Map(), seen: new Set(), sawSystem: false, first: null, ...m }; state.status = 'ready'; state.at = Date.now(); state.running = false; state.version++; fitMemo = { k: '' }; idxMemo = { n: -1 }; liveMemo = { k: '' }; },
};
