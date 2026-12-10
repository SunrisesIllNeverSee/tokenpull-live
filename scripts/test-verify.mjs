// Verify flag: the classifier, the hook (run for real, in a throwaway data folder), the setup option, and time to green (src/mttg.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyKind } from '../src/verify.mjs';
import { mttg, walk, readVerify } from '../src/mttg.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// --- classifier
const yes = { 'cd app && npm test': 'test', 'pytest -q': 'test', 'npx tsc --noEmit': 'typecheck', 'pnpm run build': 'build', 'yarn test --watch=false': 'test', 'bun run test:unit': 'test', 'npm run typecheck': 'typecheck',
  'npx vitest run': 'test', 'bunx jest': 'test', 'npx playwright test': 'test', 'python -m pytest tests/': 'test', 'python3 -m pytest': 'test', 'vitest': 'test', 'node --test': 'test',
  'make test': 'test', 'make build': 'build', 'make check': 'test', 'cargo test': 'test', 'cargo build --release': 'build', 'cargo check': 'typecheck', 'go test ./...': 'test', 'go vet ./...': 'typecheck',
  'go build ./...': 'build', 'mvn test': 'test', './gradlew test': 'test', 'CI=1 npm test': 'test', 'cd x; ls || npm run build': 'build', 'pnpm -r test': 'test', 'npm --prefix x test': 'test', 'pnpm --filter web run build': 'build', 'pnpm --filter=web run build': 'build', 'cargo +nightly test': 'test', 'make -C sub test': 'test', '(cd app && npm test)': 'test', 'npm test # run it': 'test', 'npm test # && more': 'test', 'echo $(date) && npm test': 'test', 'npm test 2>&1': 'test', 'cd a && npm test &>/dev/null': 'test', 'npm test\n': 'test', 'npm run build && npm test': 'test',
  'cd "my dir" && npm test': 'test' };
for (const [c, k] of Object.entries(yes)) assert.equal(verifyKind(c), k, c);
const no = ['npm test | tail -5', 'npm test || true', 'npm test; echo done', 'npm test && echo done', 'npm test | tee out.log', 'npm test 2>&1 | tail', 'npm test &', 'npm test;', 'npm test\necho hi', '# npm test', 'echo $(npm test)', 'echo `npm test`', '$(npm test', 'FOO=$(npm test) true', 'npm -r', 'pnpm --filter', 'ls', 'cd x', 'npm install', 'echo test', 'npm run dev', 'npm run lint', 'git commit -m "npm test"', 'echo "a && npm test"', "echo 'x; pytest'", 'cat <<EOF\nnpm test\nEOF', 'echo "unclosed && npm test',
  'grep -r pytest .', 'make', 'cargo run', 'go run main.go', 'npx prettier .', 'python script.py', '', '   ', 'npm', 'node app.js', 'cd a && cd b'];
for (const c of no) assert.equal(verifyKind(c), null, JSON.stringify(c));
assert.equal(verifyKind(null), null); assert.equal(verifyKind(42), null); assert.equal(verifyKind('npm test ' + 'x'.repeat(30000)), null, 'oversize is a doubt');

