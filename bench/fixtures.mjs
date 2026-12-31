// Synthetic, deterministic inputs for the benchmarks: Claude Code transcripts (JSONL, the shape of ~/.claude/projects) and the OTel rows
// the receiver stores for the same requests. Nothing here reads the real home folder or the real telemetry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NOW = Date.UTC(2026, 0, 15, 12);  // fixed clock, so every run builds the same data
const H = 36e5;

// mulberry32: small seeded PRNG
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hex = (r, n) => { let s = ''; for (let i = 0; i < n; i++) s += Math.floor(r() * 16).toString(16); return s; };
const uuid = (r) => `${hex(r, 8)}-${hex(r, 4)}-4${hex(r, 3)}-a${hex(r, 3)}-${hex(r, 12)}`;
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const text = (r, n) => { const w = ['const', 'value', 'return', 'function', 'the', 'data', 'await', 'import', 'export', 'if', 'else', 'rows', 'map', '=>', '{', '}', '//', 'result']; let s = ''; while (s.length < n) s += pick(r, w) + (r() < 0.12 ? '\n' : ' '); return s; };

export const FILE_PATHS = [
  'src/receiver.mjs', 'src/components/Button.tsx', 'lib/util.py', 'cmd/server/main.go', 'crates/core/src/lib.rs', 'README.md', 'docs/guide.mdx',
  'CHANGELOG.md', 'package.json', 'tsconfig.json', '.github/workflows/ci.yml', 'Dockerfile', 'Makefile', 'infra/main.tf', 'k8s/deploy.yaml',
  'config/settings.toml', '.env.example', 'scripts/release.sh', 'styles/app.css', 'public/index.html', 'notes.txt', 'LICENSE', 'src/db/schema.sql',
  'test/fixtures/data.json', 'app/models/user.rb', 'src/main/java/App.java', 'pyproject.toml', 'Cargo.toml', '.gitignore', 'docker-compose.yml',
];

export const COMMANDS = [
  'npm test', 'git status', 'git add -A && git commit -m "fix: handle empty rows"', 'ls -la src', 'cat package.json | jq .scripts',
  'cd web && npm run build 2>&1 | tail -20', 'rg -n "summarize" src', 'mkdir -p dist && cp -r public dist/', 'rm -rf node_modules && npm ci',
  'docker compose up -d db', 'vercel deploy --prod', 'psql "$DATABASE_URL" -c "select count(*) from users"', 'cargo test --workspace',
  'python -m pytest tests -q', 'git log --oneline -20', 'sed -i "s/foo/bar/g" src/a.js', 'kubectl apply -f k8s/deploy.yaml',
  "cat > src/new-file.ts <<'EOF'\nexport const answer = 42;\nexport function greet(name: string) {\n  return `hello ${name}`;\n}\nEOF",
  'sleep 2 && curl -s http://127.0.0.1:4318/api/summary | head -c 400', 'npx tsc --noEmit', 'go build ./... && go vet ./...',
  'find . -name "*.mjs" -not -path "./node_modules/*" | xargs wc -l | sort -n | tail', 'echo "PORT=4318" >> .env', 'gh pr create --fill',
  'brew install jq', 'pip install -r requirements.txt', 'chmod +x scripts/run.sh && ./scripts/run.sh', 'tee /etc/nginx/conf.d/app.conf < app.conf',
];

const MODELS = ['claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001'];

