// SQLite row index (node:sqlite). The JSONL files stay the raw source of truth; this DB is a derived, rebuildable index.
// Each JSONL file is imported incrementally (per-file inode + byte offset + checksum of the bytes before the offset),
// so a restart only reads what was appended, and a missing/corrupt/stale DB is simply rebuilt from the files.
// Rows come back in exactly the order the old in-memory reader produced (history, month files, live file; line order
// inside a file), so every aggregation sums in the same order and its output stays byte-identical.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { slim, msOf } from './score.mjs';
import { createLedger } from './ledger.mjs';

const SCHEMA = 3;   // 3: rid column (request id of api_request rows) for duplicate and coverage checks
const SHIFT = 2 ** 38;              // one file owns ord in [rank*SHIFT, (rank+1)*SHIFT): a file may be up to 256 GB
const OUT_RANK = 4000;              // live file sorts after every month file (month rank = months since 2000-01, < 4000 until year 2333)
const MONTH = /^otel-(\d{4})-(\d{2})\.jsonl$/;
const CHUNK = 8 << 20;
const TAILN = 64;

const rankOf = (file, history, out) => {
  if (file === out) return OUT_RANK;
  if (file === history) return 0;
  const m = MONTH.exec(path.basename(file));
  return m ? (Number(m[1]) - 2000) * 12 + Number(m[2]) : null;
};

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-8192; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;`);
  db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
  const v = db.prepare(`SELECT v FROM meta WHERE k='schema'`).get();
  if (v && Number(v.v) !== SCHEMA) throw new Error('schema version mismatch');
  db.exec(`CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, ino INTEGER, off INTEGER, tail TEXT);
    CREATE TABLE IF NOT EXISTS rows(ord INTEGER PRIMARY KEY, ms INTEGER NOT NULL, sid TEXT, name TEXT, model TEXT, bf INTEGER NOT NULL, rid TEXT, j TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS rows_ms ON rows(ms, ord);
    CREATE INDEX IF NOT EXISTS rows_sid ON rows(sid, ord) WHERE sid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS rows_name ON rows(name, ord);
    CREATE INDEX IF NOT EXISTS rows_rid ON rows(rid, ms) WHERE rid IS NOT NULL;
    CREATE TABLE IF NOT EXISTS calltags(id TEXT PRIMARY KEY, ms INTEGER NOT NULL, tag TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS calltags_ms ON calltags(ms);`);
  db.prepare(`INSERT OR REPLACE INTO meta(k,v) VALUES('schema',?)`).run(String(SCHEMA));
  if (!v) { /* fresh DB */ }
  const q = db.prepare(`PRAGMA quick_check(1)`).get();
  if (Object.values(q)[0] !== 'ok') throw new Error('quick_check failed');
  return db;
}

export function openStore({ dbPath, history, out, log = () => {}, now = () => Date.now() }) {
  let db;
  let rebuilt = false;
  try { db = open(dbPath); }
  catch (e) {
    try { db?.close(); } catch {}
    for (const s of ['', '-wal', '-shm']) fs.rmSync(dbPath + s, { force: true });
    log(`[db] rebuilding index (${e.message})`);
    db = open(dbPath); rebuilt = true;
  }
  const q = {
    insert: db.prepare(`INSERT OR REPLACE INTO rows(ord,ms,sid,name,model,bf,rid,j) VALUES(?,?,?,?,?,?,?,?)`),
    getFile: db.prepare(`SELECT ino, off, tail FROM files WHERE path=?`),
    putFile: db.prepare(`INSERT OR REPLACE INTO files(path,ino,off,tail) VALUES(?,?,?,?)`),
    delRange: db.prepare(`DELETE FROM rows WHERE ord>=? AND ord<?`),
    delFile: db.prepare(`DELETE FROM files WHERE path=?`),
    allFiles: db.prepare(`SELECT path FROM files`),
    count: db.prepare(`SELECT count(*) AS n FROM rows`),
    tagPut: db.prepare(`INSERT OR REPLACE INTO calltags(id,ms,tag) VALUES(?,?,?)`),
    tagRecent: db.prepare(`SELECT id, tag FROM calltags WHERE ms >= ? ORDER BY ms DESC LIMIT ?`),
    tagPrune: db.prepare(`DELETE FROM calltags WHERE ms < ?`),
    ridInRange: db.prepare(`SELECT 1 AS x FROM rows WHERE rid = ? AND ord >= ? AND ord < ? LIMIT 1`),
    hasRid: db.prepare(`SELECT 1 AS x FROM rows WHERE rid = ? LIMIT 1`),
    hasIn: db.prepare(`SELECT 1 AS x FROM rows WHERE ms >= ? AND ms < ? LIMIT 1`),
    dupCount: db.prepare(`SELECT count(*) AS n FROM (SELECT rid FROM rows WHERE rid IS NOT NULL GROUP BY rid HAVING count(*) > 1 AND max(ms) >= ?)`),
    dupSample: db.prepare(`SELECT rid FROM rows WHERE rid IS NOT NULL GROUP BY rid HAVING count(*) > 1 AND max(ms) >= ? LIMIT 5`),
  };
  let version = 0;   // bumped whenever a file import changes the row set, so caches keyed on it never serve rows from before a rewrite
  let count = q.count.get().n;
  const ledger = createLedger(db, now);
  const stats = { imported: 0, reimported: 0 };

  const tailOf = (fd, off) => { const n = Math.min(TAILN, off); if (!n) return ''; const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, off - n); return b.toString('base64'); };

  // Bring one file up to date. Returns rows added (net of any removed by a re-import).
  function syncFile(file) {
    const rank = rankOf(file, history, out);
    if (rank == null) return 0;
    const base = rank * SHIFT, end = base + SHIFT;
    let st = null; try { st = fs.statSync(file); } catch {}
    const rec = q.getFile.get(file);
    if (!st) {
      if (!rec) return 0;
      db.exec('BEGIN'); const before = q.count.get().n; q.delRange.run(base, end); q.delFile.run(file); db.exec('COMMIT'); ledger.wipe();
      const n = q.count.get().n; const d = n - before; count = n; version++; return d;
    }
    let fd = fs.openSync(file, 'r');
    try {
      let off = 0, reset = true;
      if (rec) {
        const ino = Number(st.ino);
        if (rec.ino === ino && st.size >= rec.off && (rec.off === 0 || tailOf(fd, rec.off) === rec.tail)) { off = rec.off; reset = false; }
      }
      if (!reset && off === st.size) return 0;
      let added = 0;
      if (reset) {
        const had = !!rec; if (had) stats.reimported++;
        version++;
        db.exec('BEGIN'); const before = q.count.get().n; q.delRange.run(base, end); q.putFile.run(file, Number(st.ino), 0, ''); db.exec('COMMIT');
        if (had) ledger.wipe();   // rows left or moved: the derived day totals are rebuilt from the rows on the next close()
        added -= before - q.count.get().n;
      }
      const size = st.size; let want = CHUNK;
      while (off < size) {
        const len = Math.min(want, size - off), buf = Buffer.allocUnsafe(len);
        const got = fs.readSync(fd, buf, 0, len, off);
        if (!got) break;
        const last = buf.subarray(0, got).lastIndexOf(10);
        if (last < 0) { if (off + got >= size) break; want *= 2; continue; }   // partial tail line: wait for its newline; or one huge line: widen
        want = CHUNK;
        db.exec('BEGIN');
        try {
          let start = 0, nl;
          while ((nl = buf.indexOf(10, start)) !== -1 && nl <= last) {
            if (nl > start) {
              let r; try { r = slim(JSON.parse(buf.toString('utf8', start, nl))); } catch { r = null; }
              if (r && typeof r === 'object') {
                let ms = 0; try { ms = msOf(r); } catch {}
                const a = r.attrs && typeof r.attrs === 'object' ? r.attrs : {};
                const sid = a['session.id'] ? String(a['session.id']) : null, model = a.model ? String(a.model) : null;
                const rid = r.name === 'claude_code.api_request' && a.request_id ? String(a.request_id) : null;
                if (rid && q.ridInRange.get(rid, base, end)) { start = nl + 1; continue; }   // the same request twice in one file (a race at the receiver): the first row counts, the repeat is skipped
                ledger.noteRow(ms);
                q.insert.run(base + off + start, ms, sid, r.name == null ? null : String(r.name), model, a.backfill ? 1 : 0, rid, JSON.stringify(r));
                added++;
              }
            }
            start = nl + 1;
          }
          off += last + 1;
          q.putFile.run(file, Number(st.ino), off, tailOf(fd, off));
          ledger.flushDirty();
          db.exec('COMMIT');
        } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      }
      stats.imported += added;
      count += added;
      if (added) version++;
      return added;
    } finally { fs.closeSync(fd); }
  }

  const monthPaths = () => { try { return fs.readdirSync(path.dirname(out)).filter((f) => MONTH.test(f)).sort().map((f) => path.join(path.dirname(out), f)); } catch { return []; } };
  const known = () => [history, ...monthPaths(), out];

  // Sync every data file; drop rows of files that no longer exist.
  function syncAll() {
    let n = 0;
    const live = new Set(known());
    for (const { path: p } of q.allFiles.all()) if (!live.has(p)) n += syncFile(p);
    for (const f of live) n += syncFile(f);
    return n;
  }
  let lastCheck = -Infinity;
  const refresh = (force = false) => {   // cheap stat pass, at most once per second (performance.now: immune to a frozen test clock)
    const t = performance.now();
    if (!force && t - lastCheck < 1000) return 0;
    lastCheck = t; return syncAll();
  };

  const parse = (s) => JSON.parse(s);
  function* iter(sql, params = []) {
    const it = db.prepare(sql).iterate(...params);
    for (const row of it) yield parse(row.j);
  }
  function* iterEv(sql, params = []) {
    for (const row of db.prepare(sql).iterate(...params)) yield [row.ms, parse(row.j)];
  }
  const view = (where, params) => ({ [Symbol.iterator]: () => iter(`SELECT j FROM rows WHERE ${where} ORDER BY ord`, params) });

  // The row set consumers iterate (also usable like an array for .length and for-of).
  const rows = {
    ledger,
    get length() { return count; },
    get version() { return version; },
    [Symbol.iterator]: () => iter(`SELECT j FROM rows ORDER BY ord`),
    // rows with ms >= sinceMs, in file order. The IN-subquery keeps the plan on the ms index + rowid lookups (no sorter holding row bodies).
    since: (sinceMs) => (sinceMs > 0 ? { [Symbol.iterator]: () => iter(`SELECT j FROM rows WHERE ord IN (SELECT ord FROM rows WHERE ms >= ?) ORDER BY ord`, [sinceMs]) } : rows),
    // [ms, row] pairs ordered by (ms, file order) for rows with a usable time; minMs null = every nonzero ms (history), else ms >= minMs and nonzero (model view).
    byTime: (minMs = null) => ({ [Symbol.iterator]: () => (minMs == null
      ? iterEv(`SELECT ms, j FROM rows INDEXED BY rows_ms WHERE ms IS NOT 0 ORDER BY ms, ord`)
      : iterEv(`SELECT ms, j FROM rows INDEXED BY rows_ms WHERE ms >= ? AND ms != 0 ORDER BY ms, ord`, [Math.max(minMs, 0)])) }),
    bySession: (sid) => view(`sid = ?`, [String(sid)]),
    named: (names) => view(`name IN (${names.map(() => '?').join(',')})`, names),
    models: (minMs = 0) => new Set(db.prepare(`SELECT DISTINCT model FROM rows WHERE ms >= ? AND ms != 0 AND model IS NOT NULL`).all(Math.max(minMs, 0)).map((r) => r.model)),
    // first reported row time overall, and first non-backfill row time (same population as the old otelSpan scan)
    // coverage checks (src/coverage.mjs): is this request id stored, does any row fall in [fromMs, toMs), and how many request ids are stored more than once
    // (with a copy at or after sinceMs; sample = up to five of them)
    hasRequest: (id) => !!q.hasRid.get(String(id)),
    hasRowsIn: (fromMs, toMs) => !!q.hasIn.get(fromMs, toMs),
    duplicateRequests: (sinceMs = 0) => ({ count: q.dupCount.get(Math.max(sinceMs, 0)).n, sample: q.dupSample.all(Math.max(sinceMs, 0)).map((r) => r.rid) }),
    span: () => {
      const a = db.prepare(`SELECT min(ms) AS m FROM rows WHERE ms != 0`).get().m, o = db.prepare(`SELECT min(ms) AS m FROM rows WHERE ms != 0 AND bf = 0`).get().m;
      return { any: a == null ? Infinity : a, otel: o == null ? Infinity : o };
    },
  };

  // Resolved live-call tags (src/artifact.mjs): tool_use_id -> category name, kept so a restart does not wait for the transcript read. Derived and
  // disposable like the rest of the index: only an id, a time and a category name, never command text. Not part of the row import or its rebuild.
  const tags = {
    recent: (fromMs, limit = 400) => new Map(q.tagRecent.all(fromMs, limit).map((r) => [r.id, r.tag])),
    save: (entries) => { if (!entries.length) return; db.exec('BEGIN'); try { for (const [id, ms, tag] of entries) q.tagPut.run(String(id), ms, String(tag)); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; } },
    prune: (beforeMs) => q.tagPrune.run(beforeMs),
  };

  return { rows, ledger, tags, syncFile, syncAll, refresh, stats, rebuilt, db, get count() { return count; }, close: () => db.close(),
    // test/diagnostic helper: every row's (ord, j) in order
    dump: () => db.prepare(`SELECT ord, ms, sid, name, model, bf, j FROM rows ORDER BY ord`).all() };
}
