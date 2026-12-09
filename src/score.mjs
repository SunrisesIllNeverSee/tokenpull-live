// Aggregate captured Claude Code telemetry into pillars + SigRank board metrics.
import fs from 'node:fs';
// Same metric code the TUI and leaderboard use (token-cascade → tteop-spec).
import { resolveCascade } from './cascade.mjs';
import { estimateCost } from './pricing.mjs';
const { cascade } = await resolveCascade();

// Typed chars -> tokens (fit from transcripts: N ≈ 0.454·chars − 188 for long prompts; ~3.6 chars/token short).
export const typedTokens = (chars) => (chars > 500 ? 0.454 * chars - 188 : chars / 3.6);

// Incremental JSONL loader: only parses bytes appended since the last call. Rows are kept slim (see slim()): the full
// OTLP record (resource attrs, span ids, events, ...) is never read by any consumer, so it is not held in memory.
const cache = new Map();
const EMPTY = Object.freeze([]);
const NOBUF = Buffer.alloc(0);
const CHUNK = 8 << 20;  // read big files in chunks: never hold the whole file as one buffer plus one string

// Attributes any consumer reads (audited across score, sessions, history, extras, artifact, pricing, export, usage).
// Everything else is dropped on load. tool_use_id is read only on tool_decision and tool_result rows (the live feed's tags join on it, and it must survive a restart), request_id only on api_request rows.
const KEEP = new Set(['session.id', 'event.timestamp', 'model', 'query_source', 'input_tokens', 'output_tokens', 'cache_read_tokens',
  'cache_creation_tokens', 'cost_usd', 'duration_ms', 'ttft_ms', 'prompt_length', 'tool_name', 'success', 'tool_result_size_bytes',
  'decision', 'type', 'language', 'agent_type', 'subagent.type', 'backfill', 'provenance', 'estimated']);
// Low-cardinality strings are shared instead of copied per row.
const INTERN_KEYS = new Set(['session.id', 'model', 'query_source', 'tool_name', 'decision', 'success', 'type', 'language', 'agent_type', 'subagent.type', 'provenance']);
let pool = new Map();
const intern = (v) => { if (typeof v !== 'string' || v.length > 80) return v; const h = pool.get(v); if (h !== undefined) return h; if (pool.size > 50000) pool = new Map(); pool.set(v, v); return v; };
// Failing streak per tool: the newest run of consecutive failed results, as a count. Counts only.
// The server does not know the page's threshold (TOOL_STREAK_MIN, 3), so each tool keeps its newest TOOL_STREAK_CAP results: generous on purpose. A run longer than the cap reads as the cap.
// Results are deduped by tool_use_id per tool (first arrival wins), so a retried or re-exported row cannot inflate the run. A result with no tool_use_id cannot be deduped or matched to a rejection, so it always counts.
// Results you rejected (by tool_use_id) are skipped: they neither extend nor break the run. Equal timestamps: the later arrival is newer.
export const TOOL_STREAK_CAP = 50;
const newestFirst = (p, q) => q[0] - p[0] || q[3] - p[3];
export function addResult(st, ms, ok, id) {  // st = { win: [[ms, ok, id, arrival]], ids: Set, n }
  if (id) { if (st.ids.has(id)) return; st.ids.add(id); }
  st.win.push([ms, ok, id || null, st.n++]);
  if (st.win.length > 2 * TOOL_STREAK_CAP) {  // trim in batches: memory stays under 2 x cap per tool
    st.win.sort(newestFirst); st.win.length = TOOL_STREAK_CAP;
    st.ids = new Set(st.win.filter((x) => x[2]).map((x) => x[2]));
  }
}
export const newResultState = () => ({ win: [], ids: new Set(), n: 0 });
export function failStreak(st, rejected) {
  let n = 0;
  for (const [, ok, id] of [...(st?.win || [])].sort(newestFirst).slice(0, TOOL_STREAK_CAP)) {
    if (id && rejected?.has(id)) continue;
    if (ok) break;
    n++;
  }
  return n;
}
export function slim(r) {
  if (!r || typeof r !== 'object') return r;
  const o = { kind: intern(r.kind), name: intern(r.name) };
  if (r.value !== undefined) o.value = r.value;
  if (r.time !== undefined) o.time = r.time;
  if (r.end !== undefined) o.end = r.end;
  const a = r.attrs;
  if (a && typeof a === 'object') {
    const k = {};
    // tool_use_id stays on every tool_result row (about 50 bytes each): the Artifact page's live feed matches calls to their transcript category by id,
    // and a row imported after a restart or an index rebuild must carry the same id as it did when it arrived live.
    for (const key in a) {
      if (KEEP.has(key) || (key === 'tool_use_id' && (r.name === 'claude_code.tool_decision' || r.name === 'claude_code.tool_result')) || (key === 'request_id' && r.name === 'claude_code.api_request'))
        k[key] = INTERN_KEYS.has(key) ? intern(a[key]) : a[key];
    }
    o.attrs = k;
  } else if ('attrs' in r) o.attrs = a;
  return o;
}

