# Login flow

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

Optional: `MLAI_PROJECT_ID` overrides the ML AI project the runs are filed under.
