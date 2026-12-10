// Edit survival: hashing, the persisted shape, retention math, the accept/reject join, windows, the hook run for real, file permissions,
// and an end to end run (hook -> temp data folder -> receiver on an OS-picked port -> /api/survival). Never the live data folder, never ports 4318/4319.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fileHash, lineHash, sessionHash, linesOf, signalLines, lowSignal, diffLines, lineageRecord, lineageSkip, parseLineageLine, readLineage, pruneLineage, loadLineageSalt, SESSION_RE, HASH_RE, ENTRY_RE } from '../src/lineage.mjs';
import { survival, walkFile, decisionsOf } from '../src/survival.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const SALT = Buffer.alloc(32, 9), SALT2 = Buffer.alloc(32, 8);

// --- hashing: stable, salted, truncated, trimmed, blank lines skipped
assert.match(fileHash(SALT, '/a/b.js'), HASH_RE); assert.equal(fileHash(SALT, '/a/b.js'), fileHash(SALT, '/a/../a/b.js'), 'the absolute path is normalised');
assert.notEqual(fileHash(SALT, '/a/b.js'), fileHash(SALT2, '/a/b.js'), 'a different salt gives a different hash');
assert.notEqual(fileHash(SALT, 'x'), lineHash(SALT, 'x'), 'file and line hashes are domain separated');
assert.match(sessionHash(SALT, 'AbC-1'), SESSION_RE); assert.equal(sessionHash(SALT, 'AbC-1'), sessionHash(SALT, 'abc-1'));
assert.deepEqual(linesOf('  first line \n\n\t\n second line\r\n'), ['first line', 'second line']); assert.deepEqual(linesOf(null), []);
// low-signal lines are left out: shorter than 4 once trimmed, or no letter or digit
for (const l of ['}', '});', 'end', ');', '// ---', '  ]  ', '{}']) assert.ok(lowSignal(l.trim()), l);
for (const l of ['else {', 'else if', 'return x;', 'import a', '1234']) assert.ok(!lowSignal(l), l);
assert.deepEqual(linesOf('function go() {\n  return value;\n}\n});\n\n'), ['function go() {', 'return value;'], 'closers never enter lineage');
assert.deepEqual(signalLines('alpha one\n}\nbeta two\ngamma three'), [{ l: 'alpha one', prev: '' }, { l: 'beta two', prev: 'alpha one' }, { l: 'gamma three', prev: 'beta two' }], 'context is the nearest earlier non-trivial line');
assert.equal(lineHash(SALT, linesOf('  x = 1;  ')[0]), lineHash(SALT, 'x = 1;'));
assert.deepEqual(diffLines('aaaa\nbbbb\ncccc', 'aaaa\nBBBB\ncccc'), { added: [{ l: 'BBBB', prev: 'aaaa' }], removed: [{ l: 'bbbb', prev: 'aaaa' }] }, 'a kept line is neither added nor removed');
assert.deepEqual(diffLines('xxxx\nxxxx', 'xxxx'), { added: [], removed: [{ l: 'xxxx', prev: '' }] }, 'cancellation is one for one');

