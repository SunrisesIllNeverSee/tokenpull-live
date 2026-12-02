// Claude Code transcripts (~/.claude/projects/**/*.jsonl), read for coverage checks: which API requests the transcripts show, and when.
// Only a request id and a time are kept per request (no content, no paths). The index is built in the background, in chunks, and only the bytes a
// transcript gained since the last read are parsed again. A small copy of it is saved in the data folder so a restart does not read every transcript again.
// The request rules are the ones src/backfill.mjs (src/reconcile.mjs) uses to write rows, so "in the transcripts but not stored" means "backfill would add it".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DAY = 864e5;
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
export const rootsOf = (cfg) => (cfg.backfill?.roots?.length ? cfg.backfill.roots : ['~/.claude/projects']).map((p) => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir())));

// Background tooling that runs under the operator's account but is not their work (memory plugins, observers). Same list as sigrank-mcp's adapters/tokenpull.mjs EXCLUDE_TOOLING,
// matched against the transcript path below the projects folder: its requests and prompts are left out of coverage, turns and pillars, as the transcripts path leaves them out.
export const EXCLUDE_TOOLING = /(^|[/-])(claude-mem|mem0|claude-self-reflect|basic-memory|memento|cipher-mem|memory-keeper)\b|observer-(sessions|archive)/i;
export const isToolingPath = (rel) => EXCLUDE_TOOLING.test(rel);
const isSubagentPath = (rel) => /(^|[/\\])subagents[/\\]/.test(rel);

// The typed text of a user record, or null when it is not a real prompt. Same rules as sigrank-mcp's typedPrompt(): tool results, meta records, compaction summaries, sidechain
// records, slash-command / local-command / task-notification / system-reminder wrappers, "Caveat:", interrupts and image-only messages are not prompts.
const NON_PROMPT = ['<command-', '<local-command', '<task-notification', '<system-reminder', 'Caveat:', '[Request interrupted by user'];
export function typedText(rec) {
  if (!rec || rec.type !== 'user' || rec.isSidechain || rec.isMeta || rec.isCompactSummary) return null;
  const c = rec.message?.content; let t;
  if (typeof c === 'string') t = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b?.type === 'tool_result')) return null;
    t = c.filter((b) => b?.type === 'text').map((b) => b.text || '').join(' ');
  } else return null;
  if (!t.trim()) return null;
  const s = t.trimStart();
  return NON_PROMPT.some((p) => s.startsWith(p)) ? null : t;
}

export function* walkSync(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkSync(p); else if (e.name.endsWith('.jsonl')) yield p;
  }
}
async function* walk(dir) {
  let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) yield* walk(p); else if (e.name.endsWith('.jsonl')) yield p; }
}

// One assistant record -> { id, mid, ms } when it is a countable API request: it has usage, a message id and a request id, a real model and a time.
export function requestOf(r) {
  if (!r || r.type !== 'assistant' || !r.message?.usage || !r.message?.id || !r.requestId) return null;
  const m = r.message.model; if (!m || m === '<synthetic>') return null;
  const ms = Date.parse(r.timestamp || ''); if (!ms) return null;
  return { id: r.requestId, mid: r.message.id, ms };
}

async function readFrom(file, start, onLines) {
  let carry = [], consumed = 0;
  for await (const chunk of fs.createReadStream(file, { start, highWaterMark: 1 << 20 })) {
    const cut = chunk.lastIndexOf(10);
    if (cut < 0) { carry.push(Buffer.from(chunk)); continue; }
    const head = carry.length ? Buffer.concat([...carry, chunk.subarray(0, cut)]) : chunk.subarray(0, cut);
    onLines(head.toString('utf8').split('\n')); consumed += head.length + 1;
    carry = cut + 1 < chunk.length ? [Buffer.from(chunk.subarray(cut + 1))] : [];
  }
  return start + consumed;
}

