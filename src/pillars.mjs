// Board-comparable pillars for sigrank-mcp's `otel` source (GET /api/pillars) and for the direct submit (src/extras.mjs).
// One builder, so the preview, the endpoint and the signed submission read the same numbers.
// The population follows the transcripts path (sigrank-mcp adapters/tokenpull.mjs), so the two sources agree:
//   - sessions whose transcript is background tooling (claude-mem and the like) are left out
//   - OTel sessions with no transcript on disk (one-shot automated runs with no saved session) are left out, once their time is inside the span the transcripts cover
//   - compaction requests are left out of total and models (shown separately as `compaction`); harness calls were already out
//   - turns are the typed prompts in the transcripts (same rule as the adapter's typedPrompt), plus backfilled typed prompts from before the earliest transcript on disk
// Fields:
//   source       always 'otel-cc' (sigrank-mcp validates it); `provenance` says how much of it was reported live and how much was rebuilt from transcripts
//   turns        real turns, null when none can be counted (or the transcript check has not finished)
//   sessions     distinct sessions with at least one turn
//   coverage     is the stored data complete for the window (src/coverage.mjs)
import { summarize } from './score.mjs';
import { coverageFor, GRACE_MS } from './coverage.mjs';

export const PILLAR_WINDOWS = { '7d': 7, '30d': 30, '90d': 90, all: 0 };
const pick = (t) => ({ input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, requests: t.requests });

// Turns and sessions for a window from a ready transcript snapshot; rows supply the typed prompts backfilled from before the transcripts on disk.
export function turnsFor(rows, tx, sinceMs, now) {
  if (!tx?.ready) return { turns: null, sessions: null };
  const per = new Set(); let turns = 0;
  for (const [ms, sid] of tx.prompts.values()) {
    if (ms < sinceMs || ms >= now) continue;
    turns++; if (sid) per.add(sid);
  }
  let first = tx.earliest;   // before the first request or prompt in the transcripts they are gone; the backfill rows written while they existed are all there is
  for (const [ms] of tx.prompts.values()) if (first == null || ms < first) first = ms;
  if (first != null && sinceMs < first) {
    for (const r of (rows.named ? rows.named(['claude_code.user_prompt']) : rows)) {
      const a = r.attrs || {}; if (r.name !== 'claude_code.user_prompt' || !a.backfill || tx.tooling.has(a['session.id'])) continue;
      const ms = Number(BigInt(r.time || 0) / 1000000n) || Date.parse(a['event.timestamp'] || '') || 0;
      if (ms < sinceMs || ms >= first) continue;
      turns++; if (a['session.id']) per.add(a['session.id']);
    }
  }
  return { turns: turns || null, sessions: per.size || null };
}

// retentionDays: when retention is on, the window never reaches back past the cutoff (older rows were dropped on purpose, and transcripts older than it are not expected to be stored).
export function pillarsView(rows, window, { tx = null, now = Date.now(), retentionDays = null } = {}) {
  const wd = PILLAR_WINDOWS[window];
  if (wd === undefined) return null;
  const since = wd ? now - wd * 864e5 : null, snap = tx?.snapshot() ?? null, ready = !!snap?.ready;
  const cut = retentionDays > 0 ? now - retentionDays * 864e5 : null;
  const from = cut != null ? Math.max(since || 0, cut) : since || 0;
  // A row with no session id cannot be matched to a transcript: it stays in the totals (the transcripts path counts messages with no session id too).
  const skip = ready ? (sid, ms) => !!sid && (snap.tooling.has(sid) || (!snap.sessions.has(sid) && snap.earliest != null && ms >= snap.earliest && ms < now - GRACE_MS)) : null;
  const S = summarize(rows, { sinceMs: since || 0, windowDays: wd, skip, noCompaction: true });
  const t = turnsFor(rows, snap, from, now);
  return {
    source: 'otel-cc', window, sinceMs: since, grade: S.total.grade, grades: S.total.grades, total: pick(S.total),
    models: Object.fromEntries(Object.entries(S.models).map(([k, v]) => [k, pick(v)])),
    turns: t.turns, sessions: t.sessions, turnsSource: t.turns ? 'real' : 'none',
    provenance: { reported: S.provenance.reported, logged: S.provenance.logged },
    coverage: coverageFor(rows, snap, { sinceMs: since || 0, now, retentionMs: cut }),
    compaction: S.sources.compaction ? pick(S.sources.compaction) : null,   // not in total or models; shown so a consumer can see how much compaction calls are
  };
}
