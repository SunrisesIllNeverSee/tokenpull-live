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

// head tags: description plus matching OG/Twitter tags, and the owner's title wording
const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
const meta = (re) => head.match(re)?.[1];
const desc = meta(/<meta name="description" content="([^"]+)"/);
assert.ok(desc && desc.length > 60 && desc.length <= 200, 'meta description present and a sensible length');
assert.equal(meta(/<meta property="og:description" content="([^"]+)"/), desc, 'og:description matches');
assert.equal(meta(/<meta name="twitter:description" content="([^"]+)"/), desc, 'twitter:description matches');
const ttl = meta(/<title>([^<]+)<\/title>/);
assert.ok(/^Tokenpull Live.* by SigRank$/.test(ttl), 'title keeps "Tokenpull Live … by SigRank"');
assert.equal(meta(/<meta property="og:title" content="([^"]+)"/), ttl); assert.equal(meta(/<meta name="twitter:title" content="([^"]+)"/), ttl);
assert.ok(head.includes('property="og:type"') && head.includes('name="twitter:card"'));
// the description and the How it works block claim no more than privacy.mjs and the README
const howAt = html.indexOf('id="how"');
assert.ok(howAt >= 0, 'How it works block present');
const howEnd = html.indexOf('</ol>', howAt);
assert.ok(howEnd > howAt, 'How it works block has a closing list');
for (const t of [desc, html.slice(howAt, howEnd)]) assert.ok(!/git-local|shadow|share your/i.test(t), 'no git-shadow or sharing claims');
assert.ok(html.includes('How it works') && html.includes('loopback only (127.0.0.1)') && html.includes('allowSubmit'));
// empty state names what to run and what will appear
assert.ok(html.includes('npx github:SunrisesIllNeverSee/tokenpull-live setup') && html.includes('this page fills with your Υ Yield and SNR'));
console.log('ok head tags, how it works, empty state');

