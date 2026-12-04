// Tokenpull Integrity inside Tokenpull. integrity.mjs (vendored, see VENDORED.json) does the checks; this file only wires it to Tokenpull's
// transcript roots and data folder and cuts its report down to what may be shown: counts, scores, codes, and a file ordinal + line.
// Never text, paths, session ids or request ids. Checks are handled generically: whatever is in report.checks is shown.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTranscripts, readTranscripts, otelFiles, readOtel, evaluate, toolHash as vendoredHash, WINDOWS, TOOL, VERSION } from './integrity.mjs';
import { rootsOf } from '../transcripts.mjs';

export { WINDOWS, TOOL, VERSION };
// The vendored tool's own hash: integrity.mjs + humanlike.mjs + model/human-v1.json.
export const toolHash = () => vendoredHash(path.dirname(fileURLToPath(import.meta.url)));
export const WINDOW_NAMES = Object.keys(WINDOWS);
// The dashboard's day windows (0 = all) onto the tool's windows. 24h has no integrity window of its own; it shows 7d.
export const windowForDays = (days) => (days === 0 ? 'all' : days <= 7 ? '7d' : days <= 30 ? '30d' : days <= 90 ? '90d' : null);

const isCount = (n) => typeof n === 'number' && Number.isFinite(n);
const codesOf = (c) => Object.fromEntries(Object.entries(c && typeof c === 'object' ? c : {}).filter(([k, v]) => typeof k === 'string' && isCount(v)));
const sampleOf = (s) => (Array.isArray(s) ? s : []).filter((x) => x && typeof x.code === 'string' && Number.isInteger(x.file) && Number.isInteger(x.line))
  .slice(0, 20).map((x) => ({ code: x.code, file: x.file, line: x.line }));

// What the dashboard may show for one window: per check flags, score, codes and sample locations (file ordinal + line only).
export function viewOf(rep) {
  const checks = {};
  for (const [name, c] of Object.entries(rep.checks || {})) {
    checks[name] = { flags: isCount(c?.flags) ? c.flags : 0, ...(isCount(c?.score) ? { score: c.score } : {}), ...(typeof c?.status === 'string' && /^[a-z_]{1,24}$/.test(c.status) ? { status: c.status } : {}), ...(typeof c?.calibration?.note === 'string' && c.calibration.note.length <= 200 ? { note: c.calibration.note } : {}), codes: codesOf(c?.codes), sample: sampleOf(c?.sample) };
  }
  const p = rep.population || {};
  return { tool: rep.tool, version: rep.version, hash: rep.hash, window: rep.window, from: rep.from ?? null, to: rep.to ?? null,
    population: Object.fromEntries(Object.entries(p).filter(([, n]) => isCount(n))), checks };   // counts only
}
// What a snapshot export carries: the view without samples (no file ordinals or line numbers).
export function summaryOf(view) {
  const checks = {};
  for (const [name, c] of Object.entries(view.checks || {})) checks[name] = { flags: c.flags, ...(isCount(c.score) ? { score: c.score } : {}), ...(c.status ? { status: c.status } : {}), ...(c.note ? { note: c.note } : {}), codes: { ...c.codes } };
  return { tool: view.tool, version: view.version, hash: view.hash, window: view.window, from: view.from, to: view.to, population: view.population, checks };
}

// Reads the transcripts and stored OTel rows once and evaluates every window. About 20 s on a large corpus: run it off the receiver's event loop (worker.mjs).
export async function runAll(cfg, { now = Date.now(), maxFlags = 200 } = {}) {
  const t0 = Date.now();
  const roots = rootsOf(cfg), files = listTranscripts(roots);
  const tx = await readTranscripts(files, { now });
  const op = otelFiles(cfg.dataDir);
  const otel = op.length ? await readOtel(op) : null;
  // Check 3 (human likelihood), as integrity.mjs main() does it: only when the calibrated model file is there.
  let human = null;
  const { MODEL_PATH, MIN_PROMPTS, scoreSessions } = await import('./humanlike.mjs');
  if (fs.existsSync(MODEL_PATH)) {
    const model = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8')), ord = new Map(files.map(([p], i) => [p, i]));
    const sessions = (await scoreSessions(roots, model)).map((x) => ({ ...x, ordinal: ord.get(x.path) ?? null, path: undefined }));
    human = { model, minPrompts: MIN_PROMPTS, sessions };
  }
  const hash = toolHash(), windows = {};
  for (const w of WINDOW_NAMES) windows[w] = viewOf({ ...evaluate({ tx, otel, windowName: w, now, maxFlags, human }), hash });
  return { tool: TOOL, version: VERSION, hash, ranAt: new Date(now).toISOString(), seconds: +((Date.now() - t0) / 1e3).toFixed(1), windows };
}

// One-screen text summary of one window's view.
export function formatView(v, { ranAt, seconds } = {}) {
  const L = [`${v.tool} ${v.version} (${v.hash}) · window ${v.window} · ${v.population.requests ?? 0} requests${v.population.sessions != null ? `, ${v.population.sessions} sessions` : ''}${ranAt ? ` · run ${ranAt}${seconds != null ? ` (${seconds}s)` : ''}` : ''}`, ''];
  for (const [name, c] of Object.entries(v.checks)) {
    const top = Object.entries(c.codes).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ${n}`).join(', ');
    if (c.status === 'not_run') { L.push(`${name.padEnd(20)} not run`); continue; }
    L.push(`${name.padEnd(20)} flags ${String(c.flags).padStart(4)}   score ${c.score != null ? c.score.toFixed(4) : '-'}${top ? `   ${top}` : ''}`);
  }
  L.push('', 'A flag means "worth a look", not "cheating". Flags carry a file ordinal and line only.');
  return L.join('\n');
}
