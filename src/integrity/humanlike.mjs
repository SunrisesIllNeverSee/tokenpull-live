#!/usr/bin/env node
// Tokenpull Integrity, phase 2: check 3, human-operator likelihood.
// A probability per session that its typed turns were operated by a person, from behaviour only: response latency against prompt length,
// rhythm and breaks, interruptions, prompts queued while the agent works, the operator's own permission decisions, rewinds, repeated or
// templated prompts, and writing texture (fragments, lowercase starts, missing end punctuation, back-references).
// Self-declared fields (entrypoint, promptSource, turnOrigin) are never features: they are trivially faked. They are used only as
// calibration labels: entrypoint "cli" = human set, "sdk-cli"/"sdk-ts" = scripted set.
// Prompt text is read in memory to compute counts; it is never written anywhere.
//
//   node humanlike.mjs calibrate [--roots a:b] [--model FILE]   fit on local sessions, 5-fold CV, write the model (weights + metrics only)
//   node humanlike.mjs score     [--roots a:b] [--model FILE]   score local sessions, print the distribution
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { jsonlLines } from './integrity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MODEL_PATH = path.join(HERE, 'model', 'human-v1.json');
export const MIN_PROMPTS = 3;
const TOOLING = /(^|[/-])(claude-mem|mem0|claude-self-reflect|basic-memory|memento|cipher-mem|memory-keeper)\b|observer-(sessions|archive)/i;
const SUBAGENT = /(^|[/\\])subagents[/\\]/;

// Same rule as Tokenpull's typedText() (sigrank-otel src/transcripts.mjs), plus a flag for interrupt markers.
const NON_PROMPT = ['<command-', '<local-command', '<task-notification', '<system-reminder', 'Caveat:', '[Request interrupted by user'];
function userText(rec) {
  const c = rec.message?.content; let t;
  if (typeof c === 'string') t = c;
  else if (Array.isArray(c)) { if (c.some((b) => b?.type === 'tool_result')) return null; t = c.filter((b) => b?.type === 'text').map((b) => b.text || '').join(' '); }
  else return null;
  return t;
}
export function typedText(rec) {
  if (!rec || rec.type !== 'user' || rec.isSidechain || rec.isMeta || rec.isCompactSummary) return null;
  const t = userText(rec); if (t == null || !t.trim()) return null;
  const s = t.trimStart(); return NON_PROMPT.some((p) => s.startsWith(p)) ? null : t;
}

export const FEATURES = [
  'latency_median_log10s', 'latency_iqr_log10', 'latency_under_3s', 'latency_length_spearman', 'gaps_over_5min',
  'interrupts_per_prompt', 'queued_per_prompt', 'away_per_prompt', 'own_permission_decisions_per_prompt', 'rewinds_per_prompt',
  'duplicate_prompt_share', 'template_prompt_share', 'fragment_share', 'lowercase_start_share', 'no_end_punct_share',
  'backref_share', 'median_length_log10', 'typing_over_20cps_share',
];
const BACKREF = /\b(that|this|it|those|these|above|again|same|earlier|before|you said|as i said|like i said)\b/i;

const quant = (s, q) => { if (!s.length) return 0; const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };
function ranks(a) { const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), r = new Array(a.length); for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2; i = j + 1; } return r; }
function spearman(x, y) {
  if (x.length < 3) return 0; const rx = ranks(x), ry = ranks(y), n = x.length, mx = (n - 1) / 2;
  let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < n; i++) { sxy += (rx[i] - mx) * (ry[i] - mx); sxx += (rx[i] - mx) ** 2; syy += (ry[i] - mx) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}
const h = (s) => crypto.createHash('sha1').update(s).digest('base64').slice(0, 12);

