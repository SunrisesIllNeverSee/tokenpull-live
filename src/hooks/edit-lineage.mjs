#!/usr/bin/env node
// Claude Code PostToolUse hook for Edit, Write and MultiEdit. A thin wrapper: whatever goes wrong inside (a missing file, a throw, a bad import) is swallowed and the exit status is 0,
// so it can never block or change a tool call. The work is in edit-lineage-main.mjs.
try { await import('./edit-lineage-main.mjs'); } catch {}
process.exit(0);