// --- the hook, run as Claude Code runs it: JSON on stdin, exit 0, one line only on a match
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-test-'));
const data = path.join(tmp, 'data');
const hook = (payload, raw) => spawnSync(process.execPath, [path.join(root, 'src/hooks/verify-flag.mjs')], { input: raw ?? JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: data } });
const SECRET = 'sk-live-SECRETVALUE-9f8e7d6c';
let r = hook({ tool_name: 'Bash', tool_use_id: 'toolu_01A', tool_input: { command: `cd app && API_KEY=${SECRET} npm test -- --token ${SECRET}` } });
assert.equal(r.status, 0); assert.equal(r.stdout, ''); assert.equal(r.stderr, '');
r = hook({ tool_name: 'Bash', tool_use_id: 'toolu_02B', tool_input: { command: `echo ${SECRET} && ls` } }); assert.equal(r.status, 0);
r = hook({ tool_name: 'Bash', tool_use_id: 'toolu_03C', tool_input: { command: 'npm install' } }); assert.equal(r.status, 0);
r = hook({ tool_name: 'Read', tool_use_id: 'toolu_04D', tool_input: { command: 'npm test' } }); assert.equal(r.status, 0, 'only the Bash tool');
r = hook({ tool_name: 'Bash', tool_input: { command: 'npm test' } }); assert.equal(r.status, 0, 'no id, nothing written');
r = hook({ tool_name: 'Bash', tool_use_id: 'bad id; rm', tool_input: { command: 'npm test' } }); assert.equal(r.status, 0, 'an id that is not a plain token is a doubt');
r = hook(null, 'not json {'); assert.equal(r.status, 0, 'garbage input still exits 0');
r = hook(null, ''); assert.equal(r.status, 0, 'empty input still exits 0');
r = hook({ tool_name: 'Bash', tool_use_id: 'toolu_05E', tool_input: { command: 'pytest -q' } }); assert.equal(r.status, 0);
const lines = fs.readFileSync(path.join(data, 'verify.jsonl'), 'utf8').trim().split('\n');
assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ tool_use_id: 'toolu_01A', v: 1, kind: 'test' }, { tool_use_id: 'toolu_05E', v: 1, kind: 'test' }]);
assert.equal(fs.statSync(data).mode & 0o777, 0o700, 'data folder is private'); assert.equal(fs.statSync(path.join(data, 'verify.jsonl')).mode & 0o777, 0o600, 'verify file is private');
const before1 = fs.readFileSync(path.join(data, 'verify.jsonl'), 'utf8');
r = hook({ tool_name: 'Bash', tool_use_id: 'toolu_06F', tool_input: { command: 'npm test', pad: 'x'.repeat(300000) } }); assert.equal(r.status, 0);
r = hook({ tool_name: 'Bash', tool_use_id: 'toolu_07G', tool_input: { command: 'npm test | tail -5' } }); assert.equal(r.status, 0);
assert.equal(fs.readFileSync(path.join(data, 'verify.jsonl'), 'utf8'), before1, 'stdin over 256 KB and a piped run write nothing');
// the secret and the command text are in no file anywhere under the throwaway HOME
const walkFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkFiles(path.join(d, e.name)) : [path.join(d, e.name)]));
for (const f of walkFiles(tmp)) { const t = fs.readFileSync(f, 'utf8'); assert.ok(!t.includes(SECRET) && !t.includes('npm test') && !t.includes('API_KEY'), `command text found in ${f}`); }
assert.deepEqual([...readVerify(path.join(data, 'verify.jsonl'))], [['toolu_01A', 'test'], ['toolu_05E', 'test']]);