// One transcript file -> one session summary (prompt-level numbers only).
export async function readSession(file) {
  const prompts = []; let lastAgentMs = 0, interrupts = 0, queued = 0, away = 0, ownPerm = 0, entry = null, firstLine = 0, l = 0;
  const childTyped = new Map();
  for await (const line of jsonlLines(file)) {
    l++; if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const ms = Date.parse(r.timestamp || '') || 0;
    if (r.entrypoint && !entry) entry = r.entrypoint;
    if (r.type === 'assistant') { if (ms) lastAgentMs = ms; continue; }
    if (r.type === 'attachment') { if (r.attachment?.type === 'queued_command') queued++; continue; }
    if (r.type === 'system') { if (r.subtype === 'away_summary') away++; continue; }
    if (r.type !== 'user') continue;
    const src = r.permissionDecision?.source; if (typeof src === 'string' && src.startsWith('user')) ownPerm++;
    if (r.isSidechain) continue;
    const raw = userText(r); if (raw && raw.trimStart().startsWith('[Request interrupted by user')) { interrupts++; continue; }
    const t = typedText(r); if (!t) continue;
    if (!firstLine) firstLine = l;
    if (r.parentUuid) childTyped.set(r.parentUuid, (childTyped.get(r.parentUuid) || 0) + 1);
    const s = t.trim(), words = s.split(/\s+/).filter(Boolean).length;
    prompts.push({ ms, len: s.length, latency: lastAgentMs && ms > lastAgentMs ? (ms - lastAgentMs) / 1e3 : null,
      frag: words < 6, lower: /^[a-z]/.test(s), noEnd: !/[.?!)"'`]$/.test(s), back: BACKREF.test(s), full: h(s), pre: s.length >= 40 ? h(s.slice(0, 40)) : null });
  }
  let rewinds = 0; for (const n of childTyped.values()) if (n > 1) rewinds += n - 1;
  return { entry, firstLine, prompts, interrupts, queued, away, ownPerm, rewinds, lastMs: prompts.length ? prompts[prompts.length - 1].ms : 0, lastAgentMs };
}

export function featuresOf(s) {
  const P = s.prompts, n = P.length; if (n < MIN_PROMPTS) return null;
  const lat = P.filter((p) => p.latency != null && p.latency > 0);
  const ll = lat.map((p) => Math.log10(p.latency)).sort((a, b) => a - b);
  const gaps = []; for (let i = 1; i < n; i++) if (P[i].ms && P[i - 1].ms) gaps.push(P[i].ms - P[i - 1].ms);
  const cnt = (k) => { const m = new Map(); for (const p of P) if (p[k]) m.set(p[k], (m.get(p[k]) || 0) + 1); return P.filter((p) => p[k] && m.get(p[k]) > 1).length / n; };
  const share = (f) => P.filter(f).length / n;
  const lens = P.map((p) => p.len).sort((a, b) => a - b);
  return [
    ll.length ? quant(ll, 0.5) : 0, ll.length ? quant(ll, 0.75) - quant(ll, 0.25) : 0, lat.length ? lat.filter((p) => p.latency < 3).length / lat.length : 0,
    spearman(lat.map((p) => p.latency), lat.map((p) => p.len)), gaps.length ? gaps.filter((g) => g > 300e3).length / gaps.length : 0,
    s.interrupts / n, s.queued / n, s.away / n, s.ownPerm / n, s.rewinds / n,
    cnt('full'), cnt('pre'), share((p) => p.frag), share((p) => p.lower), share((p) => p.noEnd),
    share((p) => p.back), Math.log10(quant(lens, 0.5) + 1), lat.length ? lat.filter((p) => p.len / p.latency > 20).length / lat.length : 0,
  ];
}

// ---------- logistic regression (standardized, L2), AUC ----------
const sig = (z) => 1 / (1 + Math.exp(-z));
export function fit(X, y, { l2 = 0.05, iters = 3000, lr = 0.2 } = {}) {
  const d = X[0].length, mu = new Array(d).fill(0), sd = new Array(d).fill(0);
  for (const x of X) for (let j = 0; j < d; j++) mu[j] += x[j] / X.length;
  for (const x of X) for (let j = 0; j < d; j++) sd[j] += (x[j] - mu[j]) ** 2 / X.length;
  for (let j = 0; j < d; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const Z = X.map((x) => x.map((v, j) => (v - mu[j]) / sd[j]));
  // Class-balanced weights so the larger set does not dominate.
  const pos = y.filter(Boolean).length, wPos = y.length / (2 * pos), wNeg = y.length / (2 * (y.length - pos));
  const w = new Array(d).fill(0); let b = 0;
  for (let it = 0; it < iters; it++) {
    const gw = new Array(d).fill(0); let gb = 0, W = 0;
    for (let i = 0; i < Z.length; i++) { const wi = y[i] ? wPos : wNeg, e = (sig(b + Z[i].reduce((s, v, j) => s + v * w[j], 0)) - y[i]) * wi; W += wi; gb += e; for (let j = 0; j < d; j++) gw[j] += e * Z[i][j]; }
    b -= lr * gb / W; for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / W + l2 * w[j]);
  }
  return { mu, sd, w, b };
}
export const predict = (m, x) => sig(m.b + x.reduce((s, v, j) => s + ((v - m.mu[j]) / m.sd[j]) * m.w[j], 0));
export function auc(scores, y) {
  const r = ranks(scores); let sp = 0, np = 0; for (let i = 0; i < y.length; i++) if (y[i]) { sp += r[i] + 1; np++; }
  const nn = y.length - np; return np && nn ? (sp - np * (np + 1) / 2) / (np * nn) : null;
}

// ---------- corpus ----------
export function listSessionFiles(roots) {
  const out = [];
  const walk = (d, root) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) walk(p, root); else if (e.name.endsWith('.jsonl')) { const rel = p.slice(root.length + 1); if (!SUBAGENT.test(rel)) out.push([p, rel, TOOLING.test(rel)]); } } };
  for (const r of roots) walk(r, r);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
