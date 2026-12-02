// Compaction tracking on synthetic transcripts: node scripts/test-compactions.mjs
// compact_boundary records are read from transcripts (src/artifact.mjs); only trigger, token counts, time and session are kept, never summary text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artifactView, compactionCounts, __test } from '../src/artifact.mjs';

const NOW = Date.now(), H = 36e5, iso = (ms) => new Date(ms).toISOString();
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', C = '33333333-3333-4333-8333-333333333333';
const SECRET = 'SECRET-SUMMARY-TEXT-4417';
const boundary = (sid, uuid, ms, trigger, pre, post) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: SECRET, timestamp: iso(ms), uuid, sessionId: sid,
  compactMetadata: { trigger, preTokens: pre, postTokens: post, preCompactDiscoveredTools: [SECRET] } });
const asst = (sid, ms, uuid) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), uuid, sessionId: sid, requestId: 'q' + uuid, message: { content: [{ type: 'text', text: 'hi' }] } });
// a user record that merely quotes the words must not count
const quote = (sid) => JSON.stringify({ type: 'user', sessionId: sid, timestamp: iso(NOW), uuid: 'qq', message: { content: 'the "subtype":"compact_boundary" string' } });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-test-'));
fs.mkdirSync(path.join(root, 'proj'));
const W = (sid, lines) => fs.writeFileSync(path.join(root, 'proj', sid + '.jsonl'), lines.join('\n') + '\n');
// A: 5 compactions (4 auto, 1 manual); B: 1 auto, one with post > pre (bad numbers, no drop share); C: none
W(A, [asst(A, NOW - 30 * H, 'a0'), boundary(A, 'u1', NOW - 20 * H, 'auto', 100000, 20000), boundary(A, 'u2', NOW - 19 * H, 'auto', 100000, 30000), boundary(A, 'u3', NOW - 18 * H, 'auto', 200000, 40000),
  boundary(A, 'u4', NOW - 17 * H, 'auto', 100000, 10000), boundary(A, 'u5', NOW - 16 * H, 'manual', 50000, 25000), quote(A)]);
W(B, [asst(B, NOW - 10 * H, 'b0'), boundary(B, 'u6', NOW - 9 * H, 'auto', 90000, 100000)]);
W(C, [asst(C, NOW - 8 * H, 'c0')]);
// a forked copy of A's first compaction lives in another file: counted once
fs.writeFileSync(path.join(root, 'proj', 'fork.jsonl'), boundary(A, 'u1', NOW - 20 * H, 'auto', 100000, 20000) + '\n');

__test.restart(); __test.root(root); await __test.scan();
const api = (ms, sid) => ({ name: 'claude_code.api_request', time: String(BigInt(ms) * 1000000n), attrs: { 'session.id': sid, output_tokens: 100, input_tokens: 10, request_id: 'r' + ms + sid, model: 'claude-opus-5-5', query_source: 'repl_main_thread' } });
const rows = [api(NOW - 25 * H, A), api(NOW - 9 * H, B), api(NOW - 8 * H, C)];
const win = { since: NOW - 40 * H, paired: NOW - 40 * H, now: NOW };
const v = artifactView(rows, win), K = v.paired.compactions;
assert.equal(K.total, 6, 'six distinct records (the forked copy is not counted twice)');
assert.equal(K.auto, 5); assert.equal(K.manual, 1);
assert.equal(K.sessions, 2); assert.equal(K.sessions4, 1, 'only A was compacted 4+ times'); assert.equal(K.max, 5);
// drops: .8 .7 .8 .9 .5 (B's record has post > pre and is left out) -> median .8
assert.equal(K.dropN, 5); assert.ok(Math.abs(K.medianDropShare - 0.8) < 1e-9);
// per-session counts for the session rows: 0 where the transcript was read and had none, null where it was not read
const cc = compactionCounts(0);
assert.equal(cc.get(A), 5); assert.equal(cc.get(B), 1); assert.equal(cc.get(C), 0); assert.equal(cc.get('44444444-4444-4444-8444-444444444444'), null);
assert.equal(compactionCounts(NOW - 18.5 * H).get(A), 3, 'counted inside the window only');
// span with no compactions after the earliest transcript is a real 0, a span before it is unknown
assert.equal(artifactView(rows, { since: NOW - 5 * H, paired: NOW - 5 * H, now: NOW }).paired.compactions.total, 0);
assert.equal(artifactView(rows, { since: NOW - 5 * H, paired: NOW - 5 * H, now: NOW }).paired.compactions.max, null);
assert.equal(artifactView(rows, { since: NOW - 90 * H, paired: NOW - 90 * H, now: NOW }).window.compactions.total, 6, 'whole window counts every transcript');
// only counts and numbers are kept: no summary text anywhere in the view
assert.ok(!JSON.stringify(v).includes(SECRET), 'summary text never kept');
// transcripts with no system records at all (an older Claude Code, say): no compactions is unknown, not a real 0
{
  const r2 = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-test2-')); fs.mkdirSync(path.join(r2, 'p'));
  fs.writeFileSync(path.join(r2, 'p', C + '.jsonl'), asst(C, NOW - 8 * H, 'c0') + '\n');
  __test.restart(); __test.root(r2); await __test.scan();
  assert.equal(artifactView(rows, { since: NOW - 5 * H, paired: NOW - 5 * H, now: NOW }).paired.compactions.total, null);
  assert.equal(compactionCounts(0).get(C), null);
  fs.rmSync(r2, { recursive: true, force: true });
}
// nothing read yet: counts are unknown
__test.restart(); assert.equal(compactionCounts(0), null);
fs.rmSync(root, { recursive: true, force: true });
console.log('ok (compactions)');