// --- setup --verify-hook, in a throwaway HOME (the real settings file is never touched)
const cli = path.join(root, 'src/cli.mjs'), settings = path.join(tmp, '.claude/settings.json');
const run = (...a) => spawnSync(process.execPath, [cli, ...a], { env: { ...process.env, HOME: tmp, SIGRANK_OTEL_PORT: '', SIGRANK_OTEL_DATA_DIR: '' }, encoding: 'utf8' });
fs.mkdirSync(path.dirname(settings), { recursive: true });
const other = { matcher: 'Edit', hooks: [{ type: 'command', command: 'echo other' }] };
fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [other] } }));
const before = fs.readFileSync(settings, 'utf8');
// a settings file whose hooks are not the usual shape is refused, not rewritten
fs.writeFileSync(settings, JSON.stringify({ hooks: [1, 2] })); let o = spawnSync(process.execPath, [cli, 'setup', '--verify-hook'], { env: { ...process.env, HOME: tmp, SIGRANK_OTEL_PORT: '', SIGRANK_OTEL_DATA_DIR: '' }, encoding: 'utf8' });
assert.equal(o.status, 2); assert.match(o.stderr, /not in the usual shape/); assert.equal(fs.readFileSync(settings, 'utf8'), JSON.stringify({ hooks: [1, 2] }));
fs.writeFileSync(settings, before);
o = run('setup', '--dry-run', '--verify-hook'); assert.equal(o.status, 0, o.stderr); assert.match(o.stdout, /PreToolUse hook for Bash/);
assert.equal(fs.readFileSync(settings, 'utf8'), before, 'dry run changes nothing');
o = run('setup', '--dry-run'); assert.doesNotMatch(o.stdout, /PreToolUse/, 'the hook is opt-in');
o = run('uninstall', '--hook'); assert.equal(o.status, 0, o.stderr); assert.match(o.stdout, /No verify hook to remove/);
// a real write needs the autostart branch; the settings merge itself is covered through the hook helpers by driving setup with the platform's autostart skipped (HOME is not the real home)
// settings.json is a symlink: the link survives, the target is rewritten with mode 0600, no temp file is left behind
const realSettings = path.join(tmp, 'dotfiles/settings.json'); fs.mkdirSync(path.dirname(realSettings)); fs.copyFileSync(settings, realSettings); fs.rmSync(settings); fs.symlinkSync(realSettings, settings);
o = run('setup', '--verify-hook'); assert.equal(o.status, 0, o.stderr);
assert.ok(fs.lstatSync(settings).isSymbolicLink(), 'the symlink is kept'); assert.equal(fs.statSync(realSettings).mode & 0o777, 0o600);
assert.deepEqual(fs.readdirSync(path.dirname(realSettings)).filter((f) => f.includes('.tmp')), [], 'no temp file left'); assert.deepEqual(fs.readdirSync(path.dirname(settings)).filter((f) => f.includes('.tmp')), []);
let s = JSON.parse(fs.readFileSync(settings, 'utf8'));
// ordering: the hook file it points at exists (the app copy came first), and the data folder is pinned in config.json for Claude Code
const hookPath = /"([^"]+verify-flag\.mjs)"/.exec(s.hooks.PreToolUse[1].hooks[0].command)[1];
assert.ok(fs.existsSync(hookPath), 'the registered hook file exists'); assert.ok(fs.existsSync(path.join(path.dirname(hookPath), 'verify-flag-main.mjs')));
assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, '.config/sigrank-otel/config.json'), 'utf8')).dataDir, path.join(tmp, '.local/share/sigrank-otel'));
// doctor notices a missing hook file
const stash = hookPath + '.moved'; fs.renameSync(hookPath, stash);
o = run('doctor'); assert.match(o.stdout, /FAIL Verify hook registered[^\n]*file exists/); fs.renameSync(stash, hookPath);
o = run('doctor'); assert.match(o.stdout, /OK\s+Verify hook registered/);
// uninstall without --hook says it is still there; a foreign verify-flag.mjs entry is not ours
o = run('uninstall'); assert.match(o.stdout, /verify hook is still registered/);
const foreign = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node /opt/other-tool/verify-flag.mjs' }] };