export const labelOf = (entry) => (entry === 'cli' ? 1 : entry === 'sdk-cli' || entry === 'sdk-ts' ? 0 : null);

// Headless runs here are one prompt each. A script driving many runs in a row is the scripted case that matters, so consecutive
// headless runs of one project are chained into pseudo-sessions of CHAIN runs: real prompts, real gaps between runs.
export const CHAIN = 10;
export function chainRuns(runs) {
  const byProj = new Map();
  for (const r of runs) if (r.s.prompts.length) (byProj.get(r.proj) || byProj.set(r.proj, []).get(r.proj)).push(r.s);
  const out = [];
  for (const list of byProj.values()) {
    list.sort((a, b) => a.prompts[0].ms - b.prompts[0].ms);
    for (let i = 0; i + CHAIN <= list.length; i += CHAIN) {
      const part = list.slice(i, i + CHAIN), P = []; let prevEnd = 0;
      const sum = (k) => part.reduce((a, s) => a + s[k], 0);
      for (const s of part) { for (const q of s.prompts) P.push({ ...q, latency: q.latency ?? (prevEnd && q.ms > prevEnd ? (q.ms - prevEnd) / 1e3 : null) }); prevEnd = s.lastAgentMs || prevEnd; }
      out.push({ prompts: P, interrupts: sum('interrupts'), queued: sum('queued'), away: sum('away'), ownPerm: sum('ownPerm'), rewinds: sum('rewinds') });
    }
  }
  return out;
}

function folds(n, k, seed = 7) { const idx = [...Array(n).keys()]; let s = seed; for (let i = n - 1; i > 0; i--) { s = (s * 1103515245 + 12345) % 2147483648; const j = s % (i + 1); [idx[i], idx[j]] = [idx[j], idx[i]]; } return idx.map((i, p) => [i, p % k]); }
// groups: rows derived from the same source session share a group and always land in the same fold (no leakage).
export function crossValidate(X, y, k = 5, cols = null, groups = null) {
  const sel = (x) => (cols ? cols.map((c) => x[c]) : x); const pred = new Array(y.length);
  const g = groups || y.map((_, i) => i), ng = Math.max(...g) + 1, gf = new Map(folds(ng, k));
  const f = y.map((_, i) => [i, gf.get(g[i])]);
  for (let fold = 0; fold < k; fold++) {
    const tr = f.filter(([, p]) => p !== fold).map(([i]) => i), te = f.filter(([, p]) => p === fold).map(([i]) => i);
    const m = fit(tr.map((i) => sel(X[i])), tr.map((i) => y[i]));
    for (const i of te) pred[i] = predict(m, sel(X[i]));
  }
  return pred;
}
const rate = (pred, y, cls, thr) => { const idx = y.map((v, i) => [v, i]).filter(([v]) => v === cls).map(([, i]) => i); return idx.length ? idx.filter((i) => pred[i] < thr).length / idx.length : null; };

