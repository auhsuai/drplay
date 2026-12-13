# Sync restore prompt after a reinstall (decision record)

Commit: `0d8f7e3c` — `feat(sync): offer to restore cloud data after a reinstall` (local, not pushed).

## Why this exists

Sync is opt-in per installation (`drplay_sync_enabled` is machine-only), so a
reinstalled app starts with the switch OFF. Without a prompt, the user's
settings, watch history and collections sit in the cloud while the app looks
empty, and the only way back is finding the toggle in Settings.

## Deviation from the brief: the countdown dialog did not exist

The brief assumed the app already shipped a 5-second countdown confirm dialog.
A full grep of `src/`, `src-tauri/`, `public/`, `docs/` and all five checkouts
on this machine (`D:\drplay`, `D:\drplay-test`, `D:\drplay-android`,
`D:\drplay-sync`, `D:\drplay-sync-session`) found none. The nearest matches are
unrelated:

- player chrome auto-hide countdowns (`useFullscreenChrome`, `usePipChromeAutoHide`);
- `LoginScreen`'s `CANCEL_PROMPT_MS = 5000` link (not a dialog);
- `UploadPanelFooter`'s 3-second "armed" label (no visible seconds, no dialog).

So the capability was added to the ONE shared dialog instead of duplicating its
markup:

- `src/ui/components/ConfirmDialog.tsx` gained an **opt-in**
  `countdownSeconds?: number`. Absent/0 keeps the previous DOM and behaviour
  byte-for-byte: no timer, no number, every exit live.
- While counting: the confirm label reads `label (n)`, Confirm/Cancel/X are
  `disabled` (the existing `disabled:opacity-50` is the visible dim), Escape
  and backdrop clicks are inert. At 0 the number disappears and all actions
  re-enable; reopening restarts the count (adjusting state during render, not
  `setState` in an effect).
- All six existing call sites (SyncSection, TrashScreen, ErrorLogSection,
  RootFolderSetupFlow, ShortcutsSection, SkipSegmentsDialog) were left
  untouched.

## Feature shape

- `src/utils/sync/syncRestore.ts` — `probeCloudForRestore(token)`: three plain
  `GET`s through the existing client for `settings`, `history-watch`,
  `history-collections` (no ETag, so a body always comes back). Any
  `failure`/`unchanged` → `failure`; all `missing` → `empty`; at least one
  `ok` → `found` plus the newest usable `updatedAt`. Never throws; logs the
  classified reason only (no token, no account, no document).
- `src/ui/SyncRestorePrompt.tsx` — mounted in `App.tsx` with
  `visible = isLoggedIn && isAuthHydrated && appRootFolder !== null &&
  !showFolderSelection && !showTrashScreen`. Gates: real account (not the
  `default` sentinel), a token, sync OFF, and no recorded answer for this
  email. Probes once per email per mount (StrictMode-safe ref); `empty` and
  `failure` record nothing, so the next launch asks again.
- Answers: `drplay_sync_restore_answered` is a machine-only map
  `email -> "sync" | "later"` in `SYNC_STATE_KEYS` (therefore in
  `MACHINE_KEYS`), so the answer never travels. "Sync" = `setSyncEnabled(true)`
  then `runCycle("both", token)` — the existing engine, no merge or Worker
  change; the result is the shared sync status, exactly like "Sync now".
  "Later" keeps sync off. Escape/backdrop/X after the countdown are "Later".

## Known gap (deliberate)

An installation that synced before this feature shipped and then turned sync
OFF will be asked once. There is no per-account "this install has synced"
record, and machine-wide signals (last status, ETag cache, settings snapshot)
are not per-account, so the per-account answered map is the only honest input.

## Tests

`ConfirmDialog.test.tsx` (default behaviour unchanged, 5→0 label, every exit
blocked while counting, re-enable, reopen resets), `syncState.test.ts`
(per-account answers, garbage tolerance, machine-only key, `default` sentinel),
`syncRestore.test.ts` (newest stamp, parallel GETs without ETag, empty, one of
three, network/auth failure, stray 304, no network without token/Worker,
unusable stamps, client rejection), `SyncRestorePrompt.test.tsx` (every gate,
Sync/Later persistence, account switch, en/vi parity).

Note: jsdom + React 19 leaves one one-shot scheduler timer after render, so
"no timer without the prop" is asserted after draining timers
(`advanceTimersByTime(10s)` → `getTimerCount() === 0`), not at t=0.
