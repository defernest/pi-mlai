# Security notes — pi-mlai

## Threat model (STRIDE, per entry point)

Assets: ML AI API token (pi credential store `~/.pi/agent/auth.json`, provider `mlai`), short-lived run tokens, chat payloads (prompts, tool defs, model responses).

| Entry point | Threat | Control |
|---|---|---|
| Credential read | Token disclosure via logs/files | Read via `readStoredCredential("mlai")` from pi's credential store; value held in memory, never logged or written; not exported in errors |
| POST /api/laptop (start/finish) | Token replay, TLS interception | HTTPS only; API token sent as Bearer; run token scoped and short-lived by server design |
| Gateway /api/model/v1/chat/completions | Prompt/tool-payload tampering | Payload built and sent over HTTPS with run-token Bearer; no local re-signing |
| Extension loading | Malicious code substitution | Extension runs as trusted local code (pi trust model); sources pinned in local git (commit 86e48ae) |
| Error paths | Token leakage via error messages | Errors contain HTTP status and fixed strings only; finish is sent once at the terminal state of the agent loop (onAgentSettled); abort handled without logging |

## Findings

- High (fixed by design): prototype `check-model-token.mjs` contained a hardcoded token. It was **not** copied into the extension; the working tree was cleaned of prototype files and `grep` for `mlaid_` across the committed tree returns nothing (verified this run).
- Info: fallback model catalog reports cost 0 — usage accounting comes from the gateway, not a security control.
- No secrets are stored in the repo; the only credential path is the pi credential store (`/login <token>`, provider `mlai`), or the `MLAI_API_TOKEN` environment variable as a fallback. The extension never reads the macOS keychain.

## Secret rotation

If the API token leaks, rotate it in ML AI account settings and re-run pi `/login <new token>` (overwrites the `mlai` credential; never echo the value).

## Verification performed

- Smoke check: extension module loads (`LOAD_OK`), no keychain calls (`find-generic-password` absent), token sourced from pi auth — pass.
- `grep -rn "mlaid_"` over the committed tree — no matches (checked this run).
