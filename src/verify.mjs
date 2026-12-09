// Is this shell command a test, build or typecheck run? Decided here, on this machine, from the command text, before anything is written.
// Only the answer leaves this file: a kind, never the command. On any doubt the answer is null.
export const RUNNERS = [
  'npm|pnpm|yarn|bun: test | run test* | run build* | run typecheck*',
  'npx|bunx: vitest | jest | tsc | playwright',
  'pytest | python -m pytest | vitest | jest | tsc | playwright test | node --test',
  'make: test | build | check',
  'cargo: test | build | check',
  'go: test | build | vet',
  'gradle|gradlew|mvn: test',
];
const KINDS = ['test', 'build', 'typecheck'];
export const isKind = (k) => KINDS.includes(k);
const MAX_COMMAND = 20000;

// Blank out what cannot hold a separator or a command: quoted text, backticks, $(...) and # comments. An unbalanced quote or parenthesis is a doubt: null.
function flatten(s) {
  let out = '', q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) { q = null; out += c; } else if (c === '\\' && q === '"') i++; continue; }
    if (c === '\\') { i++; out += ' '; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; out += c; continue; }
    if (c === '$' && s[i + 1] === '(') {
      let d = 0, j = i + 1;
      for (; j < s.length; j++) { if (s[j] === '(') d++; else if (s[j] === ')' && --d === 0) break; }
      if (j >= s.length) return null;
      out += ' '; i = j; continue;
    }
    if (c === '#' && (out === '' || /\s/.test(out.at(-1)))) { while (i < s.length && s[i] !== '\n') i++; if (i < s.length) out += '\n'; continue; }
    out += c;
  }
  return q ? null : out;
}

// Option flags before the subcommand: `pnpm -r test`, `npm --prefix x test`, `pnpm --filter web run build`, `cargo +nightly test`.
const VALUE_FLAGS = new Set(['--prefix', '--filter', '-F', '-C', '--cwd', '--dir', '--workspace', '--manifest-path', '-f', '--file']);
function rest(w) {
  const out = [];
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if (x.startsWith('-') && x.length > 1) { if (VALUE_FLAGS.has(x)) i++; continue; }
    if (/^\+[\w.-]+$/.test(x)) continue;
    out.push(...w.slice(i)); break;
  }
  return out;
}
const runKind = (name) => /^test(:[\w:.-]*)?$/.test(name) ? 'test' : /^build(:[\w:.-]*)?$/.test(name) ? 'build' : /^typecheck(:[\w:.-]*)?$/.test(name) ? 'typecheck' : null;

function segmentKind(words) {
  let w = words.slice();
  while (w.length && /^\(+$/.test(w[0])) w.shift();
  if (w.length) w[0] = w[0].replace(/^\(+/, '');
  if (w.length) w[w.length - 1] = w.at(-1).replace(/\)+$/, '');
  w = w.filter(Boolean);
  while (w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]) || w[0] === 'time')) w.shift();  // CI=1 npm test, time npm test
  if (!w.length) return null;
  const bin = w[0].split('/').pop(), a = rest(w.slice(1));
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(bin)) {
    if (a[0] === 'test') return 'test';
    if (a[0] === 'run' && a[1]) return runKind(a[1]);
    return null;
  }
  if (bin === 'npx' || bin === 'bunx') {
    const t = a[0]?.split('/').pop();
    return t === 'vitest' || t === 'jest' || t === 'playwright' ? 'test' : t === 'tsc' ? 'typecheck' : null;
  }
  if (bin === 'pytest') return 'test';
  if (/^python3?(\.\d+)?$/.test(bin)) return w[1] === '-m' && w[2] === 'pytest' ? 'test' : null;
  if (bin === 'vitest' || bin === 'jest') return 'test';
  if (bin === 'playwright') return a[0] === 'test' ? 'test' : null;
  if (bin === 'tsc') return 'typecheck';
  if (bin === 'node') return w[1] === '--test' ? 'test' : null;
  if (bin === 'make') return a[0] === 'test' || a[0] === 'check' ? 'test' : a[0] === 'build' ? 'build' : null;
  if (bin === 'cargo') return a[0] === 'test' ? 'test' : a[0] === 'build' ? 'build' : a[0] === 'check' ? 'typecheck' : null;
  if (bin === 'go') return a[0] === 'test' ? 'test' : a[0] === 'build' ? 'build' : a[0] === 'vet' ? 'typecheck' : null;
  if (bin === 'gradle' || bin === 'gradlew' || bin === 'mvn') return a[0] === 'test' ? 'test' : null;
  return null;
}

// Returns 'test' | 'build' | 'typecheck' | null. Only the LAST command of the chain counts, and only when nothing follows it: the exit status Claude Code reports is then that
// command's own. A pipe (`npm test | tail`), `|| true`, `; echo done`, a trailing `&` or a later line would mask it, so those are null.
export function verifyKind(command) {
  if (typeof command !== 'string' || !command || command.length > MAX_COMMAND || command.includes('<<')) return null;
  let flat = flatten(command.trimEnd());
  if (flat === null) return null;
  flat = flat.replace(/\d*>&-?\d*/g, ' ').replace(/&>>?/g, '>');  // redirections (2>&1, &>f) are not separators
  const parts = [], re = /&&|\|\||;|\||\n|&/g;
  let last = 0, m;
  while ((m = re.exec(flat))) { parts.push([flat.slice(last, m.index), m[0]]); last = m.index + m[0].length; }
  parts.push([flat.slice(last), '']);
  let i = parts.length - 1;
  while (i >= 0 && !parts[i][0].trim() && parts[i][1] === '') i--;
  if (i < 0 || parts[i][1] !== '' || !parts[i][0].trim()) return null;
  return segmentKind(parts[i][0].trim().split(/\s+/).filter(Boolean));
}

// Is the path the hook will run from one that stays put? The app copy under the data folder does (macOS, Linux); an npx cache or a bare download on another platform does not.
export const hookPathStable = ({ platform, inNpxCache, isClone }) => platform === 'darwin' || platform === 'linux' || (isClone && !inNpxCache);

// The one line the hook writes, and the only shape the reader accepts.
export const verifyLine = (id, kind) => JSON.stringify({ tool_use_id: id, v: 1, kind });
export const ID_OK = /^[A-Za-z0-9_-]{1,80}$/;
export function parseVerifyLine(line) {
  try {
    const o = JSON.parse(line);
    const keys = Object.keys(o);
    if (keys.length !== 3 || o.v !== 1 || !isKind(o.kind) || typeof o.tool_use_id !== 'string' || !ID_OK.test(o.tool_use_id)) return null;
    return { id: o.tool_use_id, kind: o.kind };
  } catch { return null; }
}
