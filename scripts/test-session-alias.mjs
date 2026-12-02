// Session aliases: off this machine no response carries a real session id (UUID). Starts a receiver on a spare port with a temp HOME and data dir
// (never the live one), seeds sessions with real-looking UUIDs, and reads every route as localhost and as a proxied visitor.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { makeMasker, loadSalt, guardResponse, UUID_RE, ALIAS_RE } from '../src/mask.mjs';

// unit: alias shape, stability, salt dependence, scrubbing of keys and values
{
  const a = makeMasker(undefined, Buffer.alloc(32, 1)), b = makeMasker(undefined, Buffer.alloc(32, 2));
  const id = '3fa2c1d9-0000-4000-8000-000000000001';
  assert.match(a.sessionAlias(id), ALIAS_RE); assert.equal(a.sessionAlias(id), a.sessionAlias(id.toUpperCase()), 'stable');
  assert.notEqual(a.sessionAlias(id), b.sessionAlias(id), 'a different salt gives a different alias');
  const out = a.scrubIds(JSON.stringify({ [id]: 1, x: `see ${id} and ${id}` }));
  assert.ok(!UUID_RE.test(out)); UUID_RE.lastIndex = 0; assert.ok(out.includes(a.sessionAlias(id)));
  assert.ok(!a.mask('{"id":"' + id + '","project":"my-repo"}').match(/my-repo|3fa2c1d9-/), 'mask aliases projects and session ids');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'salt-test-')), 'alias.salt');
  const k1 = loadSalt(f), k2 = loadSalt(f); assert.deepEqual(k1, k2, 'the salt is kept on disk, so aliases survive a restart');
  assert.equal(fs.statSync(f).mode & 0o077, 0, 'owner-only file');
}

// unit: the response guard scrubs every body however the route set its headers. The planted id sits in text that mask() never touches (an error string, svg, markdown,
// a streamed chunk), and each route sets its headers a different way: writeHead(object) with a preset content-length, setHeader, none at all. Binary bodies pass through.
{
  const PLANT = 'dddddddd-4444-4444-8444-dddddddddddd', m = makeMasker(undefined, Buffer.alloc(32, 7)), want = m.sessionAlias(PLANT);
  const srv = http.createServer((req, res) => {
    guardResponse(res, m.scrubIds);
    const body = (t) => `${t} ${PLANT} ${t}`;
    if (req.url === '/json') { const b = JSON.stringify({ error: body('bad') }); res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) }).end(b); }
    else if (req.url === '/svg') res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(`<svg><text>${PLANT}</text></svg>`);
    else if (req.url === '/md') res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(Buffer.from(body('doc')));
    else if (req.url === '/stream') { res.writeHead(200, { 'content-type': 'application/json' }); res.write(`{"a":"${PLANT}",`); res.end(`"b":"${PLANT}"}`); }
    else if (req.url === '/set') { res.setHeader('content-type', 'text/html'); res.end(body('page')); }
    else if (req.url === '/bare') res.writeHead(200).end(body('bare'));
    else if (req.url === '/bin') res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end(Buffer.from(PLANT));
    else res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const get = async (u) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}${u}`); return r.text(); };
  for (const u of ['/json', '/svg', '/md', '/stream', '/set', '/bare']) { const t = await get(u); assert.ok(!t.includes(PLANT), `planted id gone from ${u}`); assert.ok(t.includes(want), `alias present in ${u}`); }
  assert.equal(JSON.parse(await get('/stream')).b, want, 'a streamed body stays valid json');
  assert.equal(await get('/bin'), PLANT, 'binary types are not touched');
  await new Promise((r) => srv.close(r));
}

const here = path.dirname(fileURLToPath(import.meta.url));
// HOME is a temp dir, so neither the transcript read nor the config file touches the real ones; the data dir is a temp dir too.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-test-'));
const freePort = () => new Promise((res, rej) => { const srv = net.createServer(); srv.once('error', rej); srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => res(port)); }); });
let port = 0, base = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const start = async () => {
  let lastErr = '';
  for (let attempt = 0; attempt < 4; attempt++) {  // the port is picked by the OS; if something grabs it before the receiver binds, pick another
    port = await freePort(); base = `http://127.0.0.1:${port}`;
    const env = { ...process.env, HOME: tmp, SIGRANK_OTEL_DATA_DIR: path.join(tmp, 'data'), SIGRANK_OTEL_PORT: String(port), SIGRANK_OTEL_MCP_PATH: path.join(tmp, 'none'), SIGRANK_OTEL_CODENAME: 'test' };
    const p = spawn(process.execPath, [path.join(here, '../src/receiver.mjs'), String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    let died = false; p.on('exit', () => { died = true; });
    for (let i = 0; i < 100 && !died; i++) { try { await fetch(base + '/api/config'); return p; } catch { await sleep(100); } }
    lastErr = err; try { p.kill('SIGTERM'); } catch {}
  }
  throw new Error('receiver did not start: ' + lastErr);
};
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill('SIGTERM'); });
const attr = (k, v) => ({ key: k, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } });
const nowNs = () => String(BigInt(Date.now()) * 1000000n);
const post = (b) => fetch(base + '/v1/logs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const rec = (name, attrs) => ({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ logRecords: [{ timeUnixNano: nowNs(), body: { stringValue: name }, attributes: attrs }] }] }] });
const S = ['aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', 'cccccccc-3333-4333-8333-cccccccccccc'];
const hasUuid = (t) => { UUID_RE.lastIndex = 0; return UUID_RE.test(t); };
const PROXY = { 'x-forwarded-for': '203.0.113.7' };

// a transcript of S[0] with a compaction, so the session row and the artifact page have something to read
const proj = path.join(tmp, '.claude/projects/-Users-x-demo'); fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, S[0] + '.jsonl'), [
  JSON.stringify({ type: 'assistant', timestamp: new Date(Date.now() - 3e5).toISOString(), uuid: 'a0', sessionId: S[0], message: { content: [{ type: 'text', text: 'hi' }] } }),
  JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: new Date(Date.now() - 2e5).toISOString(), uuid: 'cb-1', sessionId: S[0], compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 200 } }),
].join('\n') + '\n');

