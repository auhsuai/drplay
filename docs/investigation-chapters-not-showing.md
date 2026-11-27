# Debug: chapter bands not showing

Investigated 2026-11-27 against the user's running app.

## What is confirmed working

| Layer | Evidence |
|---|---|
| Rust reader | 53/53 tests; real-file probe read 6 chapters from the byte-exact layout in **4,629 bytes** |
| Classifier | 115/115 tests; the user's real 6 chapters map to `intro, intro, null, null, outro, preview` |
| Blog `block_on` panic | Fixed + committed (`e45a3b59`), regression test reproduces the original panic |
| Dexie schema | v14 migrated — the `chapters` store **exists** in the user's LevelDB |
| Track.size | Populated (`toSize` from the Drive row) |
| getProxyPort | Delegates to `ensureProxyPort`, the same call `loadTrack` makes |
| Hook mounted | `usePlayerSkipSegments()` called from `usePlayer.ts:151` |
| Bands | `buildChapterBands` paints only non-null `kind`, into the shared marker layer |

## What is NOT confirmed

The `chapters` store exists but contains **zero rows** — not even a negative
`status: "none"`. That means `read_chapters` has never completed a write on this
machine, in either direction.

So the failure is between `first-audio` firing and the cache write.

## Leading hypotheses, in order

1. **`first-audio` never reaches the handler.** The listener is created in a
   `useEffect` at hook mount. If the very first load's `first-audio` is emitted
   before that effect runs, the read never starts for that load — and a
   subsequent load would work. Testable by loading a second track.
2. **`read_chapters` rejects with an unknown code.** `errorCodeOf(err)` maps an
   unmapped rejection to `unknown-error` → `retryable` → **not cached**, so a
   silent "never wrote anything" is consistent with this.
3. **`fileSize` arrives as `0`.** `fetchChapterDtos` sends `input.fileSize ?? 0`;
   Rust returns `NoChapters` for `len == 0`, which WOULD cache a negative row —
   so this is ruled out by the empty store (a negative row would exist).

## How to confirm, without guessing

Run the app with INFO logging and reproduce:

```powershell
cd D:\drplay
$env:DRPLAY_LOG_LEVEL="info"; cmd /c "npm run tauri dev"
```

Then play a chaptered file and look for:

- `[chapters] reading <N> bytes as Matroska` — the command ran
- `[chapters] track <id>: <code> (<detail>)` — the command failed, with its reason
- nothing at all — the command never ran (hypothesis 1)

Frontend side: the error log (`captureError`) writes to `db.errorLogs`, visible
in the app's error-log screen, and would carry `port-failed` /
`chapters-failed`.

## Note

`D:\drplay` (the worktree the user is actually running) is a separate checkout
from `D:\drplay-pending-issues`. Both carry the fix, but they are different
working trees — a commit in one is not automatically in the other. The running
process is `D:\drplay\src-tauri\target\debug\drplay.exe`, built 21:05 today.