// --- the record: exact shape, per tool
const F0 = fileHash(SALT, '/f0');
const baseIn = { tool_use_id: 'toolu_01', session_id: 'sess-1', tool_response: {} }, CREATE = { type: 'create', originalFile: null };
let rec = lineageRecord({ ...baseIn, tool_name: 'Edit', tool_input: { file_path: '/p/f.js', old_string: 'one one\ntwo two', new_string: 'one one\nthree three\n\n four four ' } }, SALT, 1000);
assert.deepEqual(Object.keys(rec).sort(), ['added', 'file', 'removed', 'session', 'tool_use_id', 'ts', 'v']);
assert.equal(rec.v, 1); assert.equal(rec.ts, 1000); assert.equal(rec.file, fileHash(SALT, '/p/f.js')); assert.equal(rec.session, sessionHash(SALT, 'sess-1'));
assert.equal(rec.added.length, 2); assert.equal(rec.removed.length, 1); for (const e of [...rec.added, ...rec.removed]) assert.match(e, ENTRY_RE);
assert.ok(rec.added[0].startsWith(lineHash(SALT, 'three three') + ':'), 'a line with an earlier non-trivial line carries a context hash'); assert.ok(rec.removed[0].startsWith(lineHash(SALT, 'two two') + ':'));
assert.deepEqual(parseLineageLine(JSON.stringify(rec)), rec);
rec = lineageRecord({ ...baseIn, tool_name: 'Write', tool_input: { file_path: '/p/n.js', content: 'abcd\nefgh\n' }, tool_response: CREATE }, SALT); assert.equal(rec.added.length, 2); assert.equal(rec.removed.length, 0, 'a new file only adds');
rec = lineageRecord({ ...baseIn, tool_name: 'Write', tool_input: { file_path: '/p/n.js', content: 'abcd\n' }, tool_response: { originalFile: '' } }, SALT); assert.equal(rec.added.length, 1, 'an empty previous file is all additions');
rec = lineageRecord({ ...baseIn, tool_name: 'Write', tool_input: { file_path: '/p/n.js', content: 'abcd\ncdef\n' }, tool_response: { type: 'update', originalFile: 'abcd\nbcde\n' } }, SALT);
assert.deepEqual([rec.added.length, rec.removed.length], [1, 1], 'an overwrite is diffed against the previous content when Claude Code reports it');
rec = lineageRecord({ ...baseIn, tool_name: 'MultiEdit', tool_input: { file_path: '/p/m.js', edits: [{ old_string: 'aaaa', new_string: 'bbbb' }, { old_string: 'cccc', new_string: 'dddd\neeee' }] } }, SALT);
assert.deepEqual([rec.added.length, rec.removed.length], [3, 2]);
// each pair is diffed on its own: a later pair taking out what an earlier pair put in is an addition and a removal, not a cancellation
rec = lineageRecord({ ...baseIn, tool_name: 'MultiEdit', tool_input: { file_path: '/p/m.js', edits: [{ old_string: 'keepline one', new_string: 'keepline one\nnewline two' }, { old_string: 'newline two', new_string: '' }] } }, SALT);
assert.deepEqual([rec.added.length, rec.removed.length], [1, 1], 'MultiEdit pairs are not merged before the diff');
// replace_all counts the old_string once
rec = lineageRecord({ ...baseIn, tool_name: 'Edit', tool_input: { file_path: '/p/m.js', old_string: 'oldname', new_string: 'newname', replace_all: true } }, SALT); assert.deepEqual([rec.added.length, rec.removed.length], [1, 1]);
// a Write with no prior content known is not measured; so is an edit with too many lines; neither carries hashes
for (const [inp, why] of [[{ ...baseIn, tool_name: 'Write', tool_input: { file_path: '/p/w.js', content: 'abcd efgh' } }, 'unknown_prior'], [{ ...baseIn, tool_name: 'Write', tool_input: { file_path: '/p/w.js', content: 'abcd efgh' }, tool_response: { type: 'update' } }, 'unknown_prior'], [{ ...baseIn, tool_name: 'Write', tool_input: { file_path: '/p/w.js', content: 'abcd efgh' }, tool_response: { originalFile: 7 } }, 'unknown_prior'], [{ ...baseIn, tool_name: 'Edit', tool_input: { file_path: '/p/w.js', new_string: Array.from({ length: 20001 }, (_, i) => 'line ' + i).join('\n') } }, 'too_large']]) {
  const k = lineageRecord(inp, SALT, 5); assert.deepEqual(k, { v: 1, tool_use_id: 'toolu_01', session: sessionHash(SALT, 'sess-1'), ts: 5, skipped: why }); assert.deepEqual(parseLineageLine(JSON.stringify(k)), k);
}
assert.deepEqual(lineageSkip('t', 's', 'too_large', SALT, 9), { v: 1, tool_use_id: 't', session: sessionHash(SALT, 's'), ts: 9, skipped: 'too_large' });
for (const bad of [{ ...lineageSkip('t', 's', 'too_large', SALT, 9), skipped: 'because' }, { ...lineageSkip('t', 's', 'too_large', SALT, 9), file: F0 }, { ...lineageSkip('t', 's', 'too_large', SALT, 9), added: [] }]) assert.equal(parseLineageLine(JSON.stringify(bad)), null);
for (const bad of [null, {}, { ...baseIn, tool_name: 'Bash', tool_input: { file_path: '/x', new_string: 'a' } }, { ...baseIn, tool_name: 'Edit', tool_input: { file_path: '/x' } },
  { ...baseIn, tool_name: 'Edit', tool_input: { new_string: 'a' } }, { ...baseIn, tool_use_id: 'bad id', tool_name: 'Edit', tool_input: { file_path: '/x', new_string: 'a' } }, { ...baseIn, session_id: '', tool_name: 'Edit', tool_input: { file_path: '/x', new_string: 'a' } },
  { ...baseIn, tool_name: 'Edit', tool_input: { file_path: '/x', old_string: 'a', new_string: 'a' } }, { ...baseIn, tool_name: 'Edit', tool_input: { file_path: '/x', old_string: 'a', new_string: 'b' }, tool_response: { is_error: true } },
  { ...baseIn, tool_name: 'MultiEdit', tool_input: { file_path: '/x', edits: [] } }])
  assert.equal(lineageRecord(bad, SALT), null, JSON.stringify(bad).slice(0, 80));
