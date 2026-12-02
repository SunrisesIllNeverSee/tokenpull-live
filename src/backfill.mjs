#!/usr/bin/env node
// Fill the stored history from Claude Code transcripts (~/.claude/projects/**/*.jsonl): same as `sigrank-otel-cc reconcile`, kept as a script for the old command line.
// Usage: node backfill.mjs [live=../data/otel.jsonl] [history=../data/backfill.jsonl] [--dry-run]
// It adds only what is missing (matched by request id against every stored file, rotated months included), removes exact duplicate request ids, and can be run again at any
// time: a second run adds nothing. See src/reconcile.mjs.
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { reconcile } from './reconcile.mjs';
import { rootsOf } from './transcripts.mjs';

const cfg = loadConfig();
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const live = path.resolve(args[0] || cfg.out);
const out = path.resolve(args[1] || path.join(cfg.dataDir, 'backfill.jsonl'));
const dry = process.argv.includes('--dry-run');
const rep = reconcile({ out: live, history: out, roots: rootsOf(cfg), apply: !dry, fixStreaming: cfg.backfill.fixStreamingUsage, retentionDays: cfg.retentionDays });
console.log(`streaming-start usage (stop_reason null): ${rep.streaming.messages} messages · recorded output ${rep.streaming.recorded} · estimate ${rep.streaming.estimated} · fixStreamingUsage ${cfg.backfill.fixStreamingUsage ? 'ON' : 'off'}`);
console.log(`transcripts ${rep.transcripts.files} (skipped ${rep.transcripts.skippedTests} test runs) · live from ${rep.stored.cutoffMs ? new Date(rep.stored.cutoffMs).toISOString() : 'none'} · gap-fill vs ${rep.stored.requests} stored requests`);
console.log(`${dry ? 'would add' : 'added'} ${rep.added.rows} rows → ${out}: ${rep.added.requests} requests, ${rep.added.prompts} prompts, ${rep.added.tools} tool calls · ${rep.duplicates.found} duplicate request rows ${dry ? 'found' : 'removed'}`);
