// Reads the hook JSON from stdin (at most 32 MB, read in chunks: a Write carries the whole file), hashes the file path, the session id and each added or removed line locally with a per-install
// salt (lineage.salt in the data folder), and appends one line to lineage.jsonl. Paths, file contents, command text and output are never written. No network.
// An edit that cannot be measured (payload over the cap, too many lines, a Write with no known prior content) is written as a skip record with no hashes, so it is counted as not measured.
import fs from 'node:fs';
import { loadConfig } from '../config.mjs';
import { loadLineageSalt, lineageRecord, lineageSkip, lineageLine, ID_OK } from '../lineage.mjs';

const MAX_IN = 32 * 1024 * 1024, EDGE = 64 * 1024, CHUNK = 64 * 1024;
// Returns { text } when the payload fits, or { over: head+tail } when it does not: only the first and last 64 KB are kept, to find the ids for the skip record.
function readStdin() {
  const buf = Buffer.alloc(CHUNK);
  let chunks = [], n = 0, over = false, head = null, tail = Buffer.alloc(0);
  for (;;) {
    let got = 0;
    try { got = fs.readSync(0, buf, 0, buf.length, null); } catch (e) { if (e.code === 'EAGAIN') continue; if (e.code === 'EOF') break; throw e; }
    if (!got) break;
    const c = Buffer.from(buf.subarray(0, got));
    if (over) { tail = Buffer.concat([tail, c]).subarray(-EDGE); continue; }
    chunks.push(c); n += got;
    if (n > MAX_IN) { const all = Buffer.concat(chunks); head = all.subarray(0, EDGE); tail = all.subarray(-EDGE); chunks = []; over = true; }
  }
  return over ? { over: head.toString('latin1') + '\n' + tail.toString('latin1') } : { text: Buffer.concat(chunks).toString('utf8') };
}
const idOf = (s, key) => { const m = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]{1,200})"`).exec(s); return m ? m[1] : null; };

const { text, over } = readStdin();
const cfg = loadConfig();
if (over || text) {
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const salt = loadLineageSalt(cfg.lineageSalt);
  let rec = null;
  if (salt && over) {
    const id = idOf(over, 'tool_use_id'), sid = idOf(over, 'session_id'), tool = idOf(over, 'tool_name');
    if (id && ID_OK.test(id) && sid && ['Edit', 'Write', 'MultiEdit'].includes(tool)) rec = lineageSkip(id, sid, 'too_large', salt);
  } else if (salt) rec = lineageRecord(JSON.parse(text), salt);
  if (rec) fs.appendFileSync(cfg.lineage, lineageLine(rec) + '\n', { mode: 0o600 });
}