for (const bad of [{ ...rec, path: '/x' }, { ...rec, v: 2 }, { ...rec, added: ['not a hash'] }, { ...rec, file: '/etc/passwd' }, { ...rec, session: 'real-session-id' }, { ...rec, ts: 'x' }, { ...rec, tool_use_id: 'a b' }, { v: 1 }])
  assert.equal(parseLineageLine(JSON.stringify(bad)), null, JSON.stringify(bad).slice(0, 80)); assert.equal(parseLineageLine('not json'), null);

// --- retention math (walkFile): kept, rewritten, removed; FIFO; preexisting lines ignored; windows
const H = (s) => lineHash(SALT, s);
const R = (ts, added, removed = []) => ({ ts, added: added.map(H), removed: removed.map(H) });
assert.deepEqual(walkFile([R(1, ['a', 'b', 'c'])]), { kept: 3, rewritten: 0, removed: 0, lines: 3, additions: 1 });
assert.deepEqual(walkFile([R(1, ['a', 'b', 'c']), R(2, ['b2'], ['b']), R(3, [], ['c'])]), { kept: 2, rewritten: 1, removed: 1, lines: 4, additions: 2 }, 'b rewritten, c removed, a and b2 kept');
assert.deepEqual(walkFile([R(1, ['a']), R(2, [], ['zzz'])]), { kept: 1, rewritten: 0, removed: 0, lines: 1, additions: 1 }, 'removing a line this session never added changes nothing');
assert.deepEqual(walkFile([R(1, ['x']), R(2, ['x']), R(3, [], ['x'])]), { kept: 1, rewritten: 0, removed: 1, lines: 2, additions: 2 }, 'one removal takes one copy, oldest first');
assert.deepEqual(walkFile([R(1, ['a']), R(2, ['b']), R(3, ['c'], ['a'])], 2), { kept: 2, rewritten: 0, removed: 0, lines: 2, additions: 2 }, 'a removal of a line added before the window is not counted against the window');
assert.deepEqual(walkFile([R(1, ['a']), R(5, [], ['a'])], 3), { kept: 0, rewritten: 0, removed: 0, lines: 0, additions: 0 }, 'nothing added inside the window');
assert.deepEqual(walkFile([R(1, ['a']), R(5, [], ['a'])], 0), { kept: 0, rewritten: 0, removed: 1, lines: 1, additions: 1 });
assert.deepEqual(walkFile([R(1, ['a']), R(5, ['q'], ['a'])]), { kept: 1, rewritten: 1, removed: 0, lines: 2, additions: 2 });