assert.equal(s.hooks.PreToolUse.length, 2); assert.deepEqual(s.hooks.PreToolUse[0], other);
assert.equal(s.hooks.PreToolUse[1].matcher, 'Bash'); assert.match(s.hooks.PreToolUse[1].hooks[0].command, /verify-flag\.mjs"$/);
run('setup', '--verify-hook'); s = JSON.parse(fs.readFileSync(settings, 'utf8')); assert.equal(s.hooks.PreToolUse.length, 2, 'running setup twice adds one hook');
s.hooks.PreToolUse.push(foreign, { matcher: 'Empty', hooks: [] }); fs.writeFileSync(realSettings, JSON.stringify(s));
o = run('uninstall', '--hook'); assert.match(o.stdout, /Verify hook removed/);
s = JSON.parse(fs.readFileSync(settings, 'utf8')); assert.deepEqual(s.hooks.PreToolUse, [other, foreign, { matcher: 'Empty', hooks: [] }], 'only our hook is removed; a foreign one and an already-empty group stay');
// uninstall --env takes the hook too
run('setup', '--verify-hook'); o = run('uninstall', '--env'); assert.match(o.stdout, /Verify hook removed/);
// refusal: an unstable path is a clear no
import { hookPathStable } from '../src/verify.mjs';
assert.equal(hookPathStable({ platform: 'darwin', inNpxCache: true, isClone: false }), true, 'the app copy is stable on macOS and Linux');
assert.equal(hookPathStable({ platform: 'win32', inNpxCache: true, isClone: true }), false); assert.equal(hookPathStable({ platform: 'win32', inNpxCache: false, isClone: false }), false); assert.equal(hookPathStable({ platform: 'win32', inNpxCache: false, isClone: true }), true);

fs.rmSync(tmp, { recursive: true, force: true });

// --- time to green
const T0 = 1_700_000_000_000;
const row = (id, sid, tMin, ok, tool = 'Bash') => ({ name: 'claude_code.tool_result', time: String(BigInt(T0 + tMin * 60000) * 1000000n), attrs: { tool_name: tool, tool_use_id: id, 'session.id': sid, success: ok } });
const vmap = (ids) => new Map(ids.map((i) => [i, 'test']));
// empty and no verify data
assert.equal(mttg([], new Map()).status, 'no-data'); assert.equal(mttg([row('a', 's', 0, true)], new Map()).runs, 0);
assert.equal(mttg([], vmap(['a'])).status, 'no-results'); assert.equal(mttg([row('x', 's', 0, true)], vmap(['a'])).status, 'no-results', 'a result with no flag is not a verify run');
// all green
let m = mttg([row('a', 's', 0, true), row('b', 's', 5, 'true')], vmap(['a', 'b']));
assert.equal(m.runs, 2); assert.equal(m.firstPassGreen, 1); assert.equal(m.mttgMs.mean, null); assert.equal(m.resolved, 0); assert.equal(m.unresolved, 0);
// red -> green: first red at 0, next green at 10 min; a second red at 2 does not restart the clock
m = mttg([row('a', 's', 0, false), row('b', 's', 2, false), row('c', 's', 10, true)], vmap(['a', 'b', 'c']));
assert.equal(m.red, 2); assert.equal(m.green, 1); assert.equal(m.resolved, 1); assert.equal(m.mttgMs.mean, 10 * 60000); assert.equal(m.mttgMs.median, 10 * 60000); assert.equal(m.firstPassGreen, 0);
// two recoveries (10 and 20 minutes) plus a first-pass green: mean 15, median 15; first pass 1 of 5
m = mttg([row('a', 's', 0, true), row('b', 's', 1, false), row('c', 's', 11, true), row('d', 's', 12, false), row('e', 's', 32, true)], vmap(['a', 'b', 'c', 'd', 'e']));
assert.equal(m.runs, 5); assert.equal(m.mttgMs.mean, 15 * 60000); assert.equal(m.mttgMs.median, 15 * 60000); assert.equal(m.firstPassGreen, 1 / 5);
// unresolved red
m = mttg([row('a', 's', 0, true), row('b', 's', 1, false)], vmap(['a', 'b']));
assert.equal(m.unresolved, 1); assert.equal(m.resolved, 0); assert.equal(m.mttgMs.median, null); assert.equal(m.sessions[0].unresolved, true);
// sessions stay separate, rows out of order are sorted, duplicates and non-Bash rows are ignored, the window cuts by time
m = mttg([row('b', 's1', 10, true), row('a', 's1', 0, false), row('a', 's1', 0, false), row('c', 's2', 0, true), row('d', 's2', 1, true, 'Read')], vmap(['a', 'b', 'c', 'd']));
assert.equal(m.runs, 3); assert.equal(m.sessionCount, 2); assert.equal(m.sessions.find((x) => x.sid === 's1').mttgMs.median, 10 * 60000);
m = mttg([row('a', 's', 0, false), row('b', 's', 10, true)], vmap(['a', 'b']), { sinceMs: T0 + 5 * 60000 });
assert.equal(m.runs, 1); assert.equal(m.resolved, 1, 'a red before the window pairs with a green inside it'); assert.equal(m.mttgMs.median, 10 * 60000); assert.equal(m.firstPassGreen, 0, 'that green was not first pass');
m = mttg([row('a', 's', 0, false), row('b', 's', 10, true)], vmap(['a', 'b']), { sinceMs: T0 + 20 * 60000 }); assert.equal(m.status, 'no-results', 'both runs ended before the window');
m = mttg([row('a', 's', 0, false), row('b', 's', 10, true), row('c', 's', 30, false)], vmap(['a', 'b', 'c']), { sinceMs: T0 + 20 * 60000 }); assert.equal(m.runs, 1); assert.equal(m.resolved, 0); assert.equal(m.unresolved, 1);
assert.deepEqual(walk([]), { runs: 0, green: 0, red: 0, firstPass: 0, recoveries: [], unresolved: false });
// bad time values never throw; the row is skipped
const odd = [{ name: 'claude_code.tool_result', time: 'abc', attrs: { tool_name: 'Bash', tool_use_id: 'a', 'session.id': 's', success: true } },
  { name: 'claude_code.tool_result', time: '1.5e9', attrs: { tool_name: 'Bash', tool_use_id: 'b', 'session.id': 's', success: true } },
  { name: 'claude_code.tool_result', attrs: { tool_name: 'Bash', tool_use_id: 'c', 'session.id': 's', success: true } },
  { name: 'claude_code.tool_result', time: '', attrs: { tool_name: 'Bash', tool_use_id: 'd', 'session.id': 's', success: true, 'event.timestamp': new Date(T0).toISOString() } },
  row('e', 's', 1, true)];
m = mttg(odd, vmap(['a', 'b', 'c', 'd', 'e'])); assert.equal(m.runs, 2, 'only the rows with a readable time count (event.timestamp is the fallback)');
assert.equal(mttg([odd[0], odd[2]], vmap(['a', 'c'])).status, 'no-results');
// retention: lines whose result is gone are dropped, the newest are kept, and the rewrite is a plain file
import { pruneVerify } from '../src/mttg.mjs';
const pv = path.join(os.tmpdir(), `pv-${process.pid}.jsonl`);
fs.writeFileSync(pv, ['old1', 'live1', 'old2', 'new1'].map((i) => JSON.stringify({ tool_use_id: i, v: 1, kind: 'test' })).join('\n') + '\nnot a verify line\n');
assert.equal(pruneVerify(pv, new Set(['live1']), 1), 3);
assert.deepEqual(fs.readFileSync(pv, 'utf8').trim().split('\n'), [JSON.stringify({ tool_use_id: 'live1', v: 1, kind: 'test' }), 'not a verify line']);
fs.rmSync(pv);
// the page card exists, is labelled, and says what it does not compute; the API stays out of /api/pillars
const html = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8'), recv = fs.readFileSync(path.join(root, 'src/receiver.mjs'), 'utf8'), pil = fs.readFileSync(path.join(root, 'src/pillars.mjs'), 'utf8');
assert.ok(html.includes('Time to green') && html.includes('not a SigRank metric') && html.includes('Edit survival has its own card') && html.includes('setup --verify-hook'));
assert.match(recv, /'\/api\/verify'/); assert.ok(!/verify|mttg/i.test(pil), 'pillars do not read verify data');
console.log('ok (verify)');
