// Receiver data added for inference (additive fields of /api/artifact): per-file edit counts, compaction timestamps, project -> git repo by working-directory path.
// Runs on a throwaway HOME with synthetic transcripts and real (empty) git repos; never reads the real ~/.claude.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'infer-test-')));
process.env.HOME = tmp;  // sessions.mjs, git.mjs and artifact.mjs read os.homedir() when imported
const { artifactView, __test } = await import('../src/artifact.mjs');
const { gitStatus, gitView, repoNameOf } = await import('../src/git.mjs');
const { makeMasker } = await import('../src/mask.mjs');

const NOW = Date.now(), H = 36e5, iso = (ms) => new Date(ms).toISOString();
const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, stdio: 'pipe' });
// a repo called "myrepo", a subfolder session inside it ("web", not the repo's name), and a linked worktree ("wt-feature")
const repo = path.join(tmp, 'code/myrepo'); fs.mkdirSync(path.join(repo, 'pkg/web'), { recursive: true });
sh(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'x\n'); sh(repo, 'add', 'a.txt'); sh(repo, 'commit', '-q', '-m', 'init');
const wt = path.join(tmp, 'code/wt-feature'); sh(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
// a second repo with the same folder name: it gets the label "myrepo #2"; a folder called "web" exists in both repos, so that project is mixed
const repo2 = path.join(tmp, 'code2/myrepo'); fs.mkdirSync(path.join(repo2, 'pkg/web'), { recursive: true }); fs.mkdirSync(path.join(repo2, 'app'));
sh(repo2, 'init', '-q'); fs.writeFileSync(path.join(repo2, 'b.txt'), 'x\n'); sh(repo2, 'add', 'b.txt'); sh(repo2, 'commit', '-q', '-m', 'init');
const web2 = path.join(repo2, 'pkg/web'), app2 = path.join(repo2, 'app');
const web = path.join(repo, 'pkg/web'), lone = path.join(tmp, 'code/not-a-repo'); fs.mkdirSync(lone);

const S1 = '11111111-1111-4111-8111-111111111111', S2 = '22222222-2222-4222-8222-222222222222', S3 = '33333333-3333-4333-8333-333333333333';
const edit = (sid, cwd, ms, id, name, input) => JSON.stringify({ type: 'assistant', sessionId: sid, cwd, timestamp: iso(ms), uuid: 'u' + id, requestId: 'q' + id, message: { content: [{ type: 'tool_use', id, name, input }] } });
const boundary = (sid, cwd, uuid, ms, pre, post) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: sid, cwd, timestamp: iso(ms), uuid, compactMetadata: { trigger: 'auto', preTokens: pre, postTokens: post } });
const proj = path.join(tmp, '.claude/projects'); fs.mkdirSync(path.join(proj, 'p'), { recursive: true });
const SECRET = '/secret/path/hot.py';
const W = (sid, lines) => fs.writeFileSync(path.join(proj, 'p', sid + '.jsonl'), lines.join('\n') + '\n');
W(S1, [  // hot.py edited 3 times and rewritten once; cold.py edited once
  edit(S1, web, NOW - 5 * H, 'e1', 'Write', { file_path: SECRET, content: 'a'.repeat(400) }),
  edit(S1, web, NOW - 4 * H, 'e2', 'Edit', { file_path: SECRET, new_string: 'b'.repeat(100) }),
  edit(S1, web, NOW - 3 * H, 'e3', 'Edit', { file_path: SECRET, new_string: 'c'.repeat(100) }),
  edit(S1, web, NOW - 2 * H, 'e4', 'Write', { file_path: SECRET, content: 'd'.repeat(400) }),
  edit(S1, web, NOW - 2 * H, 'e5', 'Edit', { file_path: '/secret/path/cold.py', new_string: 'e'.repeat(50) }),
  boundary(S1, web, 'c1', NOW - 3.5 * H, 100000, 20000), boundary(S1, web, 'c2', NOW - 1 * H, 120000, 30000)]);
W(S2, [edit(S2, wt, NOW - 2 * H, 'e6', 'Edit', { file_path: '/secret/path/wt.py', new_string: 'f'.repeat(60) })]);
const S4 = '44444444-4444-4444-8444-444444444444', S5 = '55555555-5555-4555-8555-555555555555';
W(S4, [edit(S4, app2, NOW - 2 * H, 'e8', 'Edit', { file_path: '/secret/path/app.py', new_string: 'h'.repeat(60) })]);
W(S5, [edit(S5, web2, NOW - 2 * H, 'e9', 'Edit', { file_path: '/secret/path/web2.py', new_string: 'i'.repeat(60) })]);
W(S3, [edit(S3, lone, NOW - 2 * H, 'e7', 'Edit', { file_path: '/secret/path/lone.py', new_string: 'g'.repeat(60) })]);