export function load(file) {
  if (!fs.existsSync(file)) return EMPTY;
  const c = cache.get(file) || { offset: 0, rows: [], tail: NOBUF };
  const size = fs.statSync(file).size;
  if (size < c.offset) Object.assign(c, { offset: 0, rows: [], tail: NOBUF });
  if (size > c.offset) {
    const fd = fs.openSync(file, 'r'); const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - c.offset));
    try {
      while (c.offset < size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - c.offset), c.offset);
        if (!n) break;
        const data = c.tail.length ? Buffer.concat([c.tail, buf.subarray(0, n)]) : buf.subarray(0, n);
        let start = 0, nl;
        while ((nl = data.indexOf(10, start)) !== -1) {
          if (nl > start) { try { c.rows.push(slim(JSON.parse(data.toString('utf8', start, nl)))); } catch {} }
          start = nl + 1;
        }
        c.tail = Buffer.from(data.subarray(start));  // copy: buf is reused for the next chunk
        c.offset += n;
      }
    } finally { fs.closeSync(fd); }
  }
  cache.set(file, c);
  return c.rows;
}

export const forget = (file) => cache.delete(file);

// Verified (live OTel) vs estimated (rebuilt from transcripts): backfill rows carry attrs.backfill.
export const rowSource = (r) => (r.attrs?.backfill ? 'transcript' : 'otel');
export const mixSource = (set) => (set.size > 1 ? 'mixed' : set.has('transcript') ? 'transcript' : 'otel');

// Provenance grade per row, decided here (the view never guesses). A row can name its own grade (attrs.provenance) or flag
// attrs.estimated; otherwise backfill rows are 'logged', claude_code.* OTel rows are 'reported', anything else is 'unknown'.
export const GRADES = ['reported', 'computed', 'logged', 'estimated', 'native-log', 'git-local', 'derived'];
export function rowGrade(r) {
  const a = r.attrs || {};
  if (GRADES.includes(a.provenance)) return a.provenance;
  if (a.estimated === true || a.estimated === 'true') return 'estimated';
  if (a.backfill) return 'logged';
  return String(r.name || '').startsWith('claude_code.') ? 'reported' : 'unknown';
}
// One grade for an aggregate: the single grade, 'mixed' when several, 'unknown' when empty. gradeList names the members.
export const gradeOf = (set) => (!set || !set.size ? 'unknown' : set.size > 1 ? 'mixed' : [...set][0]);
export const gradeList = (set) => [...(set || [])].sort();
export const gradeFields = (set) => ({ grade: gradeOf(set), grades: gradeList(set) });

const blank = () => ({ requests: 0, prompts: 0, chars: 0, typed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costTokens: 0, costEst: 0, unpriced: 0 });
const gblank = () => ({ ...blank(), gr: new Set() });  // + the set of provenance grades that fed it

