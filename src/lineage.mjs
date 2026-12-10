// Per-edit lineage for edit survival. Computed on this machine from a PostToolUse hook payload (Edit, Write, MultiEdit) before anything is written.
// What leaves this file is a record of salted, truncated hashes: of the absolute file path, of each added or removed line (trimmed, blank lines skipped) and of the session id.
// No path, no line text, no command, no output. The salt (lineage.salt) is per install, is its own file, and is not alias.salt.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ID_OK = /^[A-Za-z0-9_-]{1,80}$/;
export const HASH_RE = /^[0-9a-f]{16}$/;
export const ENTRY_RE = /^[0-9a-f]{16}(:[0-9a-f]{16})?$/;  // a line hash, optionally followed by a hash of the line together with its context (the nearest earlier non-trivial line of the same text)
export const SKIP_REASONS = ['too_large', 'unknown_prior'];
export const SESSION_RE = /^s-[0-9a-f]{12}$/;
export const MAX_LINES = 20000;  // added or removed lines in one record; more than that is a doubt and nothing is written
export const TOOLS = ['Edit', 'Write', 'MultiEdit'];

const sleepMs = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
const readKey = (file) => { try { const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); return k.length >= 16 ? k : null; } catch { return null; } };
// Reads the salt, or creates it (private folder 0700, private file 0600). Creation is atomic: the key is written to a temp file and hard-linked into place, which fails if another hook got there first
// (that one wins and is read back). A file that exists but is empty or invalid may be a write in progress: it is read again after a short wait, and if it is still invalid it is replaced atomically (rename).
// Returns null only when the folder cannot be written at all (or, with create: false, when there is no usable salt).
export function loadLineageSalt(file, { create = true } = {}) {
  let k = readKey(file);
  if (k || !create) return k;
  const exists = fs.existsSync(file);
  if (exists) { sleepMs(60); k = readKey(file); if (k) return k; }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    if (exists) fs.renameSync(tmp, file);  // an invalid salt is replaced in one step
    else { try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; } fs.unlinkSync(tmp); }
  } catch { try { fs.unlinkSync(tmp); } catch {} }
  return readKey(file);
}

const h16 = (salt, kind, text) => crypto.createHmac('sha256', salt).update(kind + ':' + text).digest('hex').slice(0, 16);
export const fileHash = (salt, p) => h16(salt, 'file', path.resolve(String(p)));
export const lineHash = (salt, line) => h16(salt, 'line', line);
export const sessionHash = (salt, id) => 's-' + h16(salt, 'session', String(id).toLowerCase()).slice(0, 12);

// Lines that carry too little to follow: shorter than 4 characters once trimmed, or with no letter or digit (`}`, `});`, `else {`-like closers are common to every file and would match unrelated removals).
// They are left out of lineage entirely, so they count in neither the numerator nor the denominator.
export const lowSignal = (l) => l.length < 4 || !/[\p{L}\p{N}]/u.test(l);
// Trimmed, non-blank, non-trivial lines of a text, each with the nearest earlier non-trivial line of the same text ('' for the first): its context.
export function signalLines(t) {
  const out = []; let prev = '';
  if (typeof t !== 'string') return out;
  for (const raw of t.split(/\r?\n/)) { const l = raw.trim(); if (!l || lowSignal(l)) continue; out.push({ l, prev }); prev = l; }
  return out;
}
export const linesOf = (t) => signalLines(t).map((x) => x.l);

// What a change adds and removes: the lines of the old text and the new text, with lines present in both cancelled one for one (a replacement that keeps a line adds nothing for it).
// Each result is { l, prev }: the line and its context in the text it came from.
export function diffLines(oldText, newText) {
  const left = new Map(), added = [];
  const olds = signalLines(oldText);
  for (const x of olds) left.set(x.l, (left.get(x.l) || 0) + 1);
  for (const x of signalLines(newText)) { const c = left.get(x.l); if (c) left.set(x.l, c - 1); else added.push(x); }
  const removed = [];
  for (const x of olds) { const c = left.get(x.l); if (c) { left.set(x.l, c - 1); removed.push(x); } }
  return { added, removed };
}

// The edit's (old, new) text pairs from the hook payload, or { skip } when the edit cannot be measured, or null when it is not an edit this hook measures.
// Write: measured against the file's previous content when Claude Code reports it (originalFile, a string, '' for an empty file), as all additions when it reports a new file (type 'create'),
// and otherwise not measured ('unknown_prior'): counting every line as added would overstate additions.
export function editTexts(input) {
  const ti = input?.tool_input || {}, tr = input?.tool_response && typeof input.tool_response === 'object' ? input.tool_response : {};
  if (input?.tool_name === 'Edit') return typeof ti.new_string === 'string' ? [[ti.old_string, ti.new_string]] : null;
  if (input?.tool_name === 'MultiEdit') return Array.isArray(ti.edits) && ti.edits.length && ti.edits.every((e) => e && typeof e.new_string === 'string') ? ti.edits.map((e) => [e.old_string, e.new_string]) : null;
  if (input?.tool_name === 'Write') {
    if (typeof ti.content !== 'string') return null;
    if (typeof tr.originalFile === 'string') return [[tr.originalFile, ti.content]];
    if (tr.type === 'create') return [['', ti.content]];
    return { skip: 'unknown_prior' };
  }
  return null;
}

