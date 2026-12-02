// Reconcile the stored rows with the Claude Code transcripts (what `sigrank-otel-cc reconcile` and `node src/backfill.mjs` run).
//   1. Reads every stored file (backfill.jsonl, the rotated otel-YYYY-MM.jsonl files, otel.jsonl): request ids, the first live event, the sessions telemetry saw.
//   2. Duplicates: an api_request id stored more than once keeps one row and the other lines are removed, but only from files nothing appends to (backfill.jsonl, the rotated
//      months). otel.jsonl is never rewritten (the receiver appends to it while this runs, a rename would lose rows): a copy in otel.jsonl is the one kept, and two copies
//      inside otel.jsonl stay in the file and are skipped when the row index reads it (src/db.mjs). A rewrite is abandoned if the file changed since it was read.
//   3. Gap-fill: transcript requests no stored row has (receiver downtime, sessions from before telemetry) are added to backfill.jsonl as transcript rows.
//      Prompts and tool calls are added only from before the first live event or from sessions telemetry never saw, and only if not already stored.
//      It only ever adds to backfill.jsonl: rows whose transcripts are gone from disk stay. Running it again adds nothing.
//   4. Coverage per window, before and after (src/coverage.mjs).
// Writes are skipped with apply: false. Before any write the files that change are copied to <data folder>/reconcile-backup-<time>/.
// The running receiver needs no restart: it notices the changed files within a second and re-reads them (src/db.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { isStreamingStart, newShape, addShape, estimateOutput } from './streaming-usage.mjs';
import { walkSync, requestOf, typedText, isToolingPath, utcDay, DAY } from './transcripts.mjs';
import { coverageFor, GRACE_MS } from './coverage.mjs';
import { monthFiles } from './store.mjs';

const WINDOWS = { '7d': 7, '30d': 30, '90d': 90, all: 0 };
const nano = (ms) => (BigInt(Math.round(ms)) * 1000000n).toString();
const rowMs = (r) => { try { const n = Number(BigInt(r.time || r.end || 0) / 1000000n); if (n) return n; } catch {} return Date.parse(r.attrs?.['event.timestamp'] || '') || 0; };

// One pass over the stored files (in the order the row index reads them: history, months, live file).
function scanStored(paths) {
  const st = { rows: 0, size: [], ino: [], rid: new Map(), groups: new Map(), cutoff: Infinity, liveSess: new Set(), days: new Set(), minAny: Infinity, minLive: Infinity, promptKeys: new Set(), toolKeys: new Set() };
  paths.forEach((file, fi) => {
    let buf, ino = null; try { ino = fs.statSync(file).ino; buf = fs.readFileSync(file); } catch { st.size.push(0); st.ino.push(null); return; }
    st.size.push(buf.length); st.ino.push(ino);
    let start = 0, nl;
    while ((nl = buf.indexOf(10, start)) !== -1) {
      const s0 = start, e0 = nl + 1; start = e0;
      if (nl === s0) continue;
      let r; try { r = JSON.parse(buf.toString('utf8', s0, nl)); } catch { continue; }
      if (!r || typeof r !== 'object') continue;
      st.rows++;
      const a = r.attrs && typeof r.attrs === 'object' ? r.attrs : {}, bf = !!a.backfill, ms = rowMs(r);
      if (ms) { st.days.add(utcDay(ms)); if (ms < st.minAny) st.minAny = ms; if (!bf && ms < st.minLive) st.minLive = ms; }
      if (!bf) { if (ms && ms < st.cutoff) st.cutoff = ms; if (a['session.id']) st.liveSess.add(a['session.id']); }
      else if (r.name === 'claude_code.user_prompt') st.promptKeys.add(`${a['session.id']}|${r.time}`);
      else if (r.name === 'claude_code.tool_result') st.toolKeys.add(`${a['session.id']}|${r.time}|${a.tool_name}`);
      if (r.name === 'claude_code.api_request' && a.request_id) {
        const e = { fi, s: s0, e: e0, bf, ms }, first = st.rid.get(a.request_id);
        if (!first) st.rid.set(a.request_id, e);
        else { const g = st.groups.get(a.request_id); if (g) g.push(e); else st.groups.set(a.request_id, [first, e]); }
      }
    }
  });
  return st;
}

