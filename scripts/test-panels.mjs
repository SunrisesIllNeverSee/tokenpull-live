// Artifact page panels: "What leaves this laptop" and Turns are in the page, say what the code does, and turns show a dash when not computable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeMasker } from '../src/mask.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '../src/dashboard.html'), 'utf8');
const recv = fs.readFileSync(path.join(here, '../src/receiver.mjs'), 'utf8');
const extras = fs.readFileSync(path.join(here, '../src/extras.mjs'), 'utf8');

// the card exists and names each group
for (const s of ['What leaves this laptop', 'Never leaves', 'Public page', 'On Submit', 'Share card', 'Snapshot', 'Board tab']) assert.ok(html.includes(s), s);
// facts the card states, checked against the code they come from
assert.match(recv, /createServer/); assert.match(recv, /listen\(port, '127\.0\.0\.1'/, 'the receiver listens on loopback only');
assert.match(recv, /read-only outside localhost/); assert.match(recv, /u\.pathname === '\/api\/config'\)\)/, 'config is refused off localhost');
assert.match(recv, /if \(!isLocal\(req\)\) return json\(res, 403, \{ error: 'local only' \}\)/, 'the ledger is local only');
assert.match(recv, /isLocal\(req\) \? body : maskProjects\(body\)/, 'project names are aliased off this machine');
assert.match(extras, /dry_run/); assert.match(extras, /allowSubmit/);
assert.match(extras, /Logged \(not typed\) input: typed input stays local-only/);
const { alias } = makeMasker(Buffer.alloc(16));
assert.match(alias('my-repo'), /^project [0-9a-f]{4}$/); assert.ok(!alias('my-repo').includes('my-repo'));
// the page's own claim about stored data is still there, unchanged
assert.ok(html.includes('Only counts are kept: no file contents, no prompts.'));
// text fields are dropped by the receiver's allowlist (src/privacy.mjs): tested in test-privacy.mjs, and through the real write path in test-ingest.mjs
// turns card: dashes, not zeros, and the tooltip says what is counted
assert.ok(html.includes("const T = P.turns || {}") && html.includes("tr = (v, d = 0) => (v == null ? '—'"));
assert.ok(html.includes('Not counted: tool results, subagent messages'));
// the page script parses (a redeclared name would leave the page stuck on "connecting")
for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(m[1]), 'dashboard script has a syntax error');
// session aliases and compactions: the card says what the code does, and every off-machine response is scrubbed
assert.ok(html.includes('s-3fa2c1d9e7b4') && html.includes('Session ids never leave'), 'the public page line names the session alias');
assert.match(recv, /guardResponse\(res, scrubIds\)/, 'every textual response off this machine is scrubbed of uuids');
assert.match(recv, /resolveAlias\(u\.searchParams\.get\('id'\)\)/, 'sessions are looked up by alias off this machine');
assert.ok(html.includes('const compactCard') && html.includes("pg('reported', null, CTIP)"), 'compactions card is tagged reported');
assert.ok(html.includes('typical share of context dropped') && html.includes('compacted 4+ times') && html.includes("x.compacted == null ? '—'"), 'compactions show dashes, not zeros, for unknowns');
console.log('ok (panels)');
