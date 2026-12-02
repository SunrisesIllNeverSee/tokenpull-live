// Off this machine, project names (cwd folder = repo name) become stable per-process aliases: same project, same alias, no name.
// Session ids (UUIDs) become short aliases too ("s-3fa2c1d9e7b4"): HMAC of the id under a local secret salt, so an alias cannot be reversed or matched to a real id
// by anyone who does not hold the salt. The salt is kept on this computer (loadSalt) so aliases stay the same across restarts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const ALIAS_RE = /^s-[0-9a-f]{12}$/;

// Reads (or creates, owner-only) the salt file. If the file cannot be read or written the salt lives for this process only: aliases stay private, they just change on restart.
export function loadSalt(file) {
  try { const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); if (k.length >= 16) return k; } catch {}
  const k = crypto.randomBytes(32);
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, k.toString('hex') + '\n', { mode: 0o600 }); } catch {}
  return k;
}

// Makes a ServerResponse scrub every string/Buffer body it writes, whatever route produced it and however its headers were set
// (writeHead with an object is invisible to getHeader, so the content type is captured from writeHead too). Only known binary types pass through untouched.
// write() chunks are scrubbed one by one (an id split across two chunks would escape; the receiver writes each body in one piece).
const BIN = /protobuf|octet-stream|gzip|zip|image\/(?!svg)|font|video|audio|pdf/i;
export function guardResponse(res, scrub) {
  let ct = '';
  const wh = res.writeHead.bind(res), wr = res.write.bind(res), end = res.end.bind(res);
  const text = () => !BIN.test(ct || String(res.getHeader('content-type') || ''));
  const clean = (c) => ((typeof c === 'string' || Buffer.isBuffer(c)) && text() ? scrub(c.toString('utf8')) : c);
  const noLen = () => { if (!res.headersSent) res.removeHeader('content-length'); };
  res.writeHead = (code, ...a) => {
    const i = a.findIndex((x) => x && typeof x === 'object' && !Array.isArray(x));
    if (i >= 0) { const h = { ...a[i] }; for (const k of Object.keys(h)) { if (/^content-type$/i.test(k)) ct = String(h[k]); if (/^content-length$/i.test(k)) delete h[k]; } a[i] = h; }
    noLen(); return wh(code, ...a);
  };
  res.write = (c, ...rest) => { noLen(); return wr(clean(c), ...rest); };
  res.end = (c, ...rest) => { if (c != null && typeof c !== 'function') { noLen(); return end(clean(c), ...rest); } return end(c, ...rest); };
  return res;
}

export function makeMasker(key = crypto.randomBytes(16), salt = key) {
  const alias = (p) => (p === 'unknown' || p === 'mixed' ? p : 'project ' + crypto.createHmac('sha256', key).update(String(p)).digest('hex').slice(0, 4));
  const sessionAlias = (id) => 's-' + crypto.createHmac('sha256', salt).update('session:' + String(id).toLowerCase()).digest('hex').slice(0, 12);
  // Any UUID-shaped text in a response body (json, svg, text) becomes its alias. Applies to keys and values alike.
  const scrubIds = (text) => String(text).replace(UUID_RE, (m) => sessionAlias(m));
  const mask = (body) => scrubIds(JSON.stringify(JSON.parse(body), (k, v) => ((k === 'project' || k === 'repo') && typeof v === 'string' ? alias(v) : v)));
  return { alias, mask, sessionAlias, scrubIds };
}