// The one record the hook writes, or null on any doubt: wrong tool, no usable id or path, a failed call, or nothing added or removed. An edit that cannot be measured (too many lines, a Write with
// no known prior content) is written as a skip record, { v, tool_use_id, session, ts, skipped }, with no hashes, so it is counted as not measured instead of vanishing.
export const lineageSkip = (id, sid, reason, salt, now = Date.now()) => ({ v: 1, tool_use_id: id, session: sessionHash(salt, sid), ts: now, skipped: reason });
export function lineageRecord(input, salt, now = Date.now()) {
  if (!input || !TOOLS.includes(input.tool_name)) return null;
  const id = input.tool_use_id, p = input.tool_input?.file_path, sid = input.session_id;
  if (typeof id !== 'string' || !ID_OK.test(id) || typeof p !== 'string' || !p || typeof sid !== 'string' || !sid) return null;
  const tr = input.tool_response;
  if (tr && typeof tr === 'object' && (tr.is_error === true || tr.success === false || tr.error)) return null;  // the call did not change the file
  const texts = editTexts(input);
  if (!texts) return null;
  if (texts.skip) return lineageSkip(id, sid, texts.skip, salt, now);
  // each (old, new) pair is diffed on its own and the lists joined: a later pair that takes out a line an earlier pair put in counts as an addition and a removal, as two separate edits would.
  // replace_all (one old_string replaced at every match) is counted once, so it undercounts the lines it really changed.
  const added = [], removed = [];
  for (const [o, n] of texts) { const d = diffLines(o ?? '', n); added.push(...d.added); removed.push(...d.removed); }
  if (!added.length && !removed.length) return null;
  if (added.length > MAX_LINES || removed.length > MAX_LINES) return lineageSkip(id, sid, 'too_large', salt, now);
  const entry = (x) => lineHash(salt, x.l) + (x.prev ? ':' + h16(salt, 'ctx', x.l + '\n' + x.prev) : '');
  return { v: 1, tool_use_id: id, session: sessionHash(salt, sid), ts: now, file: fileHash(salt, p), added: added.map(entry), removed: removed.map(entry) };
}
export const lineageLine = (rec) => JSON.stringify(rec);

const KEYS = ['added', 'file', 'removed', 'session', 'tool_use_id', 'ts', 'v'], SKIP_KEYS = ['session', 'skipped', 'tool_use_id', 'ts', 'v'];
// The only shapes the reader accepts: the full record or the skip record, exactly these keys, nothing else.
export function parseLineageLine(line) {
  try {
    const o = JSON.parse(line);
    if (!o || typeof o !== 'object') return null;
    const k = Object.keys(o).sort().join();
    if (o.v !== 1 || typeof o.tool_use_id !== 'string' || !ID_OK.test(o.tool_use_id) || typeof o.session !== 'string' || !SESSION_RE.test(o.session) || !Number.isFinite(o.ts)) return null;
    if (k === SKIP_KEYS.join()) return SKIP_REASONS.includes(o.skipped) ? o : null;
    if (k !== KEYS.join() || !HASH_RE.test(o.file)) return null;
    if (!Array.isArray(o.added) || !Array.isArray(o.removed) || o.added.length > MAX_LINES || o.removed.length > MAX_LINES) return null;
    if (![...o.added, ...o.removed].every((x) => typeof x === 'string' && ENTRY_RE.test(x))) return null;
    return o;
  } catch { return null; }
}
export function readLineage(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) { if (!line) continue; const r = parseLineageLine(line); if (r) out.push(r); }
  return out;
}
export const lineageStamp = (file) => { try { const s = fs.statSync(file); return `${s.size}.${Math.floor(s.mtimeMs)}`; } catch { return '0'; } };

// Retention: drops records that are older than the cutoff AND belong to a (session, file) group whose newest record is also older than the cutoff, so a later removal never refers to a
// pruned addition (a group that is still being edited keeps its whole history). A skip record has no file and goes on its own time. Malformed lines are dropped too.
// Lines appended while the rewrite is being prepared are merged in before the rename; the rename itself is atomic, mode 0600. A hook that appends in the instant between that last check and the
// rename can still lose its one line (a tiny window; the line is a measurement sample, not state). onBeforeMerge is for tests.
export function pruneLineage(file, cutoffMs, { onBeforeMerge } = {}) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return 0; }
  const lines = buf.toString('utf8').split('\n').filter(Boolean), recs = lines.map(parseLineageLine);
  const newest = new Map();
  for (const r of recs) if (r && r.file) { const g = r.session + '|' + r.file; newest.set(g, Math.max(newest.get(g) || 0, r.ts)); }
  const keep = lines.filter((l, i) => { const r = recs[i]; return r && (r.file ? newest.get(r.session + '|' + r.file) >= cutoffMs : r.ts >= cutoffMs); });
  if (keep.length === lines.length) return 0;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, keep.length ? keep.join('\n') + '\n' : '', { mode: 0o600 });
  if (onBeforeMerge) onBeforeMerge();
  try { const now = fs.readFileSync(file); if (now.length > buf.length) fs.appendFileSync(tmp, now.subarray(buf.length)); } catch {}
  fs.renameSync(tmp, file);
  return lines.length - keep.length;
}
