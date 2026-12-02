# Known issues

This is a prototype (v0.1.0). The numbers are computed from your local data, and every figure is tagged reported, derived or estimated in the dashboard. Things to know before you trust or share a number:

## Measurement

- **The artifact split is a fit, not a measurement.** Tokens for file text and commands are estimated as characters times a tokens-per-character rate fitted on your own requests (the fit and its R-squared are shown). The residual (chat, reasoning, everything not attributed) is by difference.
- **Transcripts under-count subagent output.** About two thirds of subagent output tokens are missing from transcript files. Telemetry carries the full number; transcript-based views (Usage, history before telemetry started) do not.
- **Usage windows are rolling.** They will not match Claude Code's `/usage` calendar days exactly.
- **Cost is a list-price estimate** for days without reported cost, not your subscription bill.
- **Model share can differ between views** because workflow-subagent traffic is in telemetry views and excluded from the transcript-based Usage view, matching `/usage`.

## Pipeline

- **No Origin check on the OTLP ingest endpoints.** The receiver listens on loopback only; a web page open in your browser can still post telemetry to it. `POST /api/submit` does check `Origin` and is off unless `allowSubmit` is on.
- **History import is `reconcile`.** It dedupes against every stored file (rotated months included), only adds missing rows, and can be re-run. Turns come from the transcripts, so receiver downtime does not affect them. Rows whose transcripts are gone from disk stay but cannot be re-verified (`coverage.verifiableFromMs`).
- **Port clash.** If another collector already uses 4318, run `setup --port <free port>`; `doctor` tells you when the port is not this install.

## Dashboard wording

- A few tooltips still say "each token you type" where the denominator is API `input_tokens`.
- "live · synced" means the last HTTP call answered, not that fresh events arrived.

Found something else? Open an issue.