// the git collector resolves each session's working directory to its repo; wait for it (it never blocks a request)
const cfg = { git: { enabled: true, authors: ['t@example.com'] } };
for (let i = 0; i < 100 && !(gitStatus(cfg, NOW - 7 * 864e5, "w7").status === "ready" && repoNameOf(web) && repoNameOf(wt) && repoNameOf(app2)); i++) await new Promise((r) => setTimeout(r, 100));
const L1 = repoNameOf(web), L2 = repoNameOf(app2);
assert.deepEqual([L1, L2].sort(), ['myrepo', 'myrepo #2'], 'two repos with one folder name get distinct labels');
assert.equal(repoNameOf(wt), L1, 'a linked worktree maps to the same repo');
assert.equal(repoNameOf(web2), L2);
const gs = gitStatus(cfg, NOW - 7 * 864e5, 'w7');
assert.deepEqual(gs.repos.map((r) => r.name).sort(), ['myrepo', 'myrepo #2'], 'git rows use the same labels, so project.repo joins to them');
assert.ok(gs.repos.find((r) => r.name === L1).projects.includes('wt-feature'));
// git rows (names, project folders) never leave this machine: the off-machine view has no repos
assert.ok(!('repos' in gitView(gs, { local: false })) && 'repos' in gitView(gs, { local: true }));
assert.equal(repoNameOf(lone), null, 'a folder outside any repo has none');
assert.equal(repoNameOf(null), null);

__test.restart(); __test.root(path.join(tmp, '.claude/projects')); await __test.scan();
const api = (ms, sid) => ({ name: 'claude_code.api_request', time: String(BigInt(ms) * 1000000n), attrs: { 'session.id': sid, output_tokens: 100, input_tokens: 10, request_id: 'r' + ms + sid, model: 'claude-opus-5-5', query_source: 'repl_main_thread' } });
const rows = [api(NOW - 5 * H, S1), api(NOW - 2 * H, S2), api(NOW - 2 * H, S3), api(NOW - 2 * H, S4), api(NOW - 2 * H, S5)];
const v = artifactView(rows, { since: NOW - 7 * 864e5, paired: NOW - 7 * 864e5, now: NOW });
const P = v.paired;

// 1. per-file edit counts
const F = P.fileEdits;
assert.equal(F.distinct, 6); assert.equal(F.edited2plus, 1); assert.equal(F.maxEdits, 4); assert.equal(F.writes, 2);
assert.deepEqual(F.histogram, [{ edits: 1, files: 5 }, { edits: 4, files: 1 }]);
assert.equal(F.top[0].edits, 4); assert.equal(F.top[0].writes, 2); assert.equal(F.top[0].chars, 400 + 100 + 100 + 400); assert.equal(F.top[0].cls, 'code');
assert.equal(F.top[0].firstMs < F.top[0].lastMs, true);
assert.match(F.top[0].file, /^f-[0-9a-f]{12}$/);
assert.ok(!JSON.stringify(v).includes('/secret/path') && !JSON.stringify(v).includes('hot.py'), 'file ids are opaque: no path or file name is served');
assert.deepEqual(artifactView(rows, { since: NOW - 7 * 864e5, paired: NOW - 7 * 864e5, now: NOW }).paired.fileEdits.top[0].file, F.top[0].file, 'the id is stable within a process');
assert.equal(v.window.fileEdits.distinct, 6, 'the whole-window block carries it too');

// 2. compaction timestamps
const K = P.compactions;
assert.equal(K.total, 2); assert.equal(K.events.length, 2);
assert.deepEqual(K.events.map((e) => [e.ms, e.sid, e.trigger, e.pre, e.post]), [[Date.parse(iso(NOW - 3.5 * H)), S1, 'auto', 100000, 20000], [Date.parse(iso(NOW - 1 * H)), S1, 'auto', 120000, 30000]]);
assert.deepEqual(artifactView(rows, { since: NOW - 1.5 * H, paired: NOW - 1.5 * H, now: NOW }).window.compactions.events.map((e) => e.pre), [120000], 'only events inside the window');

// 3. project -> repo by path
const byProject = Object.fromEntries(P.projects.list.map((x) => [x.project, x.repo]));
assert.equal(byProject.web, 'mixed', 'one folder name in two repos is mixed, not the first one seen');
assert.equal(byProject.app, L2, 'the path decides, and the label joins to the git row');
assert.equal(byProject['wt-feature'], L1);
assert.equal(byProject['not-a-repo'], null);
// off this machine the repo name is aliased like the project name
const { mask } = makeMasker(Buffer.alloc(16));
const masked = mask(JSON.stringify(P.projects));
assert.ok(!masked.includes('myrepo') && !masked.includes('wt-feature'), 'repo and project names are aliases off this machine');
assert.ok(masked.includes('mixed'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('ok (inference data)');