let p = await start();
try {
  for (const [i, sid] of S.entries()) {
    for (let k = 0; k < 3; k++) await post(rec('claude_code.api_request', [attr('session.id', sid), attr('model', 'claude-test-1'), attr('input_tokens', 100), attr('output_tokens', 10), attr('cache_read_tokens', 1000), attr('cache_creation_tokens', 5), attr('request_id', `r${i}${k}`), attr('query_source', 'repl_main_thread')]));
    await post(rec('claude_code.user_prompt', [attr('session.id', sid), attr('prompt_length', 20)]));
    await post(rec('claude_code.tool_result', [attr('session.id', sid), attr('tool_name', 'Read'), attr('success', 'true'), attr('tool_use_id', 'toolu_' + i), attr('duration_ms', 5)]));
  }
  // an id-shaped string in a field that is not a session id (a tool name): it must come out aliased too, not only the session.id fields
  const PLANT = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
  await post(rec('claude_code.tool_result', [attr('session.id', S[0]), attr('tool_name', 'tool-' + PLANT), attr('success', 'true'), attr('tool_use_id', 'toolu_p'), attr('duration_ms', 5)]));
  const local = (u) => fetch(base + u).then((r) => r.json());
  const L = await local('/api/sessions?days=0');
  assert.equal(L.sessions.length, 3); assert.ok(L.sessions.every((s) => S.includes(s.id)), 'on localhost the real ids stay');
  const compactedLocal = (await local('/api/sessions?days=0')).sessions;
  // the first transcript read runs in the background: wait until the row carries a count
  let row; for (let i = 0; i < 60; i++) { row = (await local('/api/sessions?days=0')).sessions.find((s) => s.id === S[0]); if (row.compacted != null) break; await sleep(250); }
  assert.equal(row.compacted, 1, 'compaction count from the transcript is in the session row');
  assert.equal(compactedLocal.find((s) => s.id === S[1]).compacted, null, 'a session whose transcript was not read is unknown, not 0');
  assert.equal((await local('/api/session?days=0&id=' + S[0])).id, S[0], 'local lookups use the real id');

  // every route, as a proxied visitor: no UUID-shaped string anywhere in the body
  const ROUTES = ['/api/sessions?days=0', '/api/sessions?days=1', '/api/summary?days=0', '/api/summary?days=1', '/api/artifact?days=0', '/api/artifact?days=1', '/api/pillars?window=all',
    '/api/sigrank?days=0', '/api/deltas', '/api/usage?days=0', '/api/git?days=7', '/api/model?days=0&name=claude-test-1', '/card.svg?days=0', '/artifact-card.svg?days=0', '/', '/dashboard',
    '/docs/artifact-measurement.md', '/api/session?days=0&id=' + S[0]];
  const bodies = {};
  for (const u of ROUTES) { const r = await fetch(base + u, { headers: PROXY }); bodies[u] = await r.text(); assert.ok(!hasUuid(bodies[u]), `no uuid in ${u} (status ${r.status})`); }
  // routes that echo a caller-supplied id-shaped string (error paths) leak nothing either
  for (const u of ['/api/session?days=0&id=' + PLANT, '/api/model?days=0&name=' + PLANT, '/api/pillars?window=' + PLANT, '/nope/' + PLANT]) { const t = await (await fetch(base + u, { headers: PROXY })).text(); assert.ok(!t.includes(PLANT), 'no echo from ' + u); }
  const { sessionAlias: salias } = makeMasker(undefined, loadSalt(path.join(tmp, 'data/alias.salt')));
  // the planted tool name is in the localhost summary (so the test proves something) and aliased in the public one
  const sumLocal = await (await fetch(base + '/api/summary?days=0')).text(), sumPub = bodies['/api/summary?days=0'];
  assert.ok(sumLocal.includes(PLANT), 'the planted id reaches the localhost response');
  assert.ok(!sumPub.includes(PLANT) && sumPub.includes(salias(PLANT)), 'and comes out as its alias off this machine');
  // the same routes read as localhost do carry the ids (so the test above proves something)
  assert.ok(hasUuid(await (await fetch(base + '/api/sessions?days=0')).text()));
  assert.ok(hasUuid(await (await fetch(base + '/api/summary?days=0')).text()), 'the live feed and session lists carry real ids on localhost');

  // public list: aliases only; click-through by alias works; a real id is not accepted off this machine
  const pub = JSON.parse(bodies['/api/sessions?days=0']), { sessionAlias } = makeMasker(undefined, loadSalt(path.join(tmp, 'data/alias.salt')));
  assert.equal(pub.sessions.length, 3); for (const s of pub.sessions) assert.match(s.id, ALIAS_RE);
  assert.deepEqual(pub.sessions.map((s) => s.id).sort(), S.map(sessionAlias).sort(), 'aliases are the keyed hash of the real ids');
  const a0 = sessionAlias(S[0]);
  const d = await (await fetch(`${base}/api/session?days=0&id=${a0}`, { headers: PROXY })).json();
  assert.equal(d.id, a0); assert.equal(d.compacted, 1); assert.ok(!hasUuid(JSON.stringify(d)));
  for (const x of [d.prev, d.next].filter(Boolean)) assert.match(x, ALIAS_RE);
  assert.equal((await fetch(`${base}/api/session?days=0&id=${S[0]}`, { headers: PROXY })).status, 404, 'a real id is not a valid lookup off this machine');
  assert.equal((await fetch(`${base}/api/session?days=0&id=s-00000000`, { headers: PROXY })).status, 404);
  // the live feed (summary.feed) carries the alias in its sid
  const feed = JSON.parse(bodies['/api/summary?days=0']).feed || [];
  assert.ok(feed.length > 0 && feed.every((f) => !f.sid || ALIAS_RE.test(f.sid)), 'live call feed sids are aliases');
  // restart: the salt is on disk, so the same session keeps the same alias and the lookup still works
  await stop(p); p = await start();
  const d2 = await (await fetch(`${base}/api/session?days=0&id=${a0}`, { headers: PROXY })).json();
  assert.equal(d2.id, a0, 'same alias after a restart, lookup works');
  console.log('ok (session alias)');
} finally { try { await stop(p); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); }