const VERSION = 3;
const SAVE_EVERY = 3 * 60e3;   // the kept copy is rewritten at most this often (and the first time right away): a busy session grows transcripts all day
export function createTranscriptIndex({ roots, cachePath = null, ttl = 60e3, saveEvery = SAVE_EVERY }) {
  const files = new Map();   // file -> { off, tool, sub, sids, reqs: Map(requestId -> ms), prompts: [[uuid, ms, sid]] }
  const st = { status: 'pending', at: 0, running: false, version: 0, error: null, stale: false, snap: null, dirty: false, savedAt: 0, saving: null, timer: null };
  try {
    if (cachePath && fs.existsSync(cachePath)) {
      const c = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (c.v === VERSION && JSON.stringify(c.roots) === JSON.stringify(roots)) for (const [p, f] of Object.entries(c.files)) files.set(p, { off: f.off, tool: !!f.tool, sub: !!f.sub, sids: new Set(f.sids), reqs: new Map(f.reqs), prompts: f.prompts });
    }
  } catch { files.clear(); }
  // Debounced, asynchronous save of the index: the first one right away, later ones at most every saveEvery ms (a pending one covers every change before it runs).
  async function save() {
    st.timer = null; st.dirty = false; st.savedAt = Date.now();
    try {
      const o = {}; for (const [p, f] of files) o[p] = { off: f.off, tool: f.tool, sub: f.sub, sids: [...f.sids], reqs: [...f.reqs], prompts: f.prompts };
      await fs.promises.writeFile(cachePath + '.tmp', JSON.stringify({ v: VERSION, roots, files: o })); await fs.promises.rename(cachePath + '.tmp', cachePath);
    } catch {}
  }
  function scheduleSave() {
    if (!cachePath) return;
    st.dirty = true;
    if (st.timer || st.saving) return;
    const wait = Math.max(0, st.savedAt + saveEvery - Date.now());
    if (wait === 0) st.saving = save().finally(() => { st.saving = null; });
    else { st.timer = setTimeout(() => { st.saving = save().finally(() => { st.saving = null; }); }, wait); st.timer.unref(); }
  }
  function parseLines(f, lines) {
    for (const line of lines) {
      if (!line) continue;
      if (line.includes('"type":"user"')) {
        if (f.sub || line.includes('"type":"tool_result"')) continue;
        let r; try { r = JSON.parse(line); } catch { continue; }
        if (r.sessionId) f.sids.add(r.sessionId);
        const ms = Date.parse(r.timestamp || '');
        if (ms && r.uuid && typedText(r)) f.prompts.push([r.uuid, ms, r.sessionId || '']);
        continue;
      }
      if (!line.includes('"type":"assistant"') || !line.includes('"requestId"')) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.sessionId) f.sids.add(r.sessionId);
      const q = requestOf(r); if (!q) continue;
      const o = f.reqs.get(q.id); if (o === undefined || q.ms < o) f.reqs.set(q.id, q.ms);
    }
  }
  async function advance(file, rel) {
    let s; try { s = await fs.promises.stat(file); } catch { return false; }
    let f = files.get(file), changed = false;
    if (!f || s.size < f.off) { f = { off: 0, tool: isToolingPath(rel), sub: isSubagentPath(rel), sids: new Set(), reqs: new Map(), prompts: [] }; files.set(file, f); changed = true; }
    if (s.size > f.off) { const before = f.off; try { f.off = await readFrom(file, f.off, (ls) => parseLines(f, ls)); } catch {} if (f.off !== before) changed = true; }
    return changed;
  }
  async function scanAll() {
    const seen = new Set(), list = []; let changed = false;
    for (const root of roots) for await (const file of walk(root)) list.push([file, file.slice(root.length + 1)]);
    for (const [file, rel] of list) { seen.add(file); try { if (await advance(file, rel)) changed = true; } catch {} }
    for (const k of [...files.keys()]) if (!seen.has(k)) { files.delete(k); changed = true; }
    if (changed || !st.snap) { st.snap = null; st.version++; scheduleSave(); }
  }
  // Starts a background refresh when the index is older than ttl. Safe to call on every request.
  // A failed refresh after a good one keeps the last index but marks it stale: the coverage check then says so and `complete` is false.
  function scan() {
    if (st.running || Date.now() - st.at < ttl) return;
    st.running = true;
    scanAll().then(() => { st.status = 'ready'; st.error = null; st.stale = false; st.snap = null; })
      .catch((e) => { st.error = e.message; if (st.status === 'ready') st.stale = true; else st.status = 'error'; st.snap = null; })
      .finally(() => { st.running = false; st.at = Date.now(); });
  }
  function scanNow() {
    st.at = 0; scan();
    return new Promise((res) => { const t = setInterval(async () => { if (!st.running) { clearInterval(t); if (st.saving) await st.saving; res(snapshot()); } }, 50); });
  }
  // Everything the checks read, tooling transcripts left out: every request (id -> ms), the earliest request time, the UTC days that have requests,
  // the typed prompts (uuid -> [ms, session]), the sessions that have a transcript, and the sessions that are background tooling.
  // One population for all of it (sigrank-mcp's): every transcript except background tooling, sdk-cli runs included.
  function snapshot() {
    if (st.snap) return st.snap;
    const reqs = new Map(), days = new Set(), prompts = new Map(), sessions = new Set(), tooling = new Set(); let earliest = null;
    for (const f of files.values()) {
      if (f.tool) { for (const s of f.sids) tooling.add(s); continue; }
      for (const s of f.sids) sessions.add(s);
      for (const [u, ms, sid] of f.prompts) if (!prompts.has(u)) prompts.set(u, [ms, sid]);   // resumed and forked sessions copy records: one per record uuid
      for (const [id, ms] of f.reqs) { const o = reqs.get(id); if (o === undefined || ms < o) reqs.set(id, ms); }
    }
    for (const s of tooling) sessions.delete(s);
    for (const ms of reqs.values()) { days.add(utcDay(ms)); if (earliest == null || ms < earliest) earliest = ms; }
    return (st.snap = { status: st.status, version: st.version, error: st.error, stale: st.stale, reqs, days, earliest, prompts, sessions, tooling, files: files.size, ready: st.status === 'ready' });
  }
  return { scan, scanNow, snapshot, get stamp() { return `${st.status}:${st.stale ? 's' : ''}${st.version}`; } };
}
