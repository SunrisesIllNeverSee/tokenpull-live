// Child process for the receiver: runs Integrity over every window and prints one JSON object to stdout. Kept out of the receiver's process so
// the ~20 s transcript read never blocks it. Usage: node worker.mjs  (settings from loadConfig, like every other entry point)
// It exits when the receiver goes away: the receiver holds our stdin pipe open, so stdin ending (or stdout closing) means nobody is waiting for the result.
import { loadConfig } from '../config.mjs';
import { runAll } from './index.mjs';

process.stdin.on('end', () => process.exit(0)); process.stdin.on('close', () => process.exit(0)); process.stdin.resume();
process.stdout.on('error', () => process.exit(0)); process.stdout.on('close', () => process.exit(0));
try { const out = JSON.stringify(await runAll(loadConfig())); process.stdout.write(out, () => process.exit(0)); }   // stdin is held open for the parent check, so exit explicitly once flushed
catch (e) { process.stderr.write(`integrity: ${e.message}\n`, () => process.exit(1)); }