// One session: a chain of user prompts, assistant requests (text, thinking, tool_use blocks) and tool results.
function session(r, sid, startMs, requests) {
  const lines = [], reqs = [];
  let parent = null, ms = startMs;
  const rec = (o) => { const u = uuid(r); lines.push(JSON.stringify({ parentUuid: parent, isSidechain: false, userType: 'external', cwd: '/home/dev/project', sessionId: sid, version: '2.1.0', uuid: u, timestamp: new Date(ms).toISOString(), ...o })); parent = u; return u; };
  for (let i = 0; i < requests; i++) {
    if (i % 6 === 0) { ms += 30e3; rec({ type: 'user', message: { role: 'user', content: text(r, 40 + Math.floor(r() * 300)) } }); }
    ms += 2e3 + Math.floor(r() * 20e3);
    const requestId = 'req_' + hex(r, 24), model = pick(r, MODELS), content = [];
    let gen = 0;
    if (r() < 0.5) content.push({ type: 'thinking', thinking: r() < 0.7 ? text(r, 200 + Math.floor(r() * 800)) : '', signature: hex(r, 64) });
    if (r() < 0.6) content.push({ type: 'text', text: text(r, 50 + Math.floor(r() * 400)) });
    const tools = [];
    const nTools = r() < 0.8 ? 1 + Math.floor(r() * 2) : 0;
    for (let t = 0; t < nTools; t++) {
      const id = 'toolu_' + hex(r, 24), k = r();
      let b;
      if (k < 0.25) { const s = text(r, 300 + Math.floor(r() * 2500)); gen += s.length; b = { name: 'Edit', input: { file_path: '/home/dev/project/' + pick(r, FILE_PATHS), old_string: text(r, 80), new_string: s } }; }
      else if (k < 0.35) { const s = text(r, 800 + Math.floor(r() * 4000)); gen += s.length; b = { name: 'Write', input: { file_path: '/home/dev/project/' + pick(r, FILE_PATHS), content: s } }; }
      else if (k < 0.65) b = { name: 'Bash', input: { command: pick(r, COMMANDS), description: 'run it' } };
      else if (k < 0.85) b = { name: pick(r, ['Read', 'Grep', 'Glob']), input: { file_path: '/home/dev/project/' + pick(r, FILE_PATHS), pattern: 'summarize' } };
      else if (k < 0.93) b = { name: 'mcp__supabase__list_tables', input: { schemas: ['public'] } };
      else b = { name: 'Task', input: { description: 'explore', prompt: text(r, 300), subagent_type: 'general-purpose' } };
      content.push({ type: 'tool_use', id, ...b });
      tools.push({ id, name: b.name });
    }
    const out = Math.round(40 + 0.3 * gen + r() * 200);
    const usage = { input_tokens: 4 + Math.floor(r() * 50), cache_creation_input_tokens: Math.floor(r() * 5000), cache_read_input_tokens: 20000 + Math.floor(r() * 80000), output_tokens: out };
    rec({ type: 'assistant', requestId, message: { id: 'msg_' + hex(r, 24), type: 'message', role: 'assistant', model, content, stop_reason: tools.length ? 'tool_use' : 'end_turn', stop_sequence: null, usage } });
    reqs.push({ requestId, ms, model, sid, usage, tools });
    for (const t of tools) {
      ms += 500 + Math.floor(r() * 5e3);
      const err = r() < 0.08;
      rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: t.id, content: err ? 'Error: command failed' : text(r, 100 + Math.floor(r() * 600)), is_error: err }] }, toolUseResult: { stdout: '', stderr: '' } });
      t.ms = ms; t.ok = !err;
    }
    if (i === Math.floor(requests / 2)) rec({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 160000, postTokens: 12000 } });
  }
  return { lines, reqs };
}

