# CLI login flow

1. Run `node "/Applications/ML AI Code.app/Contents/Resources/engine/bin/mlai.mjs" login`.
2. Copy the device token from the ML AI Code app (or your account settings).
3. Use that token as the API token in pi `/login <token>` (stored as the `mlai` provider credential in `~/.pi/agent/auth.json`). The extension reads it from there; it never touches the macOS keychain.