// Where OTel starts, from data: first non-backfill row vs first row of any kind (memoized per row count).
// Cache key for a row set: its size and, for the SQLite-backed set, its version (bumped when a file import adds or removes rows), so a rewrite that keeps the count cannot serve a stale answer.
export const rowsKey = (rows) => `${rows.length}:${rows.version ?? 0}`;
let covMemo = { n: -1 };
export function otelSpan(rows) {
  const key = rowsKey(rows);
  if (covMemo.n === key) return covMemo;
  if (typeof rows.span === 'function') return (covMemo = { n: key, ...rows.span() });  // SQLite-backed row set: answered by two indexed queries
  let otel = Infinity, any = Infinity;
  for (const r of rows) { const ms = msOf(r); if (!ms) continue; if (ms < any) any = ms; if (!r.attrs?.backfill && ms < otel) otel = ms; }
  return (covMemo = { n: key, otel, any });
}
const add = (a, b) => { for (const k of Object.keys(blank())) a[k] += b[k] || 0; return a; };
// [ms, row] pairs with a usable time, ordered by time then file order. minMs null = every row with a time; else ms >= minMs.
// SQLite-backed row sets stream this in index order; plain arrays are sorted (stable) as before.
export const byTime = (rows, minMs = null) => (typeof rows.byTime === 'function' ? rows.byTime(minMs)
  : rows.map((r) => [msOf(r), r]).filter(([ms]) => (minMs == null ? ms : ms >= minMs && ms)).sort((a, b) => a[0] - b[0]));
export const msOf = (r) => Number(BigInt(r.time || r.end || 0) / 1000000n) || Date.parse(r.attrs?.['event.timestamp'] || '') || 0;

// Who issued an API call: you (main thread), a subagent, compaction, or other harness work.
export function sourceOf(q = '') {
  if (!q || q === 'main' || q === 'sdk' || q.startsWith('repl_main')) return 'you';
  // Real subagents report `agent:<type>` (e.g. agent:builtin:general-purpose); `agent_summary` is harness work.
  if (q.startsWith('agent:') || q.includes('subagent')) return 'subagents';
  if (q.includes('compact')) return 'compaction';
  return 'harness';
}
// Claude Code's own background calls (WebFetch/WebSearch summarizers, agent_summary, titles, suggestions)
// never appear in transcripts, so tokenpull and the board have never counted them. Keep them out of the
// scored pillars for parity; they are reported separately as sources.harness.
export const isHarness = (q) => sourceOf(q) === 'harness';

export function ratios(t) {
  const out = {};
  for (const [label, I] of [['logged', t.input], ['typed', t.typed]]) {
    out[label] = I > 0 ? {
      input: I, velocity: t.output / I, leverage: t.cacheRead / I,
      yield: (t.cacheRead * t.output) / (I * I), cio: `${(t.cacheRead / I).toFixed(1)}:1:${(t.output / I).toFixed(2)}`,
    } : null;
  }
  return out;
}

// Board row for one input definition: pillars + Υ, SNR, Lev, Vel, 10x, Class, Scale V, Σ/day, construction, $/1M.
function boardRow(t, I, windowDays) {
  if (!(I > 0)) return null;
  const c = cascade(I, t.output, t.cacheWrite, t.cacheRead);
  const total = c.pillars.total;
  return { ...c, input: I, total, perDay: total / windowDays, scaleV: total > 0 ? Math.log10(total) : 0,
    construction: t.cacheRead > 0 ? t.cacheWrite / t.cacheRead : 0, costPer1M: t.costTokens > 0 ? (t.cost / t.costTokens) * 1e6 : 0,
    hitRate: (t.cacheRead + t.cacheWrite + t.input) > 0 ? t.cacheRead / (t.cacheRead + t.cacheWrite + t.input) : 0,
    cio: `${(t.cacheRead / I).toFixed(1)}:1:${(t.output / I).toFixed(2)}` };
}

