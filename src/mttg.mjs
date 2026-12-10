// Time to green, from verify runs (test, build, typecheck) joined to Bash tool results by tool_use_id.
// The hook (src/hooks/verify-flag.mjs) records only { tool_use_id, v, kind }; the result row carries success. Green = a verify run that succeeded, red = one that failed.
// Not SigRank metrics. Edit survival is computed separately (src/survival.mjs, from the opt-in edit-lineage hook); this file never reads lineage data, and survival never reads verification into its number.
import fs from 'node:fs';
import { parseVerifyLine } from './verify.mjs';

// tool_use_id -> kind. Lines that are not exactly { tool_use_id, v: 1, kind } are ignored.
export function readVerify(file) {
  const m = new Map();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return m; }
  for (const line of text.split('\n')) { if (!line) continue; const p = parseVerifyLine(line); if (p) m.set(p.id, p.kind); }
  return m;
}
export const verifyStamp = (file) => { try { const s = fs.statSync(file); return `${s.size}.${Math.floor(s.mtimeMs)}`; } catch { return '0'; } };

// Never throws: a row whose time cannot be read is skipped by the caller (0).
const timeOf = (r) => {
  const t = r.time ?? r.end;
  try { const n = Number(BigInt(t) / 1000000n); if (Number.isFinite(n) && n > 0) return n; } catch {}
  const d = Date.parse(r.attrs?.['event.timestamp'] || '');
  return Number.isFinite(d) ? d : 0;
};
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const mean = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : null);

// One session's full history, oldest first: [[ms, ok]]. The whole history is walked so a red before the window still pairs with a green inside it;
// a run, a recovery or a first-pass green belongs to the window by the time it ENDED (the run's own time, the green's time for a recovery).
export function walk(runs, sinceMs = 0) {
  let n = 0, green = 0, red = 0, firstPass = 0, firstRed = null, lastMs = 0;
  const recoveries = [];
  for (const [ms, ok] of runs) {
    const inWin = ms >= sinceMs;
    if (inWin) { n++; lastMs = ms; }
    if (!ok) { if (inWin) red++; if (firstRed === null) firstRed = ms; continue; }
    if (inWin) green++;
    if (firstRed === null) { if (inWin) firstPass++; } else { if (inWin) recoveries.push(Math.max(0, ms - firstRed)); firstRed = null; }
  }
  return { runs: n, green, red, firstPass, recoveries, unresolved: firstRed !== null && lastMs > 0 };
}

// Keeps verify lines whose call still has a result row (retention pruned the rest) plus the newest `keepTail` lines, whose result may not have arrived yet. Atomic rewrite.
export function pruneVerify(file, liveIds, keepTail = 200) {
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return 0; }
  const keep = lines.filter((l, i) => i >= lines.length - keepTail || (parseVerifyLine(l) && liveIds.has(parseVerifyLine(l).id)));
  if (keep.length === lines.length) return 0;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, keep.length ? keep.join('\n') + '\n' : '', { mode: 0o600 }); fs.renameSync(tmp, file);
  return lines.length - keep.length;
}

const MAX_SESSIONS = 25;
export function mttg(rows, verify, { sinceMs = 0 } = {}) {
  const none = { status: 'no-data', runs: 0, green: 0, red: 0, resolved: 0, unresolved: 0, mttgMs: { mean: null, median: null }, firstPassGreen: null, sessions: [] };
  if (!verify || !verify.size) return none;
  const by = new Map(), seen = new Set();
  let n = 0;
  for (const r of rows) {
    if (r.name !== 'claude_code.tool_result') continue;
    const a = r.attrs || {}, id = a.tool_use_id;
    if (a.tool_name !== 'Bash' || !id || !verify.has(id) || seen.has(id)) continue;
    const ms = timeOf(r);
    if (!ms) continue;
    seen.add(id);
    const sid = a['session.id'] || 'unknown';
    if (!by.has(sid)) by.set(sid, []);
    by.get(sid).push([ms, a.success === true || a.success === 'true', n++]);
  }
  if (!by.size) return { ...none, status: 'no-results' };
  const sessions = [], all = [];
  let runs = 0, green = 0, red = 0, firstPass = 0, unresolved = 0;
  for (const [sid, list] of by) {
    list.sort((p, q) => p[0] - q[0] || p[2] - q[2]);
    const w = walk(list.map(([ms, ok]) => [ms, ok]), sinceMs);
    if (!w.runs) continue;
    runs += w.runs; green += w.green; red += w.red; firstPass += w.firstPass; unresolved += w.unresolved ? 1 : 0; all.push(...w.recoveries);
    sessions.push({ sid, last: list.at(-1)[0], runs: w.runs, green: w.green, red: w.red, resolved: w.recoveries.length, unresolved: w.unresolved,
      mttgMs: { mean: mean(w.recoveries), median: median(w.recoveries) }, firstPassGreen: w.runs ? w.firstPass / w.runs : null });
  }
  if (!sessions.length) return { ...none, status: 'no-results' };
  sessions.sort((p, q) => q.last - p.last);
  return { status: 'ready', runs, green, red, resolved: all.length, unresolved, mttgMs: { mean: mean(all), median: median(all) },
    firstPassGreen: runs ? firstPass / runs : null, sessions: sessions.slice(0, MAX_SESSIONS), sessionCount: sessions.length };
}