// Transcripts: requests (id -> time) for the coverage check, and the rows to add.
function readTranscripts(roots, st, { fixStreaming, now, retentionCut }) {
  const out = { files: 0, skippedTooling: 0, noRequestId: 0, reqs: new Map(), rows: [], ss: { messages: 0, recorded: 0, estimated: 0 } };
  const seenReq = new Set(), seenPrompt = new Set(), seenTool = new Set();
  const cut = now - GRACE_MS;   // a request this new may not have reached OTel yet: left for the next run
  for (const [f, rel] of roots.filter((d) => fs.existsSync(d)).flatMap((d) => [...walkSync(d)].map((p) => [p, p.slice(d.length + 1)]))) {
    if (isToolingPath(rel)) { out.skippedTooling++; continue; }   // memory-plugin / observer sessions are not the operator's work (same list as sigrank-mcp)
    out.files++;
    const last = new Map(), shape = new Map(), prompts = [], toolUses = new Map(), mine = new Map(); let sid = null;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      sid ||= r.sessionId;
      const ms = Date.parse(r.timestamp || '');
      if (!ms || ms < retentionCut) continue;   // retention is on: older rows were dropped on purpose, do not bring them back
      const early = ms < st.cutoff || !st.liveSess.has(r.sessionId);
      if (r.type === 'user' && !r.isSidechain && early) {
        const t = typedText(r);
        if (t && !seenPrompt.has(r.uuid)) { seenPrompt.add(r.uuid); prompts.push({ ms, chars: t.length }); }
      }
      if (r.type === 'assistant' && r.message?.usage && r.message?.id) {
        const q = requestOf(r);
        if (q) { const o = mine.get(q.id); if (o === undefined || q.ms < o) mine.set(q.id, q.ms); }
        if (!r.requestId) { out.noRequestId++; continue; }   // cannot be told apart on a re-run: never added
        if (st.rid.has(r.requestId) || ms >= cut) continue;
        last.set(r.message.id, { r, ms });
        addShape(shape.get(r.message.id) || shape.set(r.message.id, newShape()).get(r.message.id), r.message.content);
        if (early) for (const b of r.message.content || []) if (b?.type === 'tool_use') toolUses.set(b.id, { ms, name: b.name });
      }
    }
    for (const [id, ms] of mine) { const o = out.reqs.get(id); if (o === undefined || ms < o) out.reqs.set(id, ms); }
    const fileSid = sid || path.basename(f, '.jsonl');
    const base = (ms) => ({ 'session.id': fileSid, 'event.timestamp': new Date(ms).toISOString(), backfill: true });
    for (const [id, { r, ms }] of last) {
      const u = r.message.usage, m = r.message.model;
      if (!m || m === '<synthetic>' || seenReq.has(id)) continue;
      seenReq.add(id);
      let o = u.output_tokens || 0, est = null;
      if (isStreamingStart(r.message.stop_reason)) {
        const e = estimateOutput(shape.get(id)); out.ss.messages++; out.ss.recorded += o; out.ss.estimated += Math.max(o, e);
        if (fixStreaming && e > o) { est = { output_tokens_logged: o }; o = e; }
      }
      out.rows.push({ kind: 'logs', name: 'claude_code.api_request', time: nano(ms), attrs: { ...base(ms), model: m, ...(est && { estimated: true, ...est }),
        input_tokens: u.input_tokens || 0, output_tokens: o, cache_read_tokens: u.cache_read_input_tokens || 0,
        cache_creation_tokens: u.cache_creation_input_tokens || 0, cost_usd: r.costUSD || 0, request_id: r.requestId,
        query_source: r.isSidechain ? 'agent:backfill' : 'repl_main_thread' } });
    }
    for (const p of prompts) if (!st.promptKeys.has(`${fileSid}|${nano(p.ms)}`)) out.rows.push({ kind: 'logs', name: 'claude_code.user_prompt', time: nano(p.ms), attrs: { ...base(p.ms), prompt_length: p.chars } });
    for (const [id, t] of toolUses) if (!seenTool.has(id) && seenTool.add(id) && !st.toolKeys.has(`${fileSid}|${nano(t.ms)}|${t.name}`)) out.rows.push({ kind: 'logs', name: 'claude_code.tool_result', time: nano(t.ms), attrs: { ...base(t.ms), tool_name: t.name, success: 'true' } });
  }
  out.rows.sort((a, b) => (BigInt(a.time) < BigInt(b.time) ? -1 : 1));
  return out;
}

