// Is the stored data for a window complete? Three checks, all from data:
//   duplicates   request ids stored more than once (a re-run backfill, a rotated month re-imported, a race at the receiver)
//   missing      requests the transcripts show that no stored row has (receiver downtime, sessions from before telemetry that no backfill covered)
//   gapDays      UTC days that have transcript activity but no stored row at all
// plus whether stored data reaches back to the window start. Used by /api/pillars, the direct submit and `reconcile`.
// `rows` is any provider with span(), duplicateRequests(sinceMs), hasRequest(id) and hasRowsIn(fromMs, toMs): the SQLite row set (src/db.mjs) or the in-memory one in src/reconcile.mjs.
// `tx` is a transcript snapshot (src/transcripts.mjs).
import { DAY, utcDay } from './transcripts.mjs';
import { otelSpan, msOf } from './score.mjs';

export const GRACE_MS = 10 * 60e3;   // a request newer than this may be in a transcript before its OTel batch arrives; not counted as missing

// A plain array of rows (tests, small tools) answers the same four questions by scanning once.
export function provider(rows) {
  if (typeof rows.hasRequest === 'function') return rows;
  const rid = new Map(), days = new Set(), counts = new Map();
  for (const r of rows) {
    const ms = msOf(r); if (ms) days.add(utcDay(ms));
    const id = r.name === 'claude_code.api_request' && r.attrs?.request_id; if (!id) continue;
    rid.set(id, Math.max(rid.get(id) ?? 0, ms)); counts.set(id, (counts.get(id) || 0) + 1);
  }
  return { span: () => { const s = otelSpan(rows); return { any: s.any, otel: s.otel }; }, hasRequest: (id) => rid.has(id), hasRowsIn: (from) => days.has(utcDay(from)),
    duplicateRequests: (since) => { const d = [...counts].filter(([id, n]) => n > 1 && rid.get(id) >= since).map(([id]) => id); return { count: d.length, sample: d.slice(0, 5) }; } };
}

// retentionMs: when retention is on, rows older than this were deliberately pruned: the window never starts before it, and transcripts older than it are not expected to be stored.
export function coverageFor(rowSet, tx, { sinceMs = 0, now = Date.now(), retentionMs = null } = {}) {
  const rows = provider(rowSet);
  const sp = rows.span(), firstAnyMs = isFinite(sp.any) ? sp.any : null, firstLiveMs = isFinite(sp.otel) ? sp.otel : null;
  const reasons = [];
  const txOk = !!tx?.ready && !tx.stale;
  if (!tx) reasons.push('transcripts were not checked');
  else if (tx.ready && tx.stale) reasons.push(`the last transcript rescan failed (${tx.error}); the transcript check may be out of date`);
  else if (tx.status === 'error') reasons.push(`transcript scan failed: ${tx.error}`);
  else if (!txOk) reasons.push('transcript scan still running: gaps and missing requests cannot be checked yet');
  const earliest = tx?.earliest ?? null;
  const clamped = retentionMs != null && (!sinceMs || sinceMs < retentionMs);
  if (clamped) { sinceMs = retentionMs; reasons.push(`retention is on: this window starts at the retention cutoff ${new Date(retentionMs).toISOString().slice(0, 10)}, older data was deliberately dropped`); }
  const windowStartMs = sinceMs || earliest || firstAnyMs;
  // Stored data must reach back to the window start (or to the first transcript on disk when that is later: nothing earlier can exist to verify against).
  const need = windowStartMs == null ? null : Math.max(windowStartMs, sinceMs ? (earliest ?? 0) : 0);
  const reached = firstAnyMs != null && need != null && firstAnyMs <= need + DAY;
  if (firstAnyMs == null) reasons.push('no stored data');
  else if (!reached) reasons.push(`stored data starts ${new Date(firstAnyMs).toISOString().slice(0, 10)}, after the window start ${new Date(need).toISOString().slice(0, 10)}`);
  const dup = rows.duplicateRequests(sinceMs);   // after the clamp
  if (dup.count) reasons.push(`${dup.count} request id${dup.count === 1 ? ' is' : 's are'} stored more than once (run reconcile)`);
  const gapDays = [];
  let missingRequests = null;
  if (txOk) {
    const from = windowStartMs == null ? 0 : Date.parse(utcDay(windowStartMs));
    for (const d of [...tx.days].sort()) {
      const t0 = Date.parse(d); if (t0 < from || t0 + DAY > now) continue;   // today is judged by missing requests below: its first minutes may not have reached OTel yet
      if (!rows.hasRowsIn(t0, t0 + DAY)) gapDays.push(d);
    }
    if (gapDays.length) reasons.push(`${gapDays.length} day${gapDays.length === 1 ? '' : 's'} with transcript activity but no stored rows: ${gapDays.slice(0, 5).join(', ')}${gapDays.length > 5 ? ', ...' : ''} (run reconcile)`);
    missingRequests = 0;
    for (const [id, ms] of tx.reqs) if (ms >= (windowStartMs ?? 0) && ms < now - GRACE_MS && !rows.hasRequest(id)) missingRequests++;
    if (missingRequests) reasons.push(`${missingRequests} request${missingRequests === 1 ? '' : 's'} in the transcripts ${missingRequests === 1 ? 'is' : 'are'} not stored (run reconcile)`);
  }
  return {
    complete: txOk && reached && dup.count === 0 && gapDays.length === 0 && missingRequests === 0,
    windowStartMs, firstLiveMs, firstAnyMs, duplicates: dup.count, gapDays, reasons,
    missingRequests, verifiableFromMs: earliest,   // rows older than verifiableFromMs cannot be re-checked against a transcript (they came from a backfill whose transcripts are gone)
  };
}
