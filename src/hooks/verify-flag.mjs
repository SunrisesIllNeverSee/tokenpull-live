#!/usr/bin/env node
// Claude Code PreToolUse hook for the Bash tool. A thin wrapper: whatever goes wrong inside (a missing file, a throw, a bad import) is swallowed and the exit status is 0,
// so it can never block or change a tool call. The work is in verify-flag-main.mjs.
try { await import('./verify-flag-main.mjs'); } catch {}
process.exit(0);