// --- survival(): sessions and files stay separate, the accept/reject join, windows, empty states, verification beside and not inside
const rr = (id, session, file, ts, added, removed = []) => ({ v: 1, tool_use_id: id, session, ts, file, added: added.map(H), removed: removed.map(H) });
const F1 = fileHash(SALT, '/f1'), F2 = fileHash(SALT, '/f2'), S1 = sessionHash(SALT, 's1'), S2 = sessionHash(SALT, 's2');
const rowDec = (id, decision) => ({ name: 'claude_code.tool_decision', attrs: { tool_use_id: id, decision } });
assert.equal(survival([], []).status, 'no-data'); assert.equal(survival(null, []).survival, null);
let sv = survival([rr('t1', S1, F1, 1000, ['a', 'b']), rr('t2', S1, F1, 2000, [], ['a']), rr('t3', S1, F2, 2500, [], ['b'])], []);
assert.equal(sv.status, 'ready'); assert.equal(sv.lines, 2); assert.equal(sv.kept, 1); assert.equal(sv.removed, 1); assert.equal(sv.survival, 0.5, 'a removal in another file does not touch this one');
sv = survival([rr('t1', S1, F1, 1000, ['a']), rr('t2', S2, F1, 2000, [], ['a'])], []); assert.equal(sv.survival, 1, 'another session does not remove this session\'s lines'); assert.equal(sv.sessionCount, 1);
// reject excluded: both its additions and its removals are ignored; an accepted id and an id with no decision row count
const recs = [rr('ok', S1, F1, 1000, ['a', 'b']), rr('no', S1, F1, 2000, ['x'], ['a']), rr('none', S1, F1, 3000, ['y'])];
sv = survival(recs, [rowDec('ok', 'accept'), rowDec('no', 'reject')]);
assert.equal(sv.lines, 3); assert.equal(sv.kept, 3); assert.equal(sv.rejectedExcluded, 1); assert.equal(sv.survival, 1);
assert.equal(decisionsOf([rowDec('a', 'reject'), rowDec('a', 'accept'), { name: 'other', attrs: { tool_use_id: 'z', decision: 'reject' } }]).get('a'), 'accept', 'the last decision wins; other events are ignored');
assert.equal(decisionsOf({ named: () => [rowDec('q', 'reject')] }).get('q'), 'reject', 'works on the row store');
sv = survival([rr('d', S1, F1, 1, ['a']), rr('d', S1, F1, 2, ['b'])], []); assert.equal(sv.lines, 1, 'the first record per tool call wins');
// window
const wrecs = [rr('t1', S1, F1, 1000, ['a']), rr('t2', S1, F1, 5000, ['b'], ['a'])];
sv = survival(wrecs, [], { sinceMs: 3000 }); assert.equal(sv.lines, 1); assert.equal(sv.kept, 1); assert.equal(sv.survival, 1, 'only additions made in the window count; a removal of an older line is not charged to it');
sv = survival(wrecs, [], { sinceMs: 9000 }); assert.equal(sv.status, 'no-results'); assert.equal(sv.survival, null);
// verification: next to survival, never inside it
const verify = { status: 'ready', runs: 4, green: 3, red: 1, firstPassGreen: 0.5, mttgMs: { median: 60000, mean: 60000 }, sessions: [{ sid: 's1', runs: 4, green: 3, red: 1, firstPassGreen: 0.5, mttgMs: { median: 60000 } }] };
const a = survival(recs, [], {}), b = survival(recs, [], { verify, sessionKey: (id) => sessionHash(SALT, id) });
assert.equal(a.survival, b.survival); assert.equal(a.kept, b.kept); assert.equal(a.verify, null);
assert.deepEqual(b.verify, { status: 'ready', runs: 4, green: 3, red: 1, firstPassGreen: 0.5, mttgMedianMs: 60000 }); assert.equal(b.sessions[0].verify.runs, 4, 'per-session verify is matched through the lineage session hash');
assert.equal(survival(recs, [], { verify: { ...verify, green: 0, red: 4, firstPassGreen: 0 } }).survival, a.survival, 'red tests do not move survival');

