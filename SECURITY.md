# Security notes — pi-mlai

## Threat model (STRIDE, per entry point)

Assets: ML AI device token (keychain), short-lived run tokens, chat payloads (prompts, tool defs, model responses).

| Entry point | Threat | Control |
|---|---|---|
| Keychain lookup | Token disclosure via argv/logs/files | `execFile` with argv array only; value held in memory, never logged or written; not exported in errors |
| POST /api/laptop (start/finish) | Token replay, TLS interception | HTTPS only; device token sent as Bearer; run token scoped and short-lived by server design |
| Gateway /api/model/v1/chat/completions | Prompt/tool-payload tampering | Payload built and sent over HTTPS with run-token Bearer; no local re-signing |
| Extension loading | Malicious code substitution | Extension runs as trusted local code (pi trust model); sources pinned in local git (commit 86e48ae) |
| Error paths | Token leakage via error messages | Errors contain HTTP status and fixed strings only; `finally` guarantees finish; abort handled without logging |

## Findings

- High (fixed by design): prototype `check-model-token.mjs` contained a hardcoded device token. It was **not** copied into the extension; the working tree was cleaned of prototype files and `grep` for `mlaid_` across the committed tree returns nothing (verified this run).
- Info: fallback model catalog reports cost 0 — usage accounting comes from the gateway, not a security control.
- No secrets are stored in the repo; the only credential path is the macOS keychain item `ML AI Code` / `device-token` (or `MLAI_DEVICE_TOKEN`).

## Secret rotation

If the device token leaks, rotate it in ML AI account settings and update the keychain item:
`security delete-generic-password -s "ML AI Code" -a "device-token"` then re-add the new value (add-only; never echo it).

## Verification performed

- `node --experimental-strip-types --check index.ts` — pass.
- Smoke check: default export + `registerProvider` present, no hardcoded token literal — pass.
- `grep -rn "mlaid_"` over the committed tree — no matches (checked this run).