// In-memory row provider for coverageFor: the stored state as scanned, optionally with the planned changes applied.
function provider(st, { add = [], removeDupes = false } = {}) {
  const days = new Set(st.days), rid = new Set(st.rid.keys()); let minAny = st.minAny; const minLive = st.minLive;
  for (const r of add) { const ms = rowMs(r); if (ms) { days.add(utcDay(ms)); if (ms < minAny) minAny = ms; } if (r.attrs?.request_id) rid.add(r.attrs.request_id); }
  return {
    span: () => ({ any: minAny, otel: minLive }),
    // copies that live only inside otel.jsonl are skipped by the index, so they are not duplicates there
    duplicateRequests: (since) => ({ count: removeDupes ? 0 : [...st.groups.values()].filter((g) => g.some((e) => e.fi !== st.ino.length - 1) && Math.max(...g.map((e) => e.ms)) >= since).length, sample: [] }),
    hasRequest: (id) => rid.has(id),
    hasRowsIn: (from) => days.has(utcDay(from)),   // coverageFor asks about whole UTC days
  };
}

function backupAndWrite(files, dataDir, stamp, work) {
  const dir = path.join(dataDir, `reconcile-backup-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dir, path.basename(f)), fs.constants.COPYFILE_FICLONE);
  work();
  return dir;
}

// Rewrite a file without the given line ranges, only if it is exactly as it was when scanned (same size and inode, checked again right before the rename).
// A file that changed is left alone and the run says so: its duplicates are removed by the next run.
export function dropRanges(file, ranges, size0, ino0) {
  const same = () => { try { const s = fs.statSync(file); return s.size === size0 && s.ino === ino0; } catch { return false; } };
  if (!same()) return false;
  const buf = fs.readFileSync(file); if (buf.length !== size0) return false;
  const parts = []; let pos = 0;
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0])) { if (s > pos) parts.push(buf.subarray(pos, s)); pos = e; }
  parts.push(buf.subarray(pos));
  const tmp = file + '.reconcile.tmp';
  fs.writeFileSync(tmp, Buffer.concat(parts));
  if (!same()) { fs.rmSync(tmp, { force: true }); return false; }
  fs.renameSync(tmp, file);
  return true;
}

export function reconcile({ out, history, roots, apply = true, fixStreaming = false, retentionDays = null, now = Date.now() }) {
  const dir = path.dirname(out);
  const paths = [history, ...monthFiles(out), out], live = paths.length - 1;
  const st = scanStored(paths);   // the stored files are read once, here; every later write checks the file has not changed since
  const retentionCut = retentionDays > 0 ? now - retentionDays * DAY : null;
  const tr = readTranscripts(roots, st, { fixStreaming, now, retentionCut: retentionCut ?? -Infinity });
  // Duplicates. A copy in otel.jsonl is the one kept (the receiver appends to that file, it is never rewritten); every copy in another file goes. Two copies inside otel.jsonl
  // stay and are skipped when the index reads the file. With no copy in otel.jsonl: keep the live OTel row over a transcript row, then the oldest.
  const drop = new Map(); let extras = 0, planned = 0, atRead = 0;
  for (const g of st.groups.values()) {
    extras += g.length - 1;
    const inLive = g.filter((e) => e.fi === live), keep = inLive.length ? inLive : [g.find((e) => !e.bf) || g[0]];
    atRead += Math.max(0, inLive.length - 1);
    for (const e of g) if (!keep.includes(e)) { (drop.get(e.fi) || drop.set(e.fi, []).get(e.fi)).push([e.s, e.e]); planned++; }
  }
  const cnt = (n) => tr.rows.filter((r) => r.name === n).length;
  const added = { rows: tr.rows.length, requests: cnt('claude_code.api_request'), prompts: cnt('claude_code.user_prompt'), tools: cnt('claude_code.tool_result') };
  const gapDays = [...new Set(tr.rows.filter((r) => r.name === 'claude_code.api_request').map((r) => utcDay(rowMs(r))))].sort();
  const tx = { ready: true, status: 'ready', reqs: tr.reqs, days: new Set([...tr.reqs.values()].map(utcDay)), earliest: null };
  for (const ms of tr.reqs.values()) if (tx.earliest == null || ms < tx.earliest) tx.earliest = ms;
  const covers = (p) => Object.fromEntries(Object.entries(WINDOWS).map(([w, d]) => [w, coverageFor(p, tx, { sinceMs: d ? now - d * DAY : 0, now, retentionMs: retentionCut })]));
  const before = covers(provider(st)), after = covers(provider(st, { add: tr.rows, removeDupes: true }));
  let backup = null, removed = 0; const aborted = [];
  if (apply && (added.rows || planned)) {
    const touched = [...(added.rows ? [history] : []), ...[...drop.keys()].map((fi) => paths[fi])];
    backup = backupAndWrite(touched, dir, new Date(now).toISOString().replace(/[:.]/g, '-'), () => {
      // removals first, against the bytes that were scanned; then the additions are appended. If this stops half way the worst case is a gap that the next run fills.
      for (const [fi, ranges] of drop) { if (dropRanges(paths[fi], ranges, st.size[fi], st.ino[fi])) removed += ranges.length; else aborted.push(path.basename(paths[fi])); }
      if (added.rows) {
        let lead = '';
        try { const fd = fs.openSync(history, 'r'), n = fs.fstatSync(fd).size; if (n) { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, n - 1); if (b[0] !== 10) lead = '\n'; } fs.closeSync(fd); } catch {}
        fs.appendFileSync(history, lead + tr.rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      }
    });
  }
  return { applied: apply && !!backup, dryRun: !apply, backup, stored: { files: paths.filter((p) => fs.existsSync(p)).length, rows: st.rows, requests: st.rid.size, cutoffMs: isFinite(st.cutoff) ? st.cutoff : null },
    transcripts: { files: tr.files, skippedTooling: tr.skippedTooling, noRequestId: tr.noRequestId, requests: tr.reqs.size },
    duplicates: { found: extras, groups: st.groups.size, planned, removed, handledAtRead: atRead, aborted }, added, gapDays, streaming: tr.ss, coverage: { before, after: apply ? after : null, ifApplied: apply ? null : after } };
}

export function formatReport(rep, { history } = {}) {
  const L = [], d = (ms) => (ms == null ? 'n/a' : new Date(ms).toISOString().slice(0, 10));
  L.push(`stored: ${rep.stored.rows} rows in ${rep.stored.files} files, ${rep.stored.requests} request ids; first live event ${rep.stored.cutoffMs ? new Date(rep.stored.cutoffMs).toISOString() : 'none'}`);
  L.push(`transcripts: ${rep.transcripts.files} files (${rep.transcripts.skippedTooling} background-tooling files skipped), ${rep.transcripts.requests} requests${rep.transcripts.noRequestId ? `, ${rep.transcripts.noRequestId} records without a request id left alone` : ''}`);
  const dp = rep.duplicates;
  L.push(`duplicates: ${dp.found} extra row${dp.found === 1 ? '' : 's'} for ${dp.groups} request id${dp.groups === 1 ? '' : 's'}; ${rep.dryRun ? `${dp.planned} would be removed` : `${dp.removed} removed`}${dp.handledAtRead ? `, ${dp.handledAtRead} inside otel.jsonl left in place (skipped when the index reads it)` : ''}${dp.aborted.length ? `; NOT rewritten because they changed during the run: ${dp.aborted.join(', ')} (run again)` : ''}`);
  L.push(`gaps: ${rep.added.requests} request${rep.added.requests === 1 ? '' : 's'} ${rep.dryRun ? 'would be filled' : 'filled'}${rep.gapDays.length ? ` on ${rep.gapDays.length} day${rep.gapDays.length === 1 ? '' : 's'} (${rep.gapDays.slice(0, 6).join(', ')}${rep.gapDays.length > 6 ? ', ...' : ''})` : ''}; ${rep.added.prompts} prompts, ${rep.added.tools} tool calls`);
  if (rep.backup) L.push(`backup of the changed files: ${rep.backup}`);
  const show = (title, cov) => {
    L.push(title);
    for (const [w, c] of Object.entries(cov)) L.push(`  ${w.padEnd(4)} ${c.complete ? 'complete' : 'INCOMPLETE'}  from ${d(c.windowStartMs)}  duplicates ${c.duplicates}  gap days ${c.gapDays.length}  missing requests ${c.missingRequests ?? 'n/a'}${c.reasons.length ? `\n         ${c.reasons.join('; ')}` : ''}`);
  };
  show('coverage now:', rep.coverage.before);
  const next = rep.coverage.after || rep.coverage.ifApplied;
  if (rep.duplicates.found || rep.added.rows) show(rep.dryRun ? 'coverage if applied:' : 'coverage after:', next);
  return L.join('\n');
}