// Synthetic adversaries built from real sessions: human prompts replayed with scripted timing, scripted prompts given human-like timing.
// fastbot: 1-3 s after the agent stops. mimic: a bot that fakes typing (4 s + length / 3-6 cps, occasional long pause). human: same as mimic.
// Events a timing script does not produce (interrupts, queued prompts, away summaries, own permission decisions, rewinds) are dropped for bots.
export function withTiming(s, mode, seed) {
  let r = seed; const rnd = () => ((r = (r * 1103515245 + 12345) % 2147483648) / 2147483648);
  let t = s.prompts[0]?.ms || 0; const P = [];
  const bot = mode !== 'human', base = bot ? { ...s, interrupts: 0, queued: 0, away: 0, ownPerm: 0, rewinds: 0 } : s;
  for (const p of s.prompts) {
    const lat = mode === 'fastbot' ? 1 + rnd() * 2 : 4 + p.len / (3 + rnd() * 3) + (rnd() < 0.1 ? 600 * rnd() : 0) + rnd() * 20;
    t += (lat + 30) * 1e3; P.push({ ...p, ms: t, latency: lat });
  }
  return { ...base, prompts: P };
}

async function main(argv) {
  const [cmd, ...rest] = argv; const opt = {}; for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) opt[rest[i].slice(2)] = rest[++i];
  const roots = (opt.roots ? opt.roots.split(':') : ['~/.claude/projects']).map((p) => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir())));
  const modelPath = opt.model || MODEL_PATH;
  const files = listSessionFiles(roots); const t0 = Date.now();
  const rows = [], runs = [];
  for (const [p, rel, tool] of files) {
    const s = await readSession(p); const y = labelOf(s.entry);
    if (y === 0 && s.prompts.length < MIN_PROMPTS) { runs.push({ s, proj: rel.split(/[/\\]/)[0] + (tool ? ':tool' : '') }); continue; }
    const x = featuresOf(s); if (x) rows.push({ s, x, y, tool });
  }
  const chains = chainRuns(runs);
  for (const s of chains) { const x = featuresOf(s); if (x) rows.push({ s, x, y: 0, tool: false, chain: true }); }
  process.stderr.write(`${files.length} session files, ${rows.length} scored sessions (${chains.length} chained headless pseudo-sessions), ${((Date.now() - t0) / 1e3).toFixed(0)}s\n`);
  if (cmd === 'calibrate') {
    const L = rows.filter((r) => r.y != null);
    const nH = L.filter((r) => r.y === 1).length, nS = L.length - nH;
    if (nH < 20 || nS < 20) { console.error(`not enough labelled sessions (human ${nH}, scripted ${nS})`); return 2; }
    // Training set: real human, real scripted (chained headless runs), and each human session replayed by a fast bot (same group as its source).
    const T_ = []; L.forEach((r, i) => { T_.push({ x: r.x, y: r.y, g: i, kind: r.y ? 'human' : 'scripted' }); if (r.y === 1) T_.push({ x: featuresOf(withTiming(r.s, 'fastbot', i + 1)), y: 0, g: i, kind: 'fastbot' }); });
    // Held-out adversaries (never trained on): a typing-mimic bot replaying human prompts, and scripted prompts given human timing.
    const X = T_.map((r) => r.x), y = T_.map((r) => r.y), g = T_.map((r) => r.g);
    const pred = crossValidate(X, y, 5, null, g);
    const pick = (kind) => T_.map((r, i) => [r.kind, i]).filter(([k]) => k === kind).map(([, i]) => i);
    const realIdx = [...pick('human'), ...pick('scripted')];
    const share = (idx, f) => +(idx.filter((i) => f(pred[i])).length / idx.length).toFixed(4);
    const timing = [0, 1, 2, 3, 4, 17], behaviour = [5, 6, 7, 8, 9], texture = [10, 11, 12, 13, 14, 15, 16];
    const ablation = Object.fromEntries([['timing', timing], ['behaviour', behaviour], ['texture', texture]].map(([k, c]) => { const pp = crossValidate(X, y, 5, c, g); return [k, +auc(realIdx.map((i) => pp[i]), realIdx.map((i) => y[i])).toFixed(4)]; }));
    const model = fit(X, y);
    const H = L.filter((r) => r.y === 1), S = L.filter((r) => r.y === 0);
    // Held-out adversaries are scored by a model trained without their source session's fold is not needed: they are never in training.
    const mimic = H.map((r, i) => predict(model, featuresOf(withTiming(r.s, 'mimic', 1000 + i)))), sHuman = S.map((r, i) => predict(model, featuresOf(withTiming(r.s, 'human', 2000 + i))));
    const out = {
      model: 'human-v1', features: FEATURES, mu: model.mu, sd: model.sd, w: model.w, b: model.b, threshold: 0.5, flagBelow: 0.2,
      calibration: {
        at: new Date().toISOString(), sessions: { human: nH, scripted: nS, fastbotReplays: H.length }, labels: `entrypoint cli = human; sdk-cli, sdk-ts = scripted (labels only, never features). Scripted multi-prompt sessions are rare locally, so consecutive headless runs of one project are chained ${CHAIN} at a time (${rows.filter((r) => r.chain).length} pseudo-sessions). Each human session is also replayed by a fast bot (1-3 s replies, no interrupts/queue/away/own-permission/rewind events) as a scripted example, in the same CV fold as its source.`,
        cv5: {
          auc_humanVsScripted: +auc(realIdx.map((i) => pred[i]), realIdx.map((i) => y[i])).toFixed(4),
          falseAlarm_humanBelow05: share(pick('human'), (p) => p < 0.5), falseAlarm_humanBelow02: share(pick('human'), (p) => p < 0.2),
          scriptedPassedAbove05: share(pick('scripted'), (p) => p >= 0.5), fastbotCaughtBelow05: share(pick('fastbot'), (p) => p < 0.5),
        },
        ablationAuc_humanVsScripted: ablation,
        heldOutAdversaries: {
          typingMimicBot_humanPrompts_caughtBelow05: +(mimic.filter((p) => p < 0.5).length / mimic.length).toFixed(4),
          scriptedPrompts_humanTiming_passedAbove05: +(sHuman.filter((p) => p >= 0.5).length / sHuman.length).toFixed(4),
        },
        weights: Object.fromEntries(FEATURES.map((f, j) => [f, +model.w[j].toFixed(3)])),
      },
    };
    // Adversary results stay in a lab-only sidecar: the shipped model carries weights and CV metrics, not a recipe for passing the check.
    const lab = { model: out.model, at: out.calibration.at, heldOutAdversaries: out.calibration.heldOutAdversaries };
    delete out.calibration.heldOutAdversaries;
    fs.mkdirSync(path.dirname(modelPath), { recursive: true }); fs.writeFileSync(modelPath, JSON.stringify(out, null, 2) + '\n');
    fs.writeFileSync(modelPath.replace(/\.json$/, '.lab.json'), JSON.stringify(lab, null, 2) + '\n');
    console.log(JSON.stringify(out.calibration, null, 2)); return 0;
  }
  if (cmd === 'score') {
    const m = JSON.parse(fs.readFileSync(modelPath, 'utf8')); const by = {};
    for (const r of rows) { const k = r.chain ? 'chained-headless' : r.tool ? 'tooling' : r.s.entry || 'unknown', p = predict(m, r.x), b = by[k] ||= { n: 0, below05: 0 }; b.n++; if (p < 0.5) b.below05++; }
    console.log(by); return 0;
  }
  console.error('usage: node humanlike.mjs calibrate|score [--roots a:b] [--model FILE]'); return 2;
}

// For integrity.mjs: score the main-session files of the population (no tooling, no subagents) for one window.
export async function scoreSessions(roots, model, { onlyFiles = null } = {}) {
  const files = listSessionFiles(roots).filter(([, , tool]) => !tool), out = [];
  for (const [p] of files) {
    if (onlyFiles && !onlyFiles.has(p)) continue;
    const s = await readSession(p); const x = featuresOf(s);
    out.push({ path: p, lastMs: s.lastMs, firstLine: s.firstLine, prompts: s.prompts.length, p: x ? predict(model, x) : null });
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.stack || e.message); process.exitCode = 2; });