// The OTel rows the receiver would have stored for these requests (the shape src/receiver.mjs flatten() writes).
const ns = (ms) => String(BigInt(Math.round(ms)) * 1000000n);
function otelRows(reqs) {
  const rows = [];
  for (const q of reqs) {
    const sid = q.sid, u = q.usage;
    rows.push({ kind: 'logs', name: 'claude_code.api_request', time: ns(q.ms), attrs: { 'session.id': sid, 'event.timestamp': new Date(q.ms).toISOString(), model: q.model, query_source: 'repl_main_thread',
      input_tokens: String(u.input_tokens), output_tokens: String(u.output_tokens), cache_read_tokens: String(u.cache_read_input_tokens), cache_creation_tokens: String(u.cache_creation_input_tokens),
      cost_usd: (u.output_tokens * 15e-6 + u.cache_read_input_tokens * 0.3e-6).toFixed(6), duration_ms: '8123', ttft_ms: '1450', request_id: q.requestId }, res: { 'service.name': 'claude-code' } });
    for (const t of q.tools) {
      rows.push({ kind: 'logs', name: 'claude_code.tool_decision', time: ns(q.ms + 1), attrs: { 'session.id': sid, tool_name: t.name, tool_use_id: t.id, decision: 'accept', source: 'config' }, res: {} });
      rows.push({ kind: 'logs', name: 'claude_code.tool_result', time: ns(t.ms), attrs: { 'session.id': sid, tool_name: t.name, tool_use_id: t.id, success: String(t.ok), duration_ms: '312', tool_result_size_bytes: '2048' }, res: {} });
    }
  }
  // prompts and a few metrics per session
  const sids = [...new Set(reqs.map((q) => q.sid))];
  for (const sid of sids) {
    const mine = reqs.filter((q) => q.sid === sid);
    for (let i = 0; i < mine.length; i += 6) rows.push({ kind: 'logs', name: 'claude_code.user_prompt', time: ns(mine[i].ms - 1000), attrs: { 'session.id': sid, prompt_length: String(120 + i) }, res: {} });
    const end = mine.at(-1).ms;
    rows.push({ kind: 'metrics', name: 'claude_code.lines_of_code.count', value: 240, time: ns(end), attrs: { 'session.id': sid, type: 'added' }, res: {} });
    rows.push({ kind: 'metrics', name: 'claude_code.lines_of_code.count', value: 31, time: ns(end), attrs: { 'session.id': sid, type: 'removed' }, res: {} });
    rows.push({ kind: 'metrics', name: 'claude_code.active_time.total', value: 1800, time: ns(end), attrs: { 'session.id': sid, type: 'cli' }, res: {} });
    rows.push({ kind: 'metrics', name: 'claude_code.code_edit_tool.decision', value: 4, time: ns(end), attrs: { 'session.id': sid, decision: 'accept', language: 'TypeScript' }, res: {} });
    rows.push({ kind: 'traces', name: 'claude_code.interaction', start: ns(end - 9000), end: ns(end), attrs: { 'session.id': sid }, events: [], res: {} });
  }
  return rows.sort((a, b) => (BigInt(a.time || a.end) < BigInt(b.time || b.end) ? -1 : 1));
}

// sessions x requests per session, spread over the 14 days before NOW and ending 4 hours before it (no call is "live").
export function corpus({ sessions = 8, requests = 100, seed = 7 } = {}) {
  const r = rng(seed), files = [], reqs = [];
  for (let s = 0; s < sessions; s++) {
    const sid = uuid(r), start = NOW - 4 * H - (14 * 24 * H * (sessions - s)) / sessions;
    const x = session(r, sid, start, requests);
    files.push({ project: `-home-dev-project-${s % 3}`, sid, lines: x.lines });
    reqs.push(...x.reqs);
  }
  return { files, rows: otelRows(reqs) };
}

// Writes the transcripts under a temporary projects root (and the OTel rows as a stored otel.jsonl beside it).
export function writeCorpus(c) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigrank-bench-'));
  const roots = path.join(dir, 'projects'), data = path.join(dir, 'data');
  for (const f of c.files) {
    fs.mkdirSync(path.join(roots, f.project), { recursive: true });
    fs.writeFileSync(path.join(roots, f.project, f.sid + '.jsonl'), f.lines.join('\n') + '\n');
  }
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'otel.jsonl'), c.rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
  return { dir, roots, data };
}

// --- OTLP protobuf encoding of a logs export request, as Claude Code posts it to /v1/logs ---
const vi = (n) => { n = BigInt(n); const b = []; do { let x = Number(n & 127n); n >>= 7n; if (n) x |= 128; b.push(x); } while (n); return Buffer.from(b); };
const len = (no, buf) => Buffer.concat([vi((no << 3) | 2), vi(buf.length), buf]);
const s = (no, t) => len(no, Buffer.from(t));
const f64 = (no, n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return Buffer.concat([vi((no << 3) | 1), b]); };
const kvf = (no, k, valueMsg) => len(no, Buffer.concat([s(1, k), len(2, valueMsg)]));
const str = (v) => s(1, String(v));

export function otlpLogs(rows) {
  const res = len(1, Buffer.concat([kvf(1, 'service.name', str('claude-code')), kvf(1, 'service.version', str('2.1.0')), kvf(1, 'os.type', str('linux')), kvf(1, 'user.email', str('dev@example.com'))]));
  const recs = rows.filter((x) => x.kind === 'logs').map((x) => len(2, Buffer.concat([
    f64(1, x.time), len(5, str(x.name)),
    ...Object.entries(x.attrs).map(([k, v]) => kvf(6, k, str(v))),
    kvf(6, 'user.id', str('u-' + 'a'.repeat(32))), kvf(6, 'organization.id', str('org-1234')), kvf(6, 'terminal.type', str('vscode')),
  ])));
  return len(1, Buffer.concat([res, len(2, Buffer.concat(recs))]));
}
