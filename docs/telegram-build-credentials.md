# Telegram build credentials (GitHub Actions / MSI)

Telegram login needs a Telegram `api_id` and `api_hash`. DrPlay reads them at **build time** and embeds them into the app; users are never prompted for them. This is the standard Telegram Desktop-style model: the values are obfuscated in the binary (XOR mask only, **not encryption**), so anyone with the installer can recover the `api_hash`. Do not treat them as a server-side secret.

## GitHub Actions setup (recommended)

1. Open the repository on GitHub.
2. Go to **Settings → Secrets and variables → Actions**.
3. Under **Repository secrets**, click **New repository secret** and add exactly these two names:
   - `TELEGRAM_API_ID` — numeric `api_id`.
   - `TELEGRAM_API_HASH` — 32-character hexadecimal `api_hash`.
4. Do not put the values anywhere in the repository, workflow files, issues, or logs.

The workflow (`.github/workflows/build.yml`) passes the secrets directly to the Tauri build as `DRPLAY_TELEGRAM_API_ID` and `DRPLAY_TELEGRAM_API_HASH` environment variables. No credential file is written in CI in this mode, and CI logs only report which mode is active, never the values.

### Legacy single-secret fallback

For backward compatibility the workflow still supports a single repository secret named `TELEGRAM_CREDENTIALS` containing the whole JSON object:

```json
{
  "api_id": 123456,
  "api_hash": "0123456789abcdef0123456789abcdef"
}
```

The legacy secret is used only when both `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` are absent. In that mode the workflow writes the gitignored file `src-tauri/telegram_credentials.json` for the build. If both are present, the two-secret mode wins and no file is written.

### Missing or malformed secrets

- **No Telegram secrets configured:** the build still succeeds; Telegram login is disabled in that build and the workflow logs that Telegram is not configured.
- **Only one of the two secrets set, or malformed values:** the build still succeeds; `src-tauri/build.rs` emits a `cargo:warning` naming the env variable problem (never the value) and disables Telegram login. If env vars are present but invalid, the local credentials file is ignored so a broken CI config cannot silently pick up another source.
- **Invalid legacy file:** if the file exists but does not contain a positive integer `api_id` and a 32-character hex `api_hash`, the build warns and disables Telegram login.

## Local development

Pick one of these (never commit real values; `src-tauri/telegram_credentials.json` is gitignored):

- Create `src-tauri/telegram_credentials.json` with `{ "api_id": ..., "api_hash": "..." }` (UTF-8 with or without BOM), or
- Set the environment variables `DRPLAY_TELEGRAM_API_ID` and `DRPLAY_TELEGRAM_API_HASH` before building, or
- Point `DRPLAY_TELEGRAM_CREDENTIALS_FILE` at another JSON file path.

## Verify the build

1. Trigger the workflow (`push` to `main`, a pull request, or **Actions → Build DrPlay → Run workflow**).
2. Confirm the **Build Tauri app** step succeeds and the workflow log states the active Telegram credentials mode (no values).
3. Download the `DrPlay-Installer` artifact and confirm the `*.msi` exists.
4. Install and open Telegram login in the app to confirm it works when secrets are configured.
5. As a negative check, with no Telegram secrets the MSI build should still succeed and Telegram login should report as not configured.

CI logs and uploaded artifacts must never contain the secret values.
