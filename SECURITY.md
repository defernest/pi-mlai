# Security notes — pi-mlai

## Threat model (STRIDE, per entry point)

Assets: ML AI API (device) token (pi credential store `~/.pi/agent/auth.json`, provider `mlai`, or `MLAI_API_TOKEN`), short-lived run tokens, chat payloads (prompts, tool defs, model responses).

| Entry point | Threat | Control |
|---|---|---|
| Credential read | Token disclosure via logs/files | Resolved by pi's auth layer and passed in memory as `options.apiKey`; the extension never reads `auth.json`, never logs or writes the token |
| POST /api/laptop (start/finish) | Token replay, TLS interception, hangs | HTTPS only; API token sent only to `start`, run token only to `finish` and the gateway; 15 s timeout on control calls |
| Gateway returned by `start` | Run-token exfiltration to an attacker-chosen host | `gateway` must be a valid `https:` URL, otherwise the request fails; default gateway is the fixed ML AI origin |
| Gateway /api/model/v1/chat/completions | Prompt/tool-payload tampering | Payload sent over HTTPS with run-token Bearer; no local re-signing |
| Extension loading | Malicious code substitution | Extension runs as trusted local code (pi trust model); review changes via git history |
| Error paths | Token leakage via error messages | `start` failures include the HTTP status and the server's `error` string (or statusText), capped at 200 chars with the API token redacted; finish failures are swallowed silently |

## Run lifecycle

One ML AI run = one agent cycle: from the first `agent_start` after a prompt, through all model requests and tool calls (including pi's auto-retries, compaction retries and queued continuations), to `agent_settled`. Exactly one `finish` is sent per run with the aggregate usage and state `completed` / `aborted`. Quitting mid-cycle finishes the run as `aborted`. Requests outside an agent cycle (manual compaction, cache warming, extension completions) use a one-request run.

## Findings

- High (fixed by design): prototype `check-model-token.mjs` contained a hardcoded token. It was **not** copied into the extension; `grep -rn "mlaid_"` over the committed tree must return nothing.
- Info: model catalog reports cost 0 — usage accounting comes from the gateway, not a security control.
- High: no project id is hardcoded (removed by history rewrite); `MLAI_PROJECT_ID` must be set — `start` fails fast without it.

## Secret rotation

If the API token leaks, rotate it in ML AI account settings and re-run `/login mlai` with the new token (overwrites the stored credential; never echo the value).
