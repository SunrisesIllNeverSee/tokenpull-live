#!/usr/bin/env node
// CodSpeed benchmarks: node bench/index.bench.mjs (or npm run bench). Outside CodSpeed it runs as plain tinybench and prints a table.
// All inputs are synthetic (bench/fixtures.mjs), written to a temporary folder; the real ~/.claude and telemetry folders are never read.
import fs from 'node:fs';
import { Bench } from 'tinybench';
import { withCodSpeed } from '@codspeed/tinybench-plugin';
import { NOW, corpus, writeCorpus, otlpLogs, COMMANDS, FILE_PATHS } from './fixtures.mjs';
import { decodeOtlp } from '../src/protobuf.mjs';
import { scrub, scrubRes } from '../src/privacy.mjs';
import { summarize } from '../src/score.mjs';
import { history } from '../src/history.mjs';
import { artifactView, __test as artifact } from '../src/artifact.mjs';
import { analyzeCommand } from '../src/operations.mjs';
import { classify } from '../src/classify.mjs';
import { listTranscripts, readTranscripts, readOtel, evaluate } from '../src/integrity/integrity.mjs';

const c = corpus({ sessions: 8, requests: 100 });
const disk = writeCorpus(c);
process.on('exit', () => fs.rmSync(disk.dir, { recursive: true, force: true }));

// Receiver: one OTLP/HTTP protobuf logs export (a batch of api_request, tool_decision, tool_result and user_prompt events),
// decoded and reduced to the allowlisted attributes, as src/receiver.mjs does before it writes a row.
const batch = otlpLogs(c.rows.slice(0, 200));
const attrs = (list = []) => Object.fromEntries(list.map(({ key, value = {} }) => [key, value.stringValue ?? value.boolValue ?? value.doubleValue ?? (value.intValue !== undefined ? Number(value.intValue) : undefined)]));

// Dashboard rows: history() and artifactView() memoize by rows.length + rows.version, so each iteration bumps the version to do the work again.
const rows = c.rows;
rows.version = 0;
const win = { since: NOW - 7 * 864e5, paired: NOW - 7 * 864e5, days: 7, now: NOW };

artifact.projectOf(() => 'bench');
artifact.repoOf(() => null);
artifact.root(disk.roots);

const transcriptFiles = listTranscripts([disk.roots]);
const otelPaths = [`${disk.data}/otel.jsonl`];
let integrityInput = null;

const bench = withCodSpeed(new Bench());

bench
  .add('receiver: decode + scrub OTLP logs batch', () => {
    const body = decodeOtlp('logs', batch);
    let n = 0;
    for (const rl of body.resourceLogs) {
      const res = scrubRes(attrs(rl.resource?.attributes));
      for (const sl of rl.scopeLogs) for (const r of sl.logRecords) { const a = scrub(attrs(r.attributes)); n += Object.keys(a).length + (res['service.name'] ? 1 : 0); }
    }
    return n;
  })
  .add('dashboard: summarize rows', () => summarize(rows))
  .add('dashboard: history rows', () => { rows.version++; return history(rows); })
  .add('artifact: scan transcripts', async () => { artifact.restart(); await artifact.scan(); })
  .add('artifact: artifactView 7d', () => { rows.version++; return artifactView(rows, win); }, {
    beforeAll: async () => { artifact.restart(); await artifact.scan(); },
  })
  .add('integrity: read transcripts + stored rows', async () => {
    const tx = await readTranscripts(transcriptFiles, { now: NOW });
    const otel = await readOtel(otelPaths);
    return tx.reqs.size + otel.rows.size;
  })
  .add('integrity: evaluate 30d', () => evaluate({ tx: integrityInput.tx, otel: integrityInput.otel, windowName: '30d', now: NOW }), {
    beforeAll: async () => { integrityInput = { tx: await readTranscripts(transcriptFiles, { now: NOW }), otel: await readOtel(otelPaths) }; },
  })
  .add('operations: analyzeCommand', () => { let n = 0; for (const cmd of COMMANDS) n += analyzeCommand(cmd).files.length; return n; })
  .add('classify: file paths', () => { let n = 0; for (const p of FILE_PATHS) n += classify(p).length; return n; });

await bench.run();
console.table(bench.table());