// --- the hook, run as Claude Code runs it, in a throwaway HOME and data folder
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'survival-test-')), data = path.join(tmp, 'data');
const hook = (payload, raw) => spawnSync(process.execPath, [path.join(root, 'src/hooks/edit-lineage.mjs')], { input: raw ?? JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: data } });
const hookVerify = (payload) => spawnSync(process.execPath, [path.join(root, 'src/hooks/verify-flag.mjs')], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: data } });
const SID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', FILE = '/Users/someone/secret-project/src/payroll.js';
const SECRET = 'SECRET_LINE_TEXT_9f8e7d', SECRET2 = 'TOPSECRET_API_KEY_123';
const ev = (id, tool_name, tool_input, tool_response = {}) => ({ hook_event_name: 'PostToolUse', session_id: SID, transcript_path: '/x/y.jsonl', cwd: '/Users/someone/secret-project', tool_name, tool_use_id: id, tool_input, tool_response });
let r = hook(ev('toolu_e1', 'Write', { file_path: FILE, content: `alpha\nbeta ${SECRET}\ngamma\n` }, { type: 'create', originalFile: null })); assert.equal(r.status, 0); assert.equal(r.stdout, ''); assert.equal(r.stderr, '');
r = hook(ev('toolu_e2', 'Edit', { file_path: FILE, old_string: `beta ${SECRET}`, new_string: `beta2 ${SECRET2}` })); assert.equal(r.status, 0);
r = hook(ev('toolu_e3', 'Edit', { file_path: FILE, old_string: 'a', new_string: 'rejected-addition' })); assert.equal(r.status, 0);
r = hook(ev('toolu_e4', 'MultiEdit', { file_path: FILE, edits: [{ old_string: 'gamma', new_string: '' }] })); assert.equal(r.status, 0);
r = hook(ev('toolu_e5', 'Read', { file_path: FILE })); assert.equal(r.status, 0, 'only Edit, Write and MultiEdit');
r = hook(ev('toolu_e6', 'Edit', { file_path: FILE, old_string: 'x', new_string: 'y' }, { is_error: true })); assert.equal(r.status, 0, 'a failed call writes nothing');
r = hook(null, 'not json {'); assert.equal(r.status, 0, 'garbage input still exits 0'); r = hook(null, ''); assert.equal(r.status, 0, 'empty input still exits 0');
r = hook(ev('toolu_e7', 'Edit', { file_path: FILE, new_string: Array.from({ length: 20001 }, (_, i) => 'line number ' + i).join('\n') })); assert.equal(r.status, 0);  // too many lines: a skip record
r = hook(ev('toolu_e10', 'Write', { file_path: FILE, content: 'overwritten content here\n' })); assert.equal(r.status, 0);  // no prior content reported: a skip record
r = hook(ev('toolu_e12', 'Write', { file_path: FILE, content: 'x'.repeat(5 * 1024 * 1024) + '\nsecond line here' }, { type: 'create', originalFile: null })); assert.equal(r.status, 0);  // 5 MB, over the old 2 MB cap, now measured
r = hook(ev('toolu_e11', 'Write', { file_path: FILE, content: 'y'.repeat(33 * 1024 * 1024) }, { type: 'create', originalFile: null })); assert.equal(r.status, 0);  // over the 32 MB cap: a skip record from the ids at the edges
r = hook({ tool_use_id: 'toolu_e13', session_id: SID, padding: 'z'.repeat(33 * 1024 * 1024) }); assert.equal(r.status, 0);  // over the cap and not an edit: nothing
// a data folder that cannot be written is swallowed, never a failure
fs.writeFileSync(path.join(tmp, 'file-not-dir'), 'x'); r = spawnSync(process.execPath, [path.join(root, 'src/hooks/edit-lineage.mjs')], { input: JSON.stringify(ev('toolu_e9', 'Edit', { file_path: FILE, new_string: 'q' })), encoding: 'utf8', env: { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: path.join(tmp, 'file-not-dir/x') } }); assert.equal(r.status, 0, 'unwritable folder: still exit 0');

const lf = path.join(data, 'lineage.jsonl'), sf = path.join(data, 'lineage.salt');
const stored = fs.readFileSync(lf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.deepEqual(stored.map((x) => x.tool_use_id), ['toolu_e1', 'toolu_e2', 'toolu_e3', 'toolu_e4', 'toolu_e7', 'toolu_e10', 'toolu_e12', 'toolu_e11']);
for (const x of stored) assert.deepEqual(Object.keys(x).sort(), x.skipped ? ['session', 'skipped', 'tool_use_id', 'ts', 'v'] : ['added', 'file', 'removed', 'session', 'tool_use_id', 'ts', 'v']);
assert.deepEqual(stored.filter((x) => x.skipped).map((x) => [x.tool_use_id, x.skipped]), [['toolu_e7', 'too_large'], ['toolu_e10', 'unknown_prior'], ['toolu_e11', 'too_large']]);
assert.equal(stored.find((x) => x.tool_use_id === 'toolu_e12').added.length, 2, 'a 5 MB write is measured');
// permissions: folder 0700, files 0600; the alias salt is not used and not created by the hook
assert.equal(fs.statSync(data).mode & 0o777, 0o700, 'data folder is private'); assert.equal(fs.statSync(lf).mode & 0o777, 0o600); assert.equal(fs.statSync(sf).mode & 0o777, 0o600);
assert.ok(!fs.existsSync(path.join(data, 'alias.salt')), 'the hook never touches alias.salt');
// the salt is stable across runs and is what the hashes use
const salt = loadLineageSalt(sf, { create: false }); assert.ok(salt && salt.length === 32); assert.equal(stored[0].file, fileHash(salt, FILE)); assert.equal(stored[0].session, sessionHash(salt, SID));
assert.ok(stored[0].added[1].startsWith(lineHash(salt, `beta ${SECRET}`) + ':'), 'the line hash is of the trimmed line text, followed by the context hash'); assert.equal(stored[0].added[0], lineHash(salt, 'alpha'), 'the first line has no context');
// no path, secret or content string in any file under the throwaway HOME (the salt file is hex)
const walkFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkFiles(path.join(d, e.name)) : [path.join(d, e.name)]));
for (const f of walkFiles(data)) { const t = fs.readFileSync(f, 'utf8'); for (const bad of [SECRET, SECRET2, 'payroll', 'secret-project', '/Users/someone', SID, 'alpha', 'gamma', 'beta']) assert.ok(!t.includes(bad), `${bad} found in ${f}`); }
assert.equal(readLineage(lf).length, 8);
// retention: whole (session, file) groups older than the cutoff go; a group still being edited keeps its history; skips go on their own time; malformed lines go; mode stays 0600
const J = (x) => JSON.stringify(x), F3 = fileHash(SALT, '/f3'), pf = path.join(tmp, 'prune.jsonl');
const skipRec = (id, ts) => ({ v: 1, tool_use_id: id, session: S1, ts, skipped: 'too_large' });
fs.writeFileSync(pf, [rr('o1', S1, F1, 100, ['aaaa']), rr('o2', S1, F2, 200, ['bbbb']), rr('n2', S1, F2, 9000, [], ['bbbb']), rr('o3', S2, F3, 300, ['cccc']), skipRec('so', 50), skipRec('sn', 9000), 'garbage line', J({ v: 1, extra: 1 })].map((x) => (typeof x === 'string' ? x : J(x))).join('\n') + '\n', { mode: 0o600 });
assert.equal(pruneLineage(pf, 5000), 5, 'old group F1, old group F3, old skip and two malformed lines go');
assert.deepEqual(readLineage(pf).map((x) => x.tool_use_id), ['o2', 'n2', 'sn'], 'o2 stays although it is old: its group has a newer edit, so the later removal still finds its addition');
assert.equal(fs.statSync(pf).mode & 0o777, 0o600); assert.equal(pruneLineage(pf, 5000), 0); assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')), [], 'no temp file left');
// a line appended while the rewrite is prepared is merged in, not lost
fs.writeFileSync(pf, [rr('x1', S1, F1, 100, ['aaaa']), rr('x2', S1, F2, 9000, ['bbbb'])].map(J).join('\n') + '\n', { mode: 0o600 });
assert.equal(pruneLineage(pf, 5000, { onBeforeMerge: () => fs.appendFileSync(pf, J(rr('late', S1, F2, 9500, ['cccc'])) + '\n') }), 1);
assert.deepEqual(readLineage(pf).map((x) => x.tool_use_id), ['x2', 'late'], 'the appended line survives the rename');

