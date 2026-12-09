// The receiver writes only allowlisted attribute keys. An unknown, content-like key must be dropped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrub, scrubRes, ATTR_ALLOW, RES_ALLOW } from '../src/privacy.mjs';

const kept = ['session.id', 'event.timestamp', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'cost_usd', 'duration_ms',
  'tool_name', 'tool_use_id', 'request_id', 'success', 'decision', 'prompt_length', 'response_length', 'tool_input_size_bytes', 'bash_command_class', 'bash_argv0', 'language', 'backfill', 'provenance'];
for (const k of kept) assert.ok(ATTR_ALLOW.has(k), `${k} stays`);

// keys that must never be written, known and not-yet-invented
const dropped = ['user.email', 'user.id', 'user.account_uuid', 'organization.id', 'prompt', 'user_prompt', 'response', 'file_path', 'full_command', 'tool_parameters', 'tool_input', 'cwd',
  'anthropic.custom_base_url', 'repo', 'what',
  // invented: a content-like key Anthropic might add later must not reach disk
  'assistant_message_text', 'tool_output_preview', 'thinking_text', 'new_content_field', 'conversation_summary', 'diff', 'url', 'path'];
const input = Object.fromEntries([...dropped, 'model', 'prompt_length'].map((k) => [k, k === 'prompt_length' ? 42 : k === 'model' ? 'm-1' : 'SECRET-TEXT']));
const out = scrub(input);
assert.deepEqual(Object.keys(out).sort(), ['model', 'prompt_length']);
assert.ok(!JSON.stringify(out).includes('SECRET-TEXT'));
assert.deepEqual(scrub({}), {});

const res = scrubRes({ 'service.name': 'claude-code', 'os.type': 'darwin', 'host.name': 'my-laptop', 'user.email': 'x@example.com', 'process.command_args': 'secret' });
assert.deepEqual(Object.keys(res).sort(), ['os.type', 'service.name']);

// no allowlisted key looks like a text or identity carrier
const okNames = ['tool_name', 'tool_name_safe', 'command_name', 'gen_ai.operation.name', 'gen_ai.provider.name', 'event.name'];
for (const k of ATTR_ALLOW) assert.ok(!/^(user\.|organization|email|account)|(^|[._])(text|content|body|message|path|cwd|command|url|email|name)$/.test(k) || okNames.includes(k), `${k} looks like a content key`);
// values of string-valued keys: a short token only; any other string is capped
const vals = scrub({ error_type: 'rate_limit', 'error.type': 'bad value with spaces', error_class: 'x'.repeat(65), classifier_verdict: 'ok', stop_reason: 'end_turn', type: 'a/b', trigger: 'auto', model: 'm'.repeat(201), tool_name: 'Bash' });
assert.deepEqual(Object.keys(vals).sort(), ['classifier_verdict', 'error_type', 'stop_reason', 'tool_name', 'trigger'], JSON.stringify(vals));
assert.equal(scrub({ input_tokens: 5, success: true }).input_tokens, 5, 'numbers and booleans pass');

// coverage: every attribute key the code reads is on the allowlist (a key read but not allowed would be silently dropped and the feature would go blank)
const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const NOT_ATTRS = new Set(['time', 'startsWith', 'status', 'paired', 'commits', 'findIndex', 'slice', 'shift', 'length', 'cat', 'files', 'share', 'backfill.']);  // variables called a/attrs that are not OTel attribute bags
const missing = new Map();
const need = (k, f) => { if (!ATTR_ALLOW.has(k) && !RES_ALLOW.has(k) && !NOT_ATTRS.has(k)) missing.set(k, f); };
for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.mjs'))) {
  const text = fs.readFileSync(path.join(src, f), 'utf8');
  for (const m of text.matchAll(/(?<![A-Za-z0-9_$.])(?:attrs|a|at|[a-z]+\.attrs)\??\.\??\[?['"]?([A-Za-z_][A-Za-z0-9_.]*)['"]?\]?/g)) need(m[1], f);
  for (const m of text.matchAll(/\.res\??\.?\[?['"]([A-Za-z_][A-Za-z0-9_.]*)['"]/g)) need(m[1], f);
}
const keep = /const KEEP = new Set\(\[([^\]]*)\]/.exec(fs.readFileSync(path.join(src, 'score.mjs'), 'utf8'))?.[1] || '';
assert.ok(keep.includes('session.id'), 'found the KEEP list in score.mjs');
for (const m of keep.matchAll(/'([^']+)'/g)) need(m[1], 'score.mjs KEEP');
assert.deepEqual([...missing.entries()], [], 'attribute keys read by the code but missing from the allowlist (src/privacy.mjs)');

// the verify file: one fixed shape, nothing else. A line with any other key, a wrong version, an unknown kind or an id that is not a plain token is ignored by the reader.
import { parseVerifyLine, verifyLine } from '../src/verify.mjs';
assert.deepEqual(parseVerifyLine(verifyLine('toolu_01AbC', 'test')), { id: 'toolu_01AbC', kind: 'test' });
assert.deepEqual(Object.keys(JSON.parse(verifyLine('toolu_01AbC', 'build'))), ['tool_use_id', 'v', 'kind'], 'the written line has exactly these keys');
for (const bad of [{ tool_use_id: 'a', v: 1, kind: 'test', command: 'npm test' }, { tool_use_id: 'a', v: 2, kind: 'test' }, { tool_use_id: 'a', v: 1, kind: 'lint' }, { tool_use_id: 'a b', v: 1, kind: 'test' }, { tool_use_id: 'npm test --token=SECRET', v: 1, kind: 'test' }, { tool_use_id: 'a', v: 1 }])
  assert.equal(parseVerifyLine(JSON.stringify(bad)), null, JSON.stringify(bad));
assert.equal(parseVerifyLine('not json'), null);
console.log('ok (privacy)');