// OTel coverage of a window, from data: days of the window that fall on or after the first live OTel event.
function coverage(rows, sinceMs, windowDays) {
  const { otel, any } = otelSpan(rows), now = Date.now(), start = sinceMs || any;
  if (!isFinite(start)) return { otelStartMs: null, spanDays: 0, otelDays: 0, full: false, otelOnly: false };
  const span = Math.max(1, Math.ceil((now - start) / 864e5)), from = Math.max(start, otel);
  return { otelStartMs: isFinite(otel) ? otel : null, spanDays: windowDays || span, otelDays: isFinite(otel) ? Math.min(windowDays || span, Math.floor((now - from) / 864e5)) : 0,  // whole days only: never round a partial day up into coverage
    full: isFinite(otel) && otel <= start, otelOnly: isFinite(otel) && otel <= any };
}

// Provider-reported edit decisions by language: top 12 by volume, a longer tail folded into 'other'. Counts only.
function editLangRows(m) {
  const rows = Object.entries(m).map(([language, c]) => ({ language, ...c })).sort((p, q) => (q.accept + q.reject) - (p.accept + p.reject));
  const cut = rows.length > 13 ? 12 : rows.length, top = rows.slice(0, cut), rest = rows.slice(cut);
  if (rest.length) top.push({ language: 'other', accept: rest.reduce((n, x) => n + x.accept, 0), reject: rest.reduce((n, x) => n + x.reject, 0), langs: rest.length });
  return top;
}