// --- the salt: atomic creation, repair of an empty or invalid file, never overwrites a good one
const sd = path.join(tmp, 'saltdir'), sp = path.join(sd, 'lineage.salt');
const k1 = loadLineageSalt(sp); assert.equal(k1.length, 32); assert.equal(fs.statSync(sp).mode & 0o777, 0o600); assert.equal(fs.statSync(sd).mode & 0o777, 0o700);
assert.deepEqual(loadLineageSalt(sp), k1, 'an existing salt is kept'); assert.equal(loadLineageSalt(path.join(sd, 'none.salt'), { create: false }), null, 'create: false never writes');
assert.deepEqual(fs.readdirSync(sd), ['lineage.salt'], 'no temp file left');
// racing creators: every process ends up with the same salt
const rs = path.join(tmp, 'race', 'lineage.salt');
const outs = await Promise.all(Array.from({ length: 6 }, () => new Promise((res) => { const c = spawn(process.execPath, ['--input-type=module', '-e', `import {loadLineageSalt as l} from ${JSON.stringify(path.join(root, 'src/lineage.mjs'))}; process.stdout.write(l(${JSON.stringify(rs)}).toString('hex'))`], { stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('exit', () => res(o)); })));
assert.equal(new Set(outs).size, 1, 'concurrent first runs agree on one salt'); assert.equal(outs[0].length, 64);
// an empty file (a write in progress that never finished) and a garbage file are replaced, once, atomically
for (const bad of ['', 'not hex at all\n', 'abcd\n']) { fs.writeFileSync(sp, bad, { mode: 0o600 }); const k = loadLineageSalt(sp); assert.equal(k.length, 32, JSON.stringify(bad)); assert.deepEqual(loadLineageSalt(sp), k); assert.equal(fs.statSync(sp).mode & 0o777, 0o600); }
assert.deepEqual(fs.readdirSync(sd), ['lineage.salt']);
// the folder cannot be written: null, not a throw (the hook then writes nothing and exits 0)
assert.equal(loadLineageSalt(path.join(tmp, 'file-not-dir', 'x', 'lineage.salt')), null);

// --- context: removals match additions only when line and context agree
{
  const ins = (id, text, extra = {}) => lineageRecord({ tool_name: 'Edit', tool_use_id: id, session_id: 'ctx-s', tool_input: { file_path: '/ctx/f.js', old_string: '', new_string: text, ...extra }, tool_response: {} }, SALT, Number(id.slice(1)));
  const rem = (id, o, n) => lineageRecord({ tool_name: 'Edit', tool_use_id: id, session_id: 'ctx-s', tool_input: { file_path: '/ctx/f.js', old_string: o, new_string: n }, tool_response: {} }, SALT, Number(id.slice(1)));
  const a1 = ins('t100', 'function one() {\n  return value;\n}'), a2 = ins('t200', 'function two() {\n  return value;\n}');
  assert.equal(a1.added.length, 2, 'the closing brace is not in lineage'); assert.notEqual(a1.added[1], a2.added[1], 'the same line under a different neighbour hashes differently');
  const r1 = rem('t300', 'function two() {\n  return value;', 'function two() {');
  let w = survival([a1, a2, r1], []); assert.equal(w.lines, 4); assert.equal(w.kept, 3); assert.equal(w.removed, 1);
  const r2 = rem('t400', 'function two() {\n  return value;', 'function two() {');
  w = survival([a1, a2, r1, r2], []); assert.equal(w.kept, 3, 'a second removal in the context of function two() finds nothing left: it cannot take the line under function one()');
  const r3 = rem('t500', 'function one() {\n  return value;', 'function one() {'); w = survival([a1, a2, r1, r3], []); assert.equal(w.kept, 2);
  // unrelated removals of common lines do nothing: closers are not in lineage, and a common line elsewhere has other neighbours
  const other = rem('t600', 'import something from "x";\nreturn value;', 'import something from "x";'); w = survival([a1, a2, other], []); assert.equal(w.kept, 4, 'return value; under an unrelated import is a different context');
  const closers = rem('t700', '});\n}\n]', ''); assert.equal(closers, null, 'a change that only touches low-signal lines is not recorded');
  // fallback: where one side has no context (the first line of a fragment) the plain line hash decides
  const first = ins('t800', 'return value;'); w = survival([a1, first, rem('t900', 'return value;\nzzzz two', 'zzzz two')], []); assert.equal(w.lines, 3);
  // the same retention with entries written before contexts existed (plain hashes) still works
  assert.deepEqual(walkFile([R(1, ['aaaa']), R(2, [], ['aaaa'])]), { kept: 0, rewritten: 0, removed: 1, lines: 1, additions: 1 });
}

// --- skips: counted, windowed, deduplicated, rejected ones left out, never in the numbers
{
  const sk = (id, ts, why = 'too_large') => ({ v: 1, tool_use_id: id, session: S1, ts, skipped: why });
  let z = survival([sk('s1', 1000), sk('s2', 2000, 'unknown_prior'), sk('s2', 2500), sk('s3', 3000)], [rowDec('s3', 'reject')]);
  assert.equal(z.status, 'no-results'); assert.deepEqual(z.skipped, { total: 2, tooLarge: 1, unknownPrior: 1 }); assert.equal(z.survival, null); assert.equal(z.rejectedExcluded, 1);
  z = survival([rr('t1', S1, F1, 1000, ['aaaa']), sk('s1', 1000), sk('s2', 4000)], [], { sinceMs: 2000 }); assert.deepEqual(z.skipped, { total: 1, tooLarge: 1, unknownPrior: 0 }); assert.equal(z.status, 'no-results');
  z = survival([rr('t1', S1, F1, 1000, ['aaaa']), sk('s1', 1000)], []); assert.equal(z.survival, 1); assert.equal(z.lines, 1); assert.equal(z.skipped.total, 1);
  assert.deepEqual(survival([], []).skipped, { total: 0, tooLarge: 0, unknownPrior: 0 });
}

// --- end to end: the receiver on an OS-picked port, a temp HOME and data folder
const freePort = () => new Promise((res, rej) => { const srv = net.createServer(); srv.once('error', rej); srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => res(port)); }); });
const sleep = (ms) => new Promise((rs) => setTimeout(rs, ms));
let port = 0, base = '';
const start = async () => {
  let lastErr = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    port = await freePort(); base = `http://127.0.0.1:${port}`;
    assert.ok(port !== 4318 && port !== 4319);
    const env = { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: data, SIGRANK_OTEL_PORT: String(port), SIGRANK_OTEL_MCP_PATH: path.join(tmp, 'none'), SIGRANK_OTEL_CODENAME: 'test' };
    const p = spawn(process.execPath, [path.join(root, 'src/receiver.mjs'), String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; }); let died = false; p.on('exit', () => { died = true; });
    for (let i = 0; i < 100 && !died; i++) { try { await fetch(base + '/api/config'); return p; } catch { await sleep(100); } }
    lastErr = err; try { p.kill('SIGTERM'); } catch {}
  }
  throw new Error('receiver did not start: ' + lastErr);
};
const attr = (k, v) => ({ key: k, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } });
const nowNs = () => String(BigInt(Date.now()) * 1000000n);
const rec1 = (name, attrs) => ({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ logRecords: [{ timeUnixNano: nowNs(), body: { stringValue: name }, attributes: attrs }] }] }] });
const post = (b) => fetch(base + '/v1/logs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
// a verify run in the same session, flagged by the verify hook and passed
assert.equal(hookVerify({ tool_name: 'Bash', tool_use_id: 'toolu_v1', tool_input: { command: 'npm test' } }).status, 0);
const p = await start();
try {
  const get = (u, h) => fetch(base + u, { headers: h });
  // before any telemetry: lineage exists, no decision rows: every recorded edit counts
  let j = await (await get('/api/survival?days=0')).json();
  assert.equal(j.status, 'ready');
  for (const id of ['toolu_e1', 'toolu_e2', 'toolu_e3', 'toolu_e4']) await post(rec1('claude_code.tool_decision', [attr('session.id', SID), attr('tool_name', id === 'toolu_e1' ? 'Write' : 'Edit'), attr('tool_use_id', id), attr('decision', id === 'toolu_e3' ? 'reject' : 'accept')]));
  await post(rec1('claude_code.tool_result', [attr('session.id', SID), attr('tool_name', 'Bash'), attr('success', 'true'), attr('tool_use_id', 'toolu_v1'), attr('duration_ms', 5)]));
  // the cache is keyed on row count, so the new rows are seen; poll briefly for the receiver to index them
  for (let i = 0; i < 40; i++) { j = await (await get('/api/survival?days=0')).json(); if (j.rejectedExcluded === 1 && j.verify && j.verify.runs === 1) break; await sleep(250); }
  // e1 added alpha, beta, gamma (3); e2 added beta2 and rewrote beta; e3 rejected; e4 removed gamma
  // e12 (a 5 MB write, two lines) adds to the sample; the skip records are counted and kept out of the numbers
  assert.equal(j.status, 'ready'); assert.equal(j.lines, 6); assert.equal(j.additions, 3); assert.equal(j.kept, 4); assert.equal(j.rewritten, 1); assert.equal(j.removed, 1); assert.equal(j.survival, 4 / 6);
  assert.deepEqual(j.skipped, { total: 3, tooLarge: 2, unknownPrior: 1 });
  assert.equal(j.rejectedExcluded, 1, 'the rejected edit is left out'); assert.equal(j.files, 1); assert.equal(j.sessionCount, 1);
  assert.equal(j.verify.runs, 1, 'verification is reported beside survival'); assert.equal(j.verify.green, 1); assert.equal(j.verify.firstPassGreen, 1);
  assert.equal(j.sessions[0].sid, sessionHash(salt, SID)); assert.equal(j.sessions[0].verify.runs, 1, 'and per session, through the lineage session hash');
  assert.match(j.sessions[0].sid, SESSION_RE);
  const text = JSON.stringify(j); for (const bad of [SID, FILE, SECRET, 'payroll']) assert.ok(!text.includes(bad), `${bad} not in /api/survival`);
  // window parameter is accepted
  j = await (await get('/api/survival?days=1')).json(); assert.equal(j.status, 'ready');
  // loopback only: a proxied visitor is refused
  const x = await get('/api/survival?days=0', { 'x-forwarded-for': '203.0.113.7' }); assert.equal(x.status, 403);
  // the page has the card and says what it needs
  const html = await (await get('/')).text(); assert.ok(html.includes('Edit survival') && html.includes('No data yet. Edit survival is opt-in.') && html.includes('refreshSurvival'));
  // it is not part of the pillars
  const pil = fs.readFileSync(path.join(root, 'src/pillars.mjs'), 'utf8'); assert.ok(!/survival|lineage/i.test(pil), 'pillars do not read lineage data');
} finally { p.kill('SIGTERM'); await new Promise((rs) => { p.on('exit', rs); setTimeout(rs, 3000); }); }

fs.rmSync(tmp, { recursive: true, force: true });
console.log('ok (survival)');