// plain-English subtitles and tooltips on every card, and the health badges
const cc = html.match(/const CARD_COPY = \{([\s\S]*?)\n\};/)[1];
const SAME = 'Your telemetry stays in a local file. Nothing is sent unless you open the Board (a read-only query) or turn on Submit.';
for (const id of ['board', 'readout', 'ship', 'tools', 'feed', 'setup', 'waiting', 'how']) {
  const m = cc.match(new RegExp(`\\n  ${id}: \\['((?:[^'\\\\]|\\\\.)+)', '((?:[^'\\\\]|\\\\.)+)'\\]`));  // tolerates escaped apostrophes
  assert.ok(m && m[1].length > 20 && m[2].length > 40, `card ${id} has a subtitle and a tooltip`);
  assert.ok(html.includes(`data-sub="${id}"`), `card ${id} has a subtitle slot`);
  if (['board', 'setup', 'waiting', 'how'].includes(id)) assert.ok(m[2].includes(SAME), `card ${id} uses the one privacy wording`);
}
for (const id of ['readout', 'ship', 'tools', 'feed', 'setup', 'waiting', 'how']) assert.ok(html.includes(`data-card="${id}"`), `card ${id} has a tooltip anchor`);
assert.ok(!html.includes('Nothing leaves this machine'), 'no conflicting privacy claim');
assert.ok(html.includes('Υ Yield') && html.includes('Class is a volume tier'), 'canon names kept in card copy');
// badge logic: the HEALTH block is self-contained, so run it as written
const block = html.slice(html.indexOf('// HEALTH-BEGIN'), html.indexOf('// HEALTH-END'));
const H = new Function(`${block}; return { BADGE_LABELS, BADGE_TIPS, CACHE_OPTIMAL_MIN, CACHE_COLD_MAX, TOOL_MIN_CALLS, TOOL_FAIL_MIN, TOOL_STREAK_MIN, SHIP_HIGH_MIN, streakHealth, streakBadge, cacheHealth, toolHealth, shipHealth, cacheBadge, toolsBadge, shipBadge };`)();
assert.deepEqual(Object.values(H.BADGE_LABELS), ['Optimal', 'Cold cache', 'Thrashing', 'High ship rate', 'Failing streak']);
const has = (h, k) => h.includes(`>${H.BADGE_LABELS[k]}</span>`);
// cache: Optimal / Cold cache / none, and no badge without a denominator
assert.equal(H.cacheHealth(0.82, 100), 'optimal'); assert.equal(H.cacheHealth(H.CACHE_OPTIMAL_MIN, 100), 'optimal'); assert.equal(H.cacheHealth(0.6, 100), null);
assert.equal(H.cacheHealth(H.CACHE_COLD_MAX, 100), null); assert.equal(H.cacheHealth(0.39, 100), 'coldCache'); assert.equal(H.cacheHealth(0, 100), 'coldCache');
assert.equal(H.cacheHealth(0, 0), null, 'no traffic: not Cold cache'); assert.equal(H.cacheHealth(undefined, 100), null); assert.equal(H.cacheHealth(null, 100), null); assert.equal(H.cacheHealth(NaN, 100), null);
assert.ok(has(H.cacheBadge({ hitRate: 0.9, input: 10 }, { cacheRead: 90, cacheWrite: 0 }), 'optimal'));
assert.ok(has(H.cacheBadge({ hitRate: 0.1, input: 90 }, { cacheRead: 10, cacheWrite: 0 }), 'coldCache'));
assert.equal(H.cacheBadge({ hitRate: 0, input: 0 }, { cacheRead: 0, cacheWrite: 0 }), '', 'empty window: no badge');
assert.equal(H.cacheBadge(null, { cacheRead: 5 }), '', 'no board row: no badge');
// tools: minimum sample, rejects not counted as failures
assert.equal(H.toolHealth(6, 2), null, 'under the minimum sample: no badge');
assert.equal(H.toolHealth(10, 7), 'thrashing'); assert.equal(H.toolHealth(10, 8), null); assert.equal(H.toolHealth(100, 69), 'thrashing'); assert.equal(H.toolHealth(100, 71), null);
assert.equal(H.toolHealth(0, 0), null); assert.equal(H.toolHealth(10, 11), null, 'ok above calls is bad data: no badge');
assert.equal(H.toolHealth(10, 7, 3), null, 'three rejects out of three non-ok: no failures left'); assert.equal(H.toolHealth(10, 5, 2), 'thrashing', 'failures beyond the rejects still count');
assert.equal(H.toolHealth(10, 7, 99), null, 'rejects above failures never go negative');
assert.ok(has(H.toolsBadge([{ calls: 6, ok: 3, reject: 0 }, { calls: 6, ok: 2, reject: 0 }]), 'thrashing'));
assert.equal(H.toolsBadge([{ calls: 12, ok: 8, reject: 4 }]), '', 'user rejections do not make Thrashing');
assert.equal(H.toolsBadge([]), '', 'no tools: no badge'); assert.equal(H.toolsBadge([{ calls: 4, ok: 0, reject: 0 }]), '', 'small sample: no badge');
assert.ok(H.BADGE_TIPS.thrashing.includes('Many tool calls failed in this window') && !/retr/i.test(H.BADGE_TIPS.thrashing), 'tooltip claims no retries');
// per-tool failing streak: threshold is the named constant, and the server count already skips rejected calls
assert.equal(H.streakHealth(H.TOOL_STREAK_MIN - 1), null); assert.equal(H.streakHealth(H.TOOL_STREAK_MIN), 'failStreak'); assert.equal(H.streakHealth(undefined), null); assert.equal(H.streakHealth(NaN), null);
assert.ok(has(H.streakBadge({ failStreak: H.TOOL_STREAK_MIN }), 'failStreak') && H.streakBadge({ failStreak: H.TOOL_STREAK_MIN }).includes(`${H.TOOL_STREAK_MIN} in a row`));
assert.ok(H.streakBadge({ failStreak: 1234 }, (n) => n.toLocaleString('en-US')).includes('1,234 in a row'), 'tooltip count goes through the formatter');
assert.equal(H.streakBadge({ failStreak: 1 }), ''); assert.equal(H.streakBadge({}), '', 'older server without the count: no badge'); assert.equal(H.streakBadge(null), '');
assert.ok(html.includes('${streakBadge(x, fmt)}'), 'wired into the Tools rows');
// ship: same window only, prefer Claude co-authored, never above 100%
assert.equal(H.shipHealth(50, 100), 'highShip'); assert.equal(H.shipHealth(49, 100), null); assert.equal(H.shipHealth(10, 0), null); assert.equal(H.shipHealth(0, 100), null); assert.equal(H.shipHealth(undefined, 100), null);
const gp = (o) => ({ status: 'ready', same: true, added: 80, claude: { commits: 0, added: 0 }, ...o });
assert.ok(has(H.shipBadge(gp(), { added: 100 }, false), 'highShip'));
assert.equal(H.shipBadge(gp({ same: false }), { added: 100 }, false), '', 'gp.same false: no badge');
assert.equal(H.shipBadge(gp({ status: 'pending' }), { added: 100 }, false), '', 'git not ready: no badge');
assert.equal(H.shipBadge(gp(), { added: 100 }, true), '', 'reported counters unknown: no badge');
assert.equal(H.shipBadge(gp(), { added: 0 }, false), '', 'no reported lines: no badge');
assert.equal(H.shipBadge(null, { added: 100 }, false), '');
assert.equal(H.shipBadge(gp({ claude: { commits: 2, added: 20 } }), { added: 100 }, false), '', 'co-authored lines preferred when present: 20% is not high');
assert.ok(has(H.shipBadge(gp({ added: 10, claude: { commits: 2, added: 60 } }), { added: 100 }, false), 'highShip'), 'co-authored lines preferred: 60% is high');
const big = H.shipBadge(gp({ added: 900 }), { added: 100 }, false);
assert.ok(has(big, 'highShip') && big.includes('100%') && !/\b[2-9]\d\d%|\b9\d\d%/.test(big), 'ratio above 1 is capped at 100%');
// badges are derived from fields the page already reads, and are wired into the cards
assert.ok(html.includes('${cacheBadge(b, t)}') && html.includes('${shipBadge(gp, sh, unk)}') && html.includes('${toolsBadge(ts)}'));
assert.ok(!/fetch\(['"`]\/api\/health/.test(html), 'no new endpoint for badges');
console.log('ok card copy and health badges');
