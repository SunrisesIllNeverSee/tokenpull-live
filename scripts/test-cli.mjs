// CLI argument checks in a throwaway HOME. `--port` must be followed by a number; a missing value or another flag is an error
// and exits before anything is read or written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-test-'));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, HOME: tmp, SIGRANK_OTEL_PORT: '' }, encoding: 'utf8' });

for (const bad of [['doctor', '--port'], ['doctor', '--port', '--dry-run'], ['doctor', '--port', 'abc'], ['doctor', '--port', '70000']]) {
  const r = run(...bad);
  assert.equal(r.status, 2, `${bad.join(' ')} should exit 2`);
  assert.match(r.stderr, /--port needs a number/);
}
assert.deepEqual(fs.readdirSync(tmp), [], 'bad --port must not write anything');
// setup --dry-run: a key the user already has with a different value is shown as old -> new; a key that is absent or equal is not
fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
fs.writeFileSync(path.join(tmp, '.claude/settings.json'), JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://user:SECRETPW@my-collector:4317/v1?token=SECRETVALUE123', OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc-with-a-very-long-old-value-here', OTEL_METRICS_EXPORTER: 'otlp', CLAUDE_CODE_ENABLE_TELEMETRY: '0' } }));
const dry = run('setup', '--dry-run');
assert.equal(dry.status, 0, dry.stderr);
assert.match(dry.stdout, /replaces OTEL_EXPORTER_OTLP_ENDPOINT: "https:\/\/my-collector[^"]*" -> "http:\/\/127\.0\.0\.1:\d+"/);
assert.match(dry.stdout, /replaces CLAUDE_CODE_ENABLE_TELEMETRY: "0" -> "1"/);
assert.doesNotMatch(dry.stdout, /SECRETVALUE123|SECRETPW|user:/, 'credentials in an old value are never printed');
assert.doesNotMatch(dry.stdout, /grpc-with-a-very-long-old-value-here/, 'long old values are cut to a short prefix');
assert.doesNotMatch(dry.stdout, /replaces OTEL_METRICS_EXPORTER/, 'an equal value is not a replacement');
assert.doesNotMatch(dry.stdout, /replaces OTEL_LOGS_EXPORTER/, 'a key the user does not have is not a replacement');
assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, '.claude/settings.json'), 'utf8')).env.CLAUDE_CODE_ENABLE_TELEMETRY, '0', 'dry run changes nothing');
fs.rmSync(tmp, { recursive: true, force: true });
console.log('cli ok');
