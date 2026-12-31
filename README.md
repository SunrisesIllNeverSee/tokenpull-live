# sigrank-otel

[![CodSpeed](https://img.shields.io/endpoint?url=https://codspeed.io/badge.json)](https://app.codspeed.io/SunrisesIllNeverSee/tokenpull-live?utm_source=badge)

**See where your Claude Code output tokens actually went.**

`/cost` and usage tools tell you how much you used. This tells you what it became: file text written (code, docs, config), commands that did work (build and test, file operations, git, subagents), read-only looking around, failed tool calls, and a residual it does not guess at. Every number is tagged reported, derived or estimated. Nothing leaves your machine.

The unattributed share is what is left after everything the tool can read is subtracted. It would shrink if Claude Code reported reasoning tokens separately, and as more tool arguments are measured (today only file edits, shell commands, MCP calls and delegation are).

The dashboard opens on the Artifact tab: a bar of where your output tokens went (files written, commands that did work, read-only looking around, unattributed):
![Artifact lane: where output tokens went](docs/img/artifact-lane.png)

## Install

Needs Node 22.13 or newer (check with `node -v`; on an older Node the command stops at once and says so). Autostart works on macOS (LaunchAgent) and Linux (`systemd --user`). On Windows there is no autostart: run `start` yourself.

```
npx github:SunrisesIllNeverSee/tokenpull-live setup --dry-run   # shows every change first, writes nothing
npx github:SunrisesIllNeverSee/tokenpull-live setup
```

`setup` replaces any of its nine telemetry keys that you already set in `~/.claude/settings.json` (for example an endpoint of your own); the dry run prints each one as old -> new, and the original file is saved as a backup first. Restart Claude Code once, send a prompt, and open http://127.0.0.1:4318/. The dashboard opens on the Artifact tab. If something looks off, run `doctor` the same way (`... doctor`); it checks that the receiver on the port is this install, that autostart points at a stable folder, and that Claude Code is sending data. If it reports no events after a restart, an organization-managed settings file can override `~/.claude/settings.json`; ask your admin or check `/status` in Claude Code.

The breakdown fills from telemetry collected after setup, so the first hours or day will look sparse; older history comes from your Claude Code transcripts: `reconcile` (below) imports it and fills any gap where the receiver was not running.

**What it reads.** It reads `~/.claude/projects` transcripts locally; keeps only counts (class, day, characters, lines). The receiver writes only an allowlist of fields (counters, sizes, lengths, model and tool names, session ids; the list is `src/privacy.mjs`) and drops everything else, including identity fields (`user.*`, `organization.id`), prompt, response and system-prompt text, and any field Claude Code adds later, before anything is written. Details and the two optional outbound calls are under [What it stores and sends](#what-it-stores-and-sends).

Status: working prototype (v0.1.0). MIT licensed.

## How it works

A local OpenTelemetry receiver for Claude Code listens on `127.0.0.1:4318` and writes to a file on your machine. The artifact lane joins each edit and command in your transcripts to Claude Code's own accept/reject/fail decision, fits a tokens-per-character rate on your own requests, and splits reported output tokens accordingly. The dashboard also scores usage the SigRank way (C:I:O pillars, Υ, class) under the other tabs.

## Commands

From a clone, `npm install` and then `node src/cli.mjs <command>` works the same way. If the package is installed, the command is `sigrank-otel-cc`. `setup` backs up `~/.claude/settings.json` once, adds the telemetry keys to its `env` block (other settings untouched), copies the app to `~/.local/share/sigrank-otel/app`, and starts it at every login from there (a macOS LaunchAgent or a Linux `systemd --user` service).

| Command | What it does |
|---|---|
| `setup [--dry-run] [--port N] [--verify-hook]` | Settings + autostart + prints the dashboard link. `--verify-hook` also registers the opt-in time-to-green hook (below) |
| `doctor [--port N]` | Is the receiver on the port this install, is autostart pointing at the stable copy, are the settings in place, how old is the last event, is token-cascade found |
| `start` | Run the receiver in this terminal (no autostart) |
| `reconcile [--dry-run] [--json]` | Make the stored data match your transcripts: add requests the receiver never got (downtime, sessions from before setup), remove duplicate request ids, then print data coverage per window. `otel.jsonl` is never rewritten (the receiver appends to it): a duplicate is removed from `backfill.jsonl` or a rotated month, and a repeat inside `otel.jsonl` stays in the file and is skipped when the row index reads it. With `retentionDays` set, transcripts older than the cutoff are not brought back. Safe to run any time and again: a second run adds nothing, rows whose transcripts are gone from disk stay, and the files it changes are copied to `reconcile-backup-<time>/` in the data folder first. The running receiver picks the change up by itself. `--dry-run` only reports |
| `integrity [--window 7d\|30d\|90d\|all] [--json]` | Consistency checks over your transcripts and stored telemetry (record integrity, agreement between the two sources, cache re-sending, double counting). Read-only; about 20 seconds on a large history. Prints flags, a score and the top codes per check; a flag means worth a look, not cheating. Always exits 0. The same checks run in the background for the dashboard's Integrity tab (`GET /api/integrity`) and ride along in snapshot exports as scores and counts only. Turn them off with `integrity.enabled: false` in the config or `SIGRANK_OTEL_INTEGRITY=0`. The checks themselves are a vendored copy of the Tokenpull Integrity tool (`src/integrity/`, provenance in `VENDORED.json`) |
| `uninstall [--env] [--hook]` | Remove autostart. `--env` also removes the telemetry settings (and restores any values the backup had); `--hook` removes the verify hook |

## What it stores and sends

**Stored locally.** Everything goes to `~/.local/share/sigrank-otel/otel.jsonl`. Before a record is written, the receiver keeps only the attribute keys on an allowlist (`src/privacy.mjs`): session ids, token counts, costs, tool names, sizes, lengths and timings. Every other key is dropped, so identity fields (`user.*`, email, account id, `organization.id`), prompt and response text, tool parameters, file paths, command text and any content field Claude Code adds in future never reach disk, even if prompt or tool-detail logging is switched on. The one exception is a separate file, and only if you opt in: with the verify hook on, `verify.jsonl` holds a call id and a kind (`test`, `build` or `typecheck`) for each test, build or typecheck run, decided on your machine; the command text is never written (see [Time to green](#time-to-green-opt-in)).

**Sent off the machine.** Only two outbound calls exist, and neither happens unless you ask:

| Call | When | What goes out |
|---|---|---|
| `POST https://signalaf.com/api/plugins/sigrank/mcp` | Only while the dashboard's opt-in Board tab is open (cached 5 min) | A read-only leaderboard query. None of your telemetry is sent. |
| `POST https://signalaf.com/api/v1/snapshots` | Only when you press Submit, **and** `allowSubmit` is on in config, **and** you have a sigrank-mcp identity | A signed snapshot of your window totals. Without `allowSubmit` this is a preview that sends nothing. |

Nothing else leaves the machine. The receiver listens on loopback only.

**Read-only guard.** If you expose the dashboard through a tunnel or proxy, any request that isn't from loopback (non-loopback `Host`, or a `CF-Connecting-IP` / `X-Forwarded-For` header) can only `GET` the dashboard and `/api/*`. It cannot submit, write, or read `/api/config` (`src/receiver.mjs`, `isLocal`). `POST /api/submit` also refuses a request whose `Origin` is not a loopback page (or that a browser marks cross-site), so a web page open in your browser cannot fire a submission; the OTLP ingest endpoints do not check `Origin`. This and the other known limits are in [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md).

## Collector data for sigrank-mcp: `/api/pillars`

`GET /api/pillars?window=7d|30d|90d|all` is what sigrank-mcp reads as its `otel` source. The field names are unchanged (`source: "otel-cc"`, `window`, `sinceMs`, `grade`, `grades`, `total`, `models`), but the population behind `total` and `models` now follows sigrank-mcp's transcripts path so the two sources agree: harness calls, compaction requests, sessions whose transcript is background tooling (claude-mem and the like) and OTel sessions that have no transcript on disk (one-shot automated runs) are left out. Rows with no session id stay in. `claude -p` / sdk-cli runs stay in, as in sigrank-mcp. Added:

| Field | Meaning |
|---|---|
| `turns` | Real turns: the prompts you typed, read from the transcripts with sigrank-mcp's `typedPrompt` rule (not tool results, meta or compaction records, command / task-notification / system-reminder wrappers, "Caveat:", interrupts, sidechains, image-only), once per record uuid, plus backfilled typed prompts from before the earliest transcript on disk. OTel `user_prompt` events are not used: they also fire for one-shot `claude -p` runs and injected wrappers, and carry no attribute that tells them apart. `null` when none can be counted or the transcript check has not finished |
| `sessions` | Distinct sessions with at least one turn, or `null` |
| `turnsSource` | `"real"` when `turns` comes from prompts, `"none"` otherwise |
| `provenance` | `{ reported, logged }`: requests in `total.requests` that came from live OTel, and requests rebuilt from transcripts (backfill) |
| `coverage` | `{ complete, windowStartMs, firstLiveMs, firstAnyMs, duplicates, gapDays, reasons, missingRequests, verifiableFromMs }` |
| `compaction` | The compaction calls left out of `total` and `models` (same fields as `total`), or `null` |

`coverage.complete` is true only when the transcript check has finished, no request id is stored twice in the window, every request the transcripts show is stored (ignoring the last 10 minutes), no UTC day with transcript activity has zero stored rows, and stored data reaches back to the window start (for `all`, to the earliest transcript still on disk). With `retentionDays` set the window starts no earlier than the retention cutoff, and the reasons say so. If a later transcript rescan fails, the last index is kept but `complete` is false until a rescan works. Otherwise `reasons` says what is wrong and `sigrank-otel-cc reconcile` is the fix. `verifiableFromMs` is the earliest transcript on disk: older rows came from a backfill whose transcripts are gone and cannot be re-checked. The transcript check runs in the background (about 10 seconds the first time on 5 GB of transcripts, under a second after a restart); until it finishes `complete` is false with that reason.

The direct submit (`POST /api/submit`, the dashboard's Submit button) follows the same rules: it signs these real turns and sessions, adds `metadata: { source: "otel-cc", turns_source, provenance, coverage }`, and a non-dry-run send is refused with HTTP 409 and the reasons while `coverage.complete` is false or no real turns can be counted.

## Time to green (opt-in)

The receiver never sees command text, and 64% of shell calls are `cd x && ...` chains, so telemetry alone cannot say which calls were tests. An optional hook decides this on your machine, from the command, before anything is written.

- Turn it on with `setup --verify-hook` (add `--dry-run` to preview). It copies the app first, then adds a `PreToolUse` hook for `Bash` that points at the copy; other hooks and settings are untouched, `settings.json` is written atomically (a symlinked file stays a link), and `uninstall --hook` (or `uninstall --env`) removes only this hook. It refuses to run from an npx cache or a bare download on a platform without the app copy, and `doctor` checks that the hook file exists. It also writes `dataDir` into `~/.config/sigrank-otel/config.json`: Claude Code does not see your shell's environment, so a data folder set only through `SIGRANK_OTEL_DATA_DIR` would otherwise split the hook's file from the receiver's. To do it by hand, add this to `~/.claude/settings.json` (use the path of your copy of `src/hooks/verify-flag.mjs`, and set `dataDir` in the config file if you moved it):

  ```json
  { "hooks": { "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "node /path/to/src/hooks/verify-flag.mjs" } ] } ] } }
  ```
- It recognises these runners as the LAST command of a chain (`&&` before it is fine): `npm|pnpm|yarn|bun` `test`, `run test*`, `run build*`, `run typecheck*` (option flags such as `-r`, `--prefix x` or `--filter web` before the subcommand are skipped); `npx|bunx` `vitest|jest|tsc|playwright`; `pytest`, `python -m pytest`, `vitest`, `jest`, `tsc`, `playwright test`, `node --test`; `make test|build|check`; `cargo test|build|check`; `go test|build|vet`; `gradle|gradlew|mvn test`. A run followed by anything that could mask its exit status (`| tail`, `|| true`, `; echo done`, `&`, a later line) is not counted, because the result's success would not be the runner's. Comments, quoted text and `$(...)` are ignored. Anything else, or anything it cannot parse with confidence, writes nothing.
- On a match it appends one line `{"tool_use_id":"...","v":1,"kind":"test|build|typecheck"}` to `verify.jsonl` in the data folder (folder mode 0700, file 0600). That is a boolean plus a kind: the command text, arguments and paths are never written, and the receiver's reader ignores any line with another shape. It reads at most 256 KB of input, runs offline, always exits 0 and never blocks a tool call. It is a `PreToolUse` hook because Claude Code does not run `PostToolUse` for a failed command, and the failed run is half of what is measured. With `retentionDays` set, the receiver's hourly maintenance drops verify lines whose result row has been pruned (they carry no time), keeping the newest 200.
- The dashboard joins the flag to the Bash result by `tool_use_id`: green is a verify run that succeeded, red one that failed. Each session's whole history is walked, and a run, or a recovery, belongs to a window by the time it ended. The Artifact page shows one card with the median and mean time from the first red to the next green, first-pass green (the share of runs that passed with no red since the previous pass) and run counts. These are not SigRank metrics, they are not in `/api/pillars`, and nothing is sent anywhere. Edit survival is a separate opt-in measurement with its own card (see `docs/time-to-green.md`, section Edit Survival); it is never folded into this one.

## Settings (all optional)

Settings live in `~/.config/sigrank-otel/config.json`. An environment variable overrides the file.

| Setting | Environment variable | Default |
|---|---|---|
| `port` | `SIGRANK_OTEL_PORT` | 4318 |
| `dataDir` | `SIGRANK_OTEL_DATA_DIR` | `~/.local/share/sigrank-otel` |
| `codename` | `SIGRANK_OTEL_CODENAME` | none (your row on the public board is not highlighted) |
| `cascadePath` | `SIGRANK_OTEL_CASCADE_PATH` | automatic |
| `retentionDays` | `SIGRANK_OTEL_RETENTION_DAYS` | keep everything |
| `allowSubmit` | `SIGRANK_OTEL_ALLOW_SUBMIT=1` | off |
| `mcpPath` | `SIGRANK_OTEL_MCP_PATH` | none. Optional: a local sigrank-mcp checkout, which adds the 7d+ SigRank row and Submit. Without it, scores are computed from the live OTel counts |

`node src/receiver.mjs <port> <file>` overrides the port and output file.

token-cascade (the scoring library) comes from this package's own dependency. If it's missing, the receiver tries `cascadePath` and then the optional sigrank-mcp checkout.

## Layout

| File | Role |
|---|---|
| `src/receiver.mjs` | OTLP/HTTP receiver (JSON and protobuf), scrubs records, serves the dashboard and `/api/*` |
| `src/score.mjs` | Pillars, cascade, board rows |
| `src/sessions.mjs` | Per-session list and popup (rank, percentiles, median comparison) |
| `src/history.mjs` | Daily log (a day ends at 05:00) and milestones |
| `src/usage.mjs` | Per-model usage windows |
| `src/extras.mjs` | Υ calculator, model detail, deltas, SVG card, board submit |
| `src/export.mjs` | Builds a static HTML snapshot of the dashboard with personal fields removed (`--demo`: aggregates only, for hosting) |
| `src/cli.mjs` | `setup` / `doctor` / `start` / `reconcile` / `uninstall` |
| `src/pillars.mjs` | The `/api/pillars` body (pillars, real turns and sessions, provenance, coverage); also what the direct submit signs |
| `src/coverage.mjs` | Is the stored data complete for a window: duplicates, missing requests, gap days, reach to the window start |
| `src/reconcile.mjs` | `reconcile`: dedupe by request id across every stored file, gap-fill from transcripts, coverage before and after |
| `src/integrity/` | `integrity`: the vendored checks (`integrity.mjs`), the wiring and cut-down views (`index.mjs`), the background run for the receiver (`job.mjs`, `worker.mjs`) |
| `src/transcripts.mjs` | Background index of transcript request ids and times (no content), kept in the data folder |
| `src/artifact.mjs` | The artifact lane: reads local transcripts, keeps only class, day, character and line counts |
| `src/verify.mjs` | Decides locally whether a shell command is a test, build or typecheck run; reads and validates `verify.jsonl` |
| `src/hooks/verify-flag.mjs` | The opt-in Claude Code hook that writes `{ tool_use_id, v, kind }` for those runs |
| `src/mttg.mjs` | Time to green per session, from verify runs joined to Bash results; behind `/api/verify` |
| `src/dashboard.html` | The dashboard (Artifact · Sessions · Daily · Milestones · Usage views, plus an opt-in Board) |
| `bench/` | Benchmarks on synthetic transcripts and OTel rows (`npm run bench`), measured on every pull request by [CodSpeed](https://codspeed.io) |

## Benchmarks

`npm run bench` runs the benchmarks in `bench/index.bench.mjs` with tinybench: OTLP protobuf decoding and scrubbing in the receiver, the transcript scan and `artifactView` of the artifact lane, `summarize` and `history` behind the dashboard, the integrity checks, and the command and file classifiers. The inputs are generated in a temporary folder (`bench/fixtures.mjs`); your own transcripts and telemetry are never read. In CI, `.github/workflows/codspeed.yml` runs the same command under CodSpeed in CPU simulation mode and reports changes on each pull request.

## Docs

- [`docs/KNOWN_ISSUES.md`](docs/KNOWN_ISSUES.md): independent audit of labels, numbers and pipeline (the public repo carries a short `KNOWN_ISSUES.md` instead).
- [`docs/dashboard-map.md`](docs/dashboard-map.md): what each dashboard surface reads.

## Not in this repo

This is a public snapshot of a private working repo. Internal planning notes, multi-agent coordination files and private research stay in the private repo.
