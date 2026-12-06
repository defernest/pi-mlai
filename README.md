# pi-mlai

[ML AI](https://mlai-mini-code.vercel.app) provider extension for [pi](https://pi.dev) — turns the ML AI gateway into a first-class pi model provider.

## Install

```bash
pi install git:github.com/defernest/pi-mlai
```

## Login

The ML AI device token **is** the API token.

1. Get the device token. Any of:

   - From the macOS Keychain (the ML AI Code app stores it there):

     ```bash
     security find-generic-password -s "ML AI Code" -a "device-token" -w
     ```

   - Run `node "/Applications/ML AI Code.app/Contents/Resources/engine/bin/mlai.mjs" login`.
   - Copy it from the ML AI Code app / account settings.

2. In pi run `/login mlai` and paste the token. It is stored as the `mlai` provider credential in `~/.pi/agent/auth.json`.

   Alternative: export `MLAI_API_TOKEN` (used only when no credential is stored).
3. Select a model with `/model` (`mlai/mlai-code`, `mlai/pixis-opus`, …).

pi resolves the token and hands it to the extension per request; the extension never reads `auth.json` or the macOS keychain itself.

## How it works

```
API (device) token resolved by pi (/login mlai, or MLAI_API_TOKEN)
  -> POST /api/laptop {action:'start'}   -> short-lived run token
  -> OpenAI-compatible gateway /api/model/v1/chat/completions with run token
  -> POST /api/laptop {action:'finish'}
```

One ML AI run spans one agent cycle — the prompt, every model request and tool call that follows it (including pi's automatic retries, compaction retries and queued continuations), from the first `agent_start` until `agent_settled`. The run is opened lazily on the first ML AI request of the cycle and closed by exactly one `finish` carrying the aggregate usage. Requests outside an agent cycle (manual `/compact`, cache warming, extension completions) get their own one-request run.

The model list is merged from a static fallback catalog and the live gateway catalog (`/models`), so models the live catalog does not know about still appear.

Tokens are never logged or written to files.

## Environment variables

| Variable | Purpose |
|---|---|
| `MLAI_API_TOKEN` | Fallback API token when no `/login mlai` credential is stored |
| `MLAI_PROJECT_ID` | **Required.** The ML AI project the runs are filed under |

## Security

See [SECURITY.md](SECURITY.md) for the threat model, run lifecycle and secret rotation.
