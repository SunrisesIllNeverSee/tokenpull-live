// What the receiver is allowed to write to disk: an ALLOWLIST of attribute keys, not a list of known-bad ones.
// A key Claude Code adds tomorrow (or any text, path, command, URL or identity field) is dropped until someone adds it here on purpose.
// Keys listed are the ones the code reads (see KEEP in score.mjs and the artifact/sessions/extras readers) plus size, length, count and enum fields.
// Never add a key that can carry prompt text, response text, file contents, paths, command text, URLs, or an account/email/organization id.
const ATTR_KEYS = [
  // identity of the session and event (random ids, no account data)
  'session.id', 'event.timestamp', 'event.name', 'event.sequence', 'prompt.id', 'interaction.sequence', 'tool_use_id', 'request_id', 'client_request_id',
  // model, tokens, cost, timing
  'model', 'final_model', 'model_swapped', 'query_source', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens',
  'cache_creation_5m_tokens', 'cache_creation_1h_tokens', 'total_tokens', 'cost_usd', 'cost_usd_micros', 'duration_ms', 'ttft_ms', 'first_content_ms',
  'interaction.duration_ms', 'speed', 'effort', 'stop_reason', 'attempt', 'pre_tokens', 'post_tokens', 'precompute_reuse',
  'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.response.model', 'gen_ai.response.finish_reasons',
  'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.cache_write.input_tokens',
  // tools and edits: names and sizes only, never arguments or results
  'tool_name', 'tool_name_safe', 'tool_source', 'tool_input_size_bytes', 'tool_result_size_bytes', 'success', 'decision', 'decision_source', 'decision_type',
  'language', 'bash_command_class', 'bash_argv0', 'command_name', 'command_source', 'is_async', 'is_built_in', 'total_tool_uses',
  'agent_type', 'subagent.type', 'span.type', 'type', 'trigger', 'invocation_trigger', 'start_type', 'permission_mode',
  // lengths and counts of text, not the text
  'prompt_length', 'user_prompt_length', 'response_length', 'queued_sends', 'error_count',
  // error classes (fixed vocabularies)
  'error_class', 'error_type', 'error.type', 'classifier_verdict',
  // retention bookkeeping counts
  'period_days', 'transcripts_deleted', 'session_files_deleted', 'files_past_cutoff', 'files_retained_fresh', 'history_entries_pruned', 'artifacts_deleted',
  // provenance flags written by this tool's own backfill
  'backfill', 'provenance', 'estimated',
];
// Not in this list on purpose: the optional verify hook (src/hooks/verify-flag.mjs) decides on this machine, from the command text, whether a Bash call is a test, build or typecheck run,
// and writes only { tool_use_id, v, kind } to its own file (verify.jsonl). The command text never reaches any file; src/verify.mjs is the only reader and rejects any other shape.
const RES_KEYS = ['service.name', 'service.version', 'os.type', 'os.version', 'host.arch'];
export const ATTR_ALLOW = new Set(ATTR_KEYS);
export const RES_ALLOW = new Set(RES_KEYS);

// Value checks, so a key on the list cannot carry free text. Keys that are fixed vocabularies must be a short token; every other string value is capped.
const TOKEN_KEYS = new Set(['error_type', 'error.type', 'error_class', 'classifier_verdict', 'stop_reason', 'type', 'trigger', 'invocation_trigger', 'start_type', 'decision', 'decision_source', 'decision_type', 'permission_mode', 'speed', 'effort', 'span.type', 'success', 'language', 'bash_command_class', 'bash_argv0', 'command_name', 'command_source', 'tool_source', 'agent_type', 'subagent.type']);
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/, MAX_STR = 200;
export const valueOk = (key, v) => typeof v !== 'string' || (TOKEN_KEYS.has(key) ? TOKEN.test(v) : v.length <= MAX_STR);
const pick = (o, allow) => { const k = {}; for (const key in o) if (allow.has(key) && (allow !== ATTR_ALLOW || valueOk(key, o[key]))) k[key] = o[key]; return k; };
export const scrub = (o) => pick(o, ATTR_ALLOW);
export const scrubRes = (o) => pick(o, RES_ALLOW);
