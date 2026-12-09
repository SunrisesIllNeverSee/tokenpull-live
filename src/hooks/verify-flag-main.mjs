// Reads the hook JSON from stdin (at most 256 KB), decides locally whether the command is a test, build or typecheck run, and appends one line
// { tool_use_id, v, kind } to verify.jsonl in the data folder. The command text is never written, and nothing is written unless it matches. No network.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { verifyKind, verifyLine, ID_OK } from '../verify.mjs';

const MAX_IN = 256 * 1024;
function readStdin() {
  const buf = Buffer.alloc(MAX_IN + 1);
  let n = 0;
  while (n <= MAX_IN) {
    let got = 0;
    try { got = fs.readSync(0, buf, n, buf.length - n, null); } catch (e) { if (e.code === 'EAGAIN') continue; if (e.code === 'EOF') break; throw e; }
    if (!got) break;
    n += got;
  }
  return n > MAX_IN ? null : buf.toString('utf8', 0, n);  // longer than the cap is a doubt
}

const text = readStdin();
const input = text ? JSON.parse(text) : null;
if (input && input.tool_name === 'Bash') {
  const id = input.tool_use_id, kind = typeof id === 'string' && ID_OK.test(id) ? verifyKind(input.tool_input?.command) : null;
  if (kind) {
    const { dataDir } = loadConfig();
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dataDir, 'verify.jsonl'), verifyLine(id, kind) + '\n', { mode: 0o600 });
  }
}
