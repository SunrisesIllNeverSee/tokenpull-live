// Edit survival: of the lines an accepted edit added, how many are still in the file after the later edits of the same session.
// Input is the lineage records (src/lineage.mjs: salted hashes only), the OTel rows (tool_decision by tool_use_id) and, separately, the D-10 verification result (src/mttg.mjs).
// Verification is reported NEXT TO survival and never folded into it: survival is not defined by tests passing. Not a SigRank metric.
const MAX_SESSIONS = 25;

// tool_use_id -> 'accept' | 'reject', from claude_code.tool_decision rows (the last one wins, as in src/artifact.mjs).
export function decisionsOf(rows) {
  const dec = new Map();
  for (const r of (rows && rows.named ? rows.named(['claude_code.tool_decision']) : rows || [])) {
    if (r.name !== 'claude_code.tool_decision') continue;
    const a = r.attrs || {};
    if (a.tool_use_id) dec.set(a.tool_use_id, a.decision === 'reject' ? 'reject' : 'accept');
  }
  return dec;
}

// One session's records for one file, oldest first. Each removed line takes away the OLDEST still-present addition of the same line in this file (first in, first out), but only one whose context agrees:
// an entry is a line hash, optionally with a hash of the line together with its nearest earlier non-trivial line in the text it came from. Where both sides have a context they must be equal;
// where either lacks one (the first line of a changed fragment has no earlier line) the line hash alone decides.
// 'rewritten' if the removing edit also added lines, 'removed' if it only took lines out. A removed line this session never added (it was there before) is ignored.
// Whole history is walked; an addition belongs to the window by the time of the edit that added it.
const parts = (e) => { const i = e.indexOf(':'); return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)]; };
export function walkFile(recs, sinceMs = 0) {
  const live = new Map(), out = { kept: 0, rewritten: 0, removed: 0, lines: 0, additions: 0 };
  for (const r of recs) {
    for (const e of r.removed) {
      const [h, ctx] = parts(e), q = live.get(h);
      const at = q ? q.findIndex((x) => !ctx || !x.ctx || x.ctx === ctx) : -1;
      if (at < 0) continue;
      const [hit] = q.splice(at, 1);
      if (hit.inWin) { if (r.added.length) out.rewritten++; else out.removed++; out.kept--; }
    }
    const inWin = r.ts >= sinceMs;
    if (inWin && r.added.length) { out.additions++; out.lines += r.added.length; out.kept += r.added.length; }
    for (const e of r.added) { const [h, ctx] = parts(e); if (!live.has(h)) live.set(h, []); live.get(h).push({ inWin, ctx }); }
  }
  return out;
}

const share = (k, n) => (n ? k / n : null);
const verifyOf = (v) => (v ? { status: v.status, runs: v.runs, green: v.green, red: v.red, firstPassGreen: v.firstPassGreen, mttgMedianMs: v.mttgMs?.median ?? null } : null);

// records: parsed lineage lines. rows: OTel rows. verify: the result of mttg() for the same window (or null). sessionKey: raw session.id -> the hash lineage uses, to put each session's verify
// outcome beside its survival. Output carries lineage's hashed session ids only.
export function survival(records, rows, { sinceMs = 0, verify = null, sessionKey = null } = {}) {
  const none = { status: 'no-data', survival: null, kept: 0, rewritten: 0, removed: 0, additions: 0, lines: 0, files: 0, sessionCount: 0, rejectedExcluded: 0, skipped: { total: 0, tooLarge: 0, unknownPrior: 0 }, verify: verifyOf(verify), sessions: [] };
  if (!records || !records.length) return none;
  const dec = decisionsOf(rows);
  const by = new Map(), seen = new Set();
  let rejected = 0, n = 0;
  const skipped = { total: 0, tooLarge: 0, unknownPrior: 0 };
  for (const r of records) {
    if (seen.has(r.tool_use_id)) continue;  // the first record per tool call wins
    seen.add(r.tool_use_id);
    if (dec.get(r.tool_use_id) === 'reject') { rejected++; continue; }  // a rejected edit did not happen; no decision row means the hook saw it run, which is enough
    if (r.skipped) { if (r.ts >= sinceMs) { skipped.total++; if (r.skipped === 'too_large') skipped.tooLarge++; else skipped.unknownPrior++; } continue; }  // could not be measured: counted, never in the numbers
    const k = r.session + '|' + r.file;
    if (!by.has(k)) by.set(k, { session: r.session, recs: [] });
    by.get(k).recs.push({ ...r, n: n++ });
  }
  const vs = new Map();
  if (verify && sessionKey) for (const s of verify.sessions || []) vs.set(sessionKey(s.sid), s);
  const sess = new Map();
  let files = 0;
  for (const { session, recs } of by.values()) {
    recs.sort((x, y) => x.ts - y.ts || x.n - y.n);
    const w = walkFile(recs, sinceMs);
    if (!w.lines && !w.additions) continue;
    files++;
    const s = sess.get(session) || { sid: session, additions: 0, lines: 0, kept: 0, rewritten: 0, removed: 0, last: 0 };
    for (const f of ['additions', 'lines', 'kept', 'rewritten', 'removed']) s[f] += w[f];
    s.last = Math.max(s.last, recs.at(-1).ts);
    sess.set(session, s);
  }
  if (!sess.size) return { ...none, status: 'no-results', rejectedExcluded: rejected, skipped };
  const all = [...sess.values()].sort((x, y) => y.last - x.last);
  const tot = all.reduce((t, s) => { for (const f of ['additions', 'lines', 'kept', 'rewritten', 'removed']) t[f] += s[f]; return t; }, { additions: 0, lines: 0, kept: 0, rewritten: 0, removed: 0 });
  const sessions = all.slice(0, MAX_SESSIONS).map(({ last, ...s }) => ({ ...s, survival: share(s.kept, s.lines), verify: verifyOf(vs.get(s.sid)) }));
  return { status: 'ready', survival: share(tot.kept, tot.lines), ...tot, files, sessionCount: all.length, rejectedExcluded: rejected, skipped, verify: verifyOf(verify), sessions };
}