// skip(sessionId, ms) -> true leaves a row out of everything (a session that is not the operator's work); noCompaction leaves compaction requests out of total and models
// (they stay in sources.compaction), as the transcripts path never has them.
export function summarize(rows, { sinceMs = 0, windowDays = 0, skip = null, noCompaction = false } = {}) {
  const sessions = {}; const models = {}; const sources = {}; const days = {}; const total = gblank(); const rep = blank();  // rep = reported (OTel) rows only
  const tools = {}; const feed = []; const ship = { added: 0, removed: 0, commits: 0, prs: 0, editAccept: 0, editReject: 0, outputReported: 0 }; const shipGr = new Set(), paceGr = new Set(), toolGr = new Set();
  const editLang = {}; const pace = { activeSec: 0, userSec: 0, ttft: [], dur: [], compactions: 0, subagents: 0, interactions: 0 };
  const sess = (sid, ms) => {
    const s = sessions[sid] ??= { id: sid, first: ms, last: ms, models: new Set(), src: new Set(), added: 0, removed: 0, tools: 0, compactions: 0, gr: new Set(), ...blank() };
    if (ms) { s.first = Math.min(s.first, ms); s.last = Math.max(s.last, ms); }
    return s;
  };
  const localDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const day = (ms) => days[localDay(ms)] ??= { ...blank(), src: new Set(), gr: new Set(), added: 0, removed: 0 };
  const tool = (n) => tools[n || 'unknown'] ??= { calls: 0, timed: 0, ok: 0, ms: 0, bytes: 0, accept: 0, reject: 0 };
  const toolRes = {}, toolRej = new Set();  // per tool: a bounded newest window of results (see failStreak), and the ids you rejected; used only for the streak count

  const pruneFeed = () => { feed.sort((p, q) => q.ms - p.ms); feed.length = Math.min(feed.length, 80); };  // stable: keeps exactly the top 80 the final sort would keep
  for (const r of (rows.since ? rows.since(sinceMs) : rows)) {
    const ms = msOf(r);
    if (ms < sinceMs) continue;
    if (feed.length >= 4096) pruneFeed();
    const a = r.attrs || {}; const sid = a['session.id'] || 'unknown'; const rs = rowSource(r), rg = rowGrade(r);
    if (skip && r.kind === 'logs' && skip(a['session.id'] || '', ms)) continue;

    if (r.kind === 'metrics') {
      const v = Number(r.value) || 0, mg = rg;
      if (/lines_of_code|commit\.count|pull_request|code_edit_tool/.test(r.name)) shipGr.add(mg); else if (r.name === 'claude_code.active_time.total') paceGr.add(mg);
      if (r.name === 'claude_code.lines_of_code.count') {
        const k = a.type === 'removed' ? 'removed' : 'added';
        ship[k] += v; sess(sid, ms)[k] += v; day(ms)[k] += v;
      } else if (r.name === 'claude_code.commit.count') ship.commits += v;
      else if (r.name === 'claude_code.pull_request.count') ship.prs += v;
      else if (r.name === 'claude_code.active_time.total') { pace.activeSec += v; if (a.type === 'user') pace.userSec += v; }
      else if (r.name === 'claude_code.code_edit_tool.decision') {
        const rej = a.decision === 'reject'; ship[rej ? 'editReject' : 'editAccept'] += v;
        const L = (editLang[String(a.language || 'unknown').slice(0, 40)] ??= { accept: 0, reject: 0 }); L[rej ? 'reject' : 'accept'] += v;  // counts only; language is the provider's label
      }
      continue;
    }

    if (r.kind === 'traces') {
      if (r.name === 'claude_code.interaction') pace.interactions++;
      // Subagents are counted from the claude_code.subagent_completed log only; counting trace spans too would double them.
      if (r.name.includes('compact')) { pace.compactions++; sess(sid, ms).compactions++; feed.push({ ms, g: rg, kind: 'compact', sid, label: 'compaction', detail: '' }); }
      continue;
    }

    if (r.kind !== 'logs') continue;
    let d = null;
    if (r.name === 'claude_code.api_request') {
      d = { requests: 1, input: +a.input_tokens || 0, output: +a.output_tokens || 0,
        cacheRead: +a.cache_read_tokens || 0, cacheWrite: +a.cache_creation_tokens || 0, cost: +a.cost_usd || 0 };
      if (d.cost) d.costTokens = d.input + d.output + d.cacheRead + d.cacheWrite;
      else if (a.backfill) {  // transcripts carry no cost: estimate it (src/pricing.mjs), kept apart from reported cost
        const e = estimateCost(a.model, d.input, d.output, d.cacheWrite, d.cacheRead);
        if (e == null) d.unpriced = d.input + d.output + d.cacheRead + d.cacheWrite; else d.costEst = e;
      }
      const src = sourceOf(a.query_source), gd = rg;
      add(sources[src] ??= gblank(), d); sources[src].gr.add(gd);
      if (noCompaction && src === 'compaction') continue;
      if (src === 'harness') {
        feed.push({ ms, g: rg, kind: 'api', sid, src, label: (a.model || '').replace('claude-', ''),
          i: d.input, o: d.output, cr: d.cacheRead, cw: d.cacheWrite, dur: +a.duration_ms || 0, cost: d.cost });
        continue;
      }
      add(models[a.model || 'unknown'] ??= gblank(), d); models[a.model || 'unknown'].gr.add(gd);
      if (gd === 'reported') { add(rep, d); ship.outputReported += d.output; }
      if (src === 'compaction') { pace.compactions++; sess(sid, ms).compactions++; }
      if (+a.ttft_ms) { pace.ttft.push(+a.ttft_ms); paceGr.add(gd); }
      if (+a.duration_ms) pace.dur.push(+a.duration_ms);
      feed.push({ ms, g: rg, kind: 'api', sid, src, label: (a.model || '').replace('claude-', ''),
        i: d.input, o: d.output, cr: d.cacheRead, cw: d.cacheWrite, dur: +a.duration_ms || 0, cost: d.cost });
      if (a.model) sess(sid, ms).models.add(a.model);
    } else if (r.name === 'claude_code.user_prompt') {
      const c = +a.prompt_length || 0;
      d = { prompts: 1, chars: c, typed: typedTokens(c) };
      feed.push({ ms, g: rg, kind: 'prompt', sid, label: 'you', chars: c, typed: d.typed });
    } else if (r.name === 'claude_code.tool_result') {
      toolGr.add(rg); const t = tool(a.tool_name); const ok = a.success === 'true' || a.success === true;
      t.calls++; if (ok) t.ok++;
      addResult(toolRes[a.tool_name || 'unknown'] ??= newResultState(), ms, ok, a.tool_use_id);
      if (a.duration_ms !== undefined) { t.timed++; t.ms += +a.duration_ms || 0; } t.bytes += +a.tool_result_size_bytes || 0;
      sess(sid, ms).tools++;
      feed.push({ ms, g: rg, kind: 'tool', sid, id: a.tool_use_id, label: a.tool_name, dur: +a.duration_ms || 0, bytes: +a.tool_result_size_bytes || 0, fail: !ok });
      continue;
    } else if (r.name === 'claude_code.subagent_completed') {  // the real subagent signal (trace spans named "subagent" do not exist)
      pace.subagents++;
      feed.push({ ms, g: rg, kind: 'agent', sid, label: a.agent_type || a['subagent.type'] || 'subagent', detail: 'completed' });
      continue;
    } else if (r.name === 'claude_code.tool_decision') {
      tool(a.tool_name)[a.decision === 'reject' ? 'reject' : 'accept']++;
      if (a.decision === 'reject' && a.tool_use_id) toolRej.add(a.tool_use_id);
      continue;
    } else continue;
    const sx = sess(sid, ms), gx = rg; sx.src.add(rs); day(ms).src.add(rs); sx.gr.add(gx); day(ms).gr.add(gx); total.gr.add(gx);
    add(sx, d); add(day(ms), d); add(total, d);
  }

  const firstMs = Math.min(...Object.values(sessions).map((x) => x.first).filter(Boolean), Date.now());
  const wd = windowDays || Math.max(1, (Date.now() - firstMs) / 864e5);
  // Typed input belongs to you (main thread); subagent rows score on their own logged input.
  if (sources.you) Object.assign(sources.you, { prompts: total.prompts, chars: total.chars, typed: total.typed });
  const fin = ({ src, gr, ...o }) => ({ ...o, ...(src ? { source: mixSource(src) } : {}), ...gradeFields(gr), ratios: ratios(o), board: { typed: boardRow(o, o.input, wd), logged: boardRow(o, o.input, wd) } });
  const med = (xs) => { if (!xs.length) return 0; const s = [...xs].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
  const grand = rep.input + rep.output + rep.cacheRead + rep.cacheWrite;  // pace rates use OTel rows only (active time is OTel-only)
  const activeMin = pace.activeSec / 60;

  const res = {
    windowDays: wd,
    coverage: coverage(rows, sinceMs, windowDays),
    total: fin(total),
    models: Object.fromEntries(Object.entries(models).map(([k, v]) => [k, fin(v)])),
    sources: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, fin(v)])),
    days: Object.fromEntries(Object.entries(days).sort().map(([k, v]) => [k, fin(v)])),
    toolsMeta: gradeFields(toolGr),
    tools: Object.entries(tools).map(([name, t]) => ({ name, ...t, avgMs: t.timed ? t.ms / t.timed : 0, failStreak: failStreak(toolRes[name], toolRej) })).sort((p, q) => q.calls - p.calls),
    ship: { ...ship, editProposed: ship.editAccept + ship.editReject, editByLanguage: editLangRows(editLang), ...gradeFields(shipGr) },
    pace: {
      ...gradeFields(paceGr),
      activeSec: pace.activeSec, userSec: pace.userSec, interactions: pace.interactions,
      ttftMedMs: med(pace.ttft), durMedMs: med(pace.dur), compactions: pace.compactions, subagents: pace.subagents,
      costPerHour: activeMin > 0 ? rep.cost / (activeMin / 60) : 0,
      tokensPerMin: activeMin > 0 ? grand / activeMin : 0,
      outputPerMin: activeMin > 0 ? rep.output / activeMin : 0,
    },
    feed: feed.sort((p, q) => q.ms - p.ms).slice(0, 80),
    feedMeta: gradeFields(new Set(feed.slice(0, 80).map((e) => e.g))),  // feed is sorted newest-first just above
    sessionCount: Object.keys(sessions).length,
    sessions: Object.values(sessions).sort((x, y) => y.last - x.last).slice(0, 150).map((s) => fin({ ...s, models: [...s.models] })),
  };
  // Requests behind total.requests by origin: reported = live OTel rows, logged = rows rebuilt from transcripts (backfill). Not enumerable, so the /api/summary body is unchanged.
  Object.defineProperty(res, 'provenance', { value: { reported: rep.requests, logged: total.requests - rep.requests } });
  return res;
}
export { cascade };
