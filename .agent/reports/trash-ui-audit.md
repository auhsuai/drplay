# DrPlay Trash Implementation — Audit Report

Date: 2026-10-30 · Scope: existing Trash feature + My Drive reference implementation + Drive API timestamp research
Method: read-only code inspection of `D:\drplay` + official Google Drive API v3 docs (sources cited inline). No application code was modified.

---

## 1. Current architecture (Trash + My Drive reference)

### 1.1 Trash feature

The Trash is a **modal dialog** (`TrashScreen`), not a route. Entry point:

- `src/ui/TrashGate.tsx` — conditional gate; renders `TrashScreen` only when `showTrashScreen && token`. On logout (token → null) it closes the gate so a stale "open" intent cannot re-open the modal.

Composition (all under `src/ui/Settings/`):

```
TrashScreen (modal, owns ALL mutation + selection state)
├── useTrashedFiles (hook: fetch + loading + item mapping)
│     └── getTrashedFiles (drivePagination.ts, paged files.list)
├── TrashItemsContent (read-only list: skeleton / empty state / sticky select-all header / rows)
│     └── TrashItemRow (checkbox, icon, name, date, size, hover actions)
├── TrashActionBar (footer: bulk restore/delete when selection, else Cancel + Empty Trash)
├── trashBulkOps (runBulkOperation semaphore=5, removeIdsFromSelection, describeError, TRASH_MODULE)
└── ConfirmDialog (shared in-app confirmation for delete-item / empty-trash / bulk-delete)
```

State ownership is clean: `TrashItemsContent` and `TrashItemRow` are presentational; every mutation stays in `TrashScreen`.

### 1.2 My Drive reference implementation

- `src/ui/MainContent/MainContent.tsx:219-263` — sticky header chrome (`sticky top-0 z-20`, translucent bg + soft shadow) containing `TopNavigationBar` and `SelectionToolbar`.
- `src/ui/MainContent/components/TopNavigationBar.tsx` — back button, breadcrumb, search input, `SortDropdown` (options `name` / `modifiedTime` defaultDesc / `size`), New Folder button. **No column headers**: the My Drive list renders cards/rows via `VirtualizedSongList`/`SongCard`, there is no Google-Drive-style sticky column header (Name / Date / Size) anywhere in MainContent. `main-header-chrome` is the only sticky band.
- `src/hooks/useDriveListing.ts:30-78` — pure `sortDriveItems(items, sortOption, collator, cachedTitle)`: folders always first (`a.isFolder && !b.isFolder → -1`), then switch on `name desc` / `modifiedTime( desc)` / `size( desc)` with `Intl.Collator(numeric, sensitivity: base)` tie-break; copy-on-sort; frozen name/modifiedTime/size tie-break asymmetry documented in-code.
- `src/ui/components/SortDropdown.tsx` — APG menu-button split control (arrow toggle + menu), roving tabindex, `defaultDesc` per option.
- `src/hooks/useDriveListing.sortDriveItems.test.ts` and `TopNavigationBar.sort.test.tsx` pin the sorting contract.

**Important distinction**: the requested new Trash header (Google Drive style sticky column header with Name / Date added / Size) has **no existing analog** — the current Trash sticky header is select-all-only (see §3.1). My Drive's header is a toolbar, not a column header. The new header must be built fresh in `TrashItemsContent`, reusing design tokens (rounded-xl, `bg-white dark:bg-[#121212]`, `border-gray-200 dark:border-[#2A2A2A]`, `text-xs font-medium text-gray-500`, tabular-nums) rather than copied from MainContent.

### 1.3 Icon conventions

- Folder: lucide `Folder` with `fill="currentColor"` on amber background (`bg-amber-100 dark:bg-amber-900/30 text-amber-500`) — used identically in `TrashItemRow.tsx:91-98` and `SongCard.tsx:171-192`.
- Files: `TrashItemRow` renders lucide `Music` for **every non-folder** (line 96) — including videos. `SongCard` also defaults to `Music` (with cover-art image when available).
- Video-specific icon already exists in repo: lucide `Film` in `src/ui/components/MoreMenu/menuIcons.ts:9,53` (`[MENU_IDS.videoTrack]: Film`). No inline SVG film icon exists yet; the new Film artwork must be added per implementation spec.
- Media classification: `src/utils/audioQuery.ts` is the **single source of truth** (see §4/D below).

### 1.4 Design tokens / i18n conventions

- i18n: `src/i18n.ts` — two locales only: **`en` and `vi`**, resources at `src/locales/en/translation.json` and `src/locales/vi/translation.json`, single `translation` namespace, flat dotted keys grouped by prefix (`settings.trash*`, `settings.restore`, `settings.empty_trash*`, `common.*`, `sort.*`). Plurals use i18next `_one`/`_other` suffixes (e.g. `settings.empty_trash_error_count_one/_other`). Missing-key tracking is dev-only; `npm run i18n:check` (i18next-cli) validates in CI.
- Toasts: `showErrorToast` / `showSuccessToast` from `src/utils/simpleToast`; error logging via `captureError({level, source, message})` from `src/utils/errorLog`, with module constants (`TRASH_MODULE = "TrashScreen"`, `DRIVE_MODULE`).
- Error messages are never raw bodies: sanitized `describeError(e)` + fixed i18n keys; PII/file-ids redaction conventions throughout (`driveFiles.ts` comments).

---

## 2. Relevant source-file paths (exact file:line for key symbols)

| Symbol / concern | Location |
|---|---|
| Trash modal root (state owner) | `src/ui/Settings/TrashScreen.tsx:48` (`TrashScreen`), PendingConfirm type `:30-33`, selection state `:65-78`, Escape handler `:111-122`, focus mgmt `:87-103`, restore `:152-168`, per-row delete `:172-188`, empty trash `:194-223`, bulk restore `:229-259`, bulk delete `:261-289`, shared confirm latch `:300-318` |
| Trash list (skeleton/empty/header/rows) | `src/ui/Settings/Trash/TrashItemsContent.tsx:24`; sticky select-all header `:62-93`; empty state `:53-59`; skeleton `:41-52` |
| Trash row | `src/ui/Settings/TrashItemRow.tsx:54`; `formatSize` `:37-42`; `formatDeletedDate` (trashedTime→modifiedTime fallback) `:46-52`; icon branch (Music for all non-folders) `:90-98`; hover actions `:110-141` |
| Trash footer | `src/ui/Settings/Trash/TrashActionBar.tsx:18` (bulk buttons `:37-68`, empty trash `:84-95`) |
| Fetch hook | `src/ui/Settings/useTrashedFiles.ts:17` (`useTrashedFiles`); **query string with appProperties filter `:28-30`**; item mapping `:34-49`; abort/stale-guard `:64-80`; `TrashedItem` model `:8-15` |
| **Soft delete (sets marker)** | `src/utils/driveFiles.ts:142-164` — `deleteFile`: PATCH `{"trashed":true,"appProperties":{"deletedByDrPlay":"true"}}`; **exact marker set at driveFiles.ts:149-152** |
| **Restore (clears marker)** | `src/utils/driveFiles.ts:247-268` — `restoreFile`: PATCH `{"trashed":false,"appProperties":{"deletedByDrPlay":null}}` (null clears; driveFiles.ts:251-256) |
| Permanent delete | `src/utils/driveFiles.ts:278-292` — `permanentlyDeleteFile`: DELETE |
| Barrel | `src/utils/driveApi.ts` (re-exports driveTypes/driveHttp/driveFiles/driveConfig/driveQuota) |
| Trash listing (fields mask, orderBy) | `src/utils/drivePagination.ts:119-132` — `getTrashedFiles`: fields `nextPageToken,files(id,name,mimeType,size,modifiedTime,trashedTime)`, `orderBy=folder,name`, generic `fetchAllPages` `:21-58` (page size from `driveConstants.PAGINATION_PAGE_SIZE`, cap `MAX_PAGINATION_PAGES=10` at `:9`) |
| Item types | `src/utils/driveTypes.ts:4-19` (`DriveFileItem` incl. optional `trashedTime` with shared-drives-only doc note) |
| Media extension allowlists | `src/utils/audioQuery.ts:33-51` `PLAYABLE_AUDIO_EXTENSIONS`; `:74-90` `PLAYABLE_VIDEO_EXTENSIONS`; predicates `hasVideoExtension` `:197-200`, `isVideoFile` `:219-224`, `isVideoNameNoise` `:208-213`, `hasAudioExtension` `:192-195`, `isAudioFile` `:231-236` |
| My Drive sorting | `src/hooks/useDriveListing.ts:30-78` (`sortDriveItems`); collator `:15-18` |
| My Drive header/toolbar | `src/ui/MainContent/components/TopNavigationBar.tsx:29`; sort options `:64-68`; `src/ui/components/SortDropdown.tsx:24` |
| MainContent sticky chrome | `src/ui/MainContent/MainContent.tsx:219-263` |
| Song card icon logic | `src/ui/MainContent/components/SongCard.tsx:170-193` (cover → Folder → Music) |
| Film icon precedent | `src/ui/components/MoreMenu/menuIcons.ts:9,53` |
| Bulk op helper | `src/ui/Settings/trashBulkOps.ts:15-41` (`runBulkOperation`, concurrency 5), `:45-52` (`removeIdsFromSelection`) |
| Loading skeleton | `src/ui/components/Skeleton.tsx` (`SkeletonRowList`, `variant="trash"`) |

### Test files

| File | Covers |
|---|---|
| `src/ui/Settings/TrashScreen.test.tsx` (1130 lines) | skeleton loading (6 rows, status region, no empty-flash via Profiler), flat row layout, 30-day note, `—` fallbacks, hover/focus action reveal, selection + select-all + indeterminate, bulk restore/delete partial failure, confirm cancel, double-click-once latch, empty trash partial failure, per-row restore concurrency, per-row delete + Escape-cancel + failure, debug triggers (TRASH_EMPTY/SKELETON), dialog a11y + Escape guards, row semantics, metadata columns (size/date + `—`) |
| `src/ui/Settings/useTrashedFiles.test.tsx` | stale-response discard on token change, abort on token change/unmount, loading reset, **metadata mapping pass-through (size/modifiedTime/trashedTime) — line 171-212** |
| `src/utils/driveApi.test.ts` | `getTrashedFiles pagination` (1109-1259): multi-page aggregation, **`orderBy=folder,name` pinned (1186-1192)**, **fields mask pinned (1199-1207)**, status error, page cap, abort; `deleteFile/restoreFile` malformed-body + path-encoding (765-960) |
| `src/ui/Settings/trashBulkOps.test.ts` | bulk failure log format, bounded concurrency |
| `src/hooks/useDriveListing.sortDriveItems.test.ts` | sortDriveItems contract |
| `src/utils/audioQuery.test.ts` | allowlist predicates incl. negative controls (`.wvx`, `.mka`, no-extension, mime-not-authoritative) |

---

## 3. Existing behavior

### 3.1 Trash list header (exact current markup)

`TrashItemsContent.tsx:62-93` — a **sticky, select-all-only** bar (no column labels):

```tsx
<div className="sticky top-0 z-10 flex h-9 items-center border-b border-gray-200 bg-white px-3
                dark:border-[#2A2A2A] dark:bg-[#121212]">
  <label className="flex items-center gap-2 cursor-pointer">
    <span className="relative inline-flex shrink-0">
      <input ref={(el) => { if (el) el.indeterminate = someSelected; }}
             type="checkbox" checked={allSelected} onChange={onToggleAll} className="peer …" />
      <Check … /> {someSelected && <Minus … />}
    </span>
    <span className="text-xs font-medium text-gray-500">
      {allSelected ? t("settings.trash_unselect_all") : t("settings.trash_select_all")}
    </span>
  </label>
</div>
```

### 3.2 Row layout

`TrashItemRow.tsx:66-143` — flat `h-12` div (`data-testid="trash-row"`), hairline `border-b`:
1. custom checkbox (peer + `Check` overlay, aria-label = file name);
2. 8×8 icon tile — amber Folder (fill) or brand `Music` for **every non-folder**;
3. `flex-1 truncate` name;
4. date span `hidden sm:block w-24` — `formatDeletedDate` = `trashedTime ?? modifiedTime`, `toLocaleDateString()`, `—` when missing/invalid;
5. size span `w-16 text-right` — `formatSize` (Drive int64-as-string → `formatBytes`, `—` for folders/malformed);
6. hover/focus-revealed action cluster: Restore (`RefreshCw`/spinner) + Delete (`Trash2`/spinner), both `disabled={isBusy}`.

### 3.3 Selection, restore, delete flows

- Selection: `Set<string>` in `TrashScreen` (`selectedIds`); row checkbox toggles; header checkbox = select-all/unselect-all with **native indeterminate** for partial (`TrashItemsContent.tsx:66-85`); `allSelected`/`someSelected` derived at `TrashScreen.tsx:77-78`. Selection is always active (no separate selection mode).
- Per-row restore: `handleRestore` (`TrashScreen.tsx:152-168`) → `restoreFile(token,id)`; removes row from list; dispatches `window CustomEvent("refresh-drive")`; failure → `captureError("restore-failed")` + `settings.restore_error` toast.
- Per-row delete: opens shared `ConfirmDialog` (`PendingConfirm`), then `performDelete` (`:172-188`) → `permanentlyDeleteFile`; prunes id from selection; failure → `trash_delete_error` toast + `delete-item-failed` log.
- Bulk restore/delete: `runBulkOperation` (semaphore 5, `Promise.allSettled`), partial-failure handling removes only succeeded ids from list/selection, per-count error toasts (`*_error_count` plural keys). One shared confirm dialog with a synchronous double-click latch (`confirmInFlightRef`, `:300-318`) and busy mirroring (`isConfirmOperating`, `:328-334`).
- Empty Trash: bulk-deletes every listed id (NOT Drive `files.emptyTrash`); full success → success toast + `onClose()`; partial → count toast, list pruned, stays open. Confirm guard `itemCount === 0 || isEmptying`.
- Escape: window-capture handler closes the modal, suppressed while confirm dialog open or an action is in flight (`:111-122`); dialog focus trap basics per APG (`:87-103`).
- Loading: skeleton-first (`isLoading` starts `true`); 6 `SkeletonRowList variant="trash"` rows in a `role="status"` region; empty-flash regression pinned by a Profiler test.

### 3.4 My Drive sorting behavior (reference)

- `sortDriveItems`: folders first, then `name desc` (collator on cached title) / `modifiedTime asc|desc` (numeric, collator tie-break on raw title) / `size asc|desc` (numeric on `a.size||0`, collator tie-break). Copy-on-sort, unknown options fall to name.
- `SortDropdown` options: `name` / `modifiedTime` (defaultDesc) / `size` — labels `sort.name`, `sort.date`, `sort.size`.
- Drive-side trash listing already orders `orderBy=folder,name` (server-side), pinned by test.

---

## 4. Confirmed problems

1. **Wrong deleted-date for My Drive items (critical correctness gap).** `trashedTime` is an output-only field **populated only for shared-drive items** (see §6 research). For My Drive files it is absent, so every row silently falls back to `modifiedTime` (`TrashItemRow.tsx:46-52`) — i.e. the "deleted date" column actually shows the *content modification* date, which can be months/years off from the deletion date. The in-code comments (`TrashItemRow.tsx:44-45`, `drivePagination.ts:117-118`) acknowledge this but describe the modifiedTime fallback with an **unverified claim** ("Drive bumps it when the file is trashed via PATCH") — no official source states trashing bumps `modifiedTime` (see §6). The comment must not be treated as a guarantee.
2. **All non-folder rows show the Music icon**, including videos (`TrashItemRow.tsx:96`). Videos exist in DrPlay's domain (video allowlist + Film icon precedent in `menuIcons.ts`), so a deleted video is misrepresented.
3. **No sticky column header.** Current sticky bar has select-all only; the requested Google-Drive-style Name / Date added / Size header does not exist (also confirmed distinct from the My Drive toolbar header — no shared component to reuse, only tokens).
4. **Legacy items deleted by other apps are invisible in Trash by design** — query filters `appProperties has { key='deletedByDrPlay' and value='true' }` (`useTrashedFiles.ts:29`). This is intentional scope, but it means the fallback timestamp chain must also handle items whose marker exists without any timestamp.
5. Minor: `formatDeletedDate` uses `toLocaleDateString()` (locale-dependent output, no test pinning timezone/locale independence — currently only `new Date(...).toLocaleDateString()` equality in tests, so it is test-safe but fragile for future assertions).
6. Minor: `deleteFile`'s JSDoc says "Permanent deletion is never used from the UI" (`driveFiles.ts:136-137`) — stale doc, contradicted by `permanentlyDeleteFile` usage in TrashScreen (per-row/bulk/empty flows).

---

## 5. Recommended implementation (smallest safe scope)

All changes scoped to 4 product files + 2 test files (+1 optional helper file); no Drive-auth, worker, SW, or storage changes.

### 5.1 Timestamp (see §6 for rationale)

1. `src/utils/driveFiles.ts` — in `deleteFile` add `deletedByDrPlayAt` to the same `appProperties` map already being PATCHed (one metadata update, value = `new Date().toISOString()` ≈ 24 chars). In `restoreFile` clear both keys (`deletedByDrPlay: null, deletedByDrPlayAt: null`) — appProperties entries with null values are cleared per Drive docs, and DrPlay already relies on exactly this behavior for `deletedByDrPlay`.
2. `src/utils/driveTypes.ts` — add `appProperties?: Record<string, string>` to `DriveFileItem`.
3. `src/utils/drivePagination.ts` — extend `getTrashedFiles` fields mask to `…,trashedTime,appProperties` (keeps nextPageToken first; the pinned test asserts the mask, so update it in the same change).
4. `src/ui/Settings/useTrashedFiles.ts` — map `f.appProperties?.deletedByDrPlayAt` into the item model as optional `deletedAt` (omit when absent per `exactOptionalPropertyTypes`).
5. `src/ui/Settings/TrashItemRow.tsx` — `formatDeletedDate` fallback chain: `deletedAt → trashedTime → modifiedTime → "—"`. Do **not** claim the modifiedTime tier is "the trashed time"; document it as an approximation, per §6.

No migration is needed: legacy items simply lack `deletedByDrPlayAt` and flow through the fallback.

### 5.2 Row icon

`src/ui/Settings/TrashItemRow.tsx` — classify with the **existing** predicate: `import { isVideoFile } from "../../utils/audioQuery"` and branch `isFolder ? Folder : isVideoFile(item.mimeType, item.name) ? <FilmSVG/> : <Music/>`. Reuse `isVideoFile` (not `hasVideoExtension` directly) for call-site symmetry with the rest of the app; do **not** duplicate the allowlist or add a new classification module. Unknown extensions (`movie` no-ext, `.mka`, `.wvx`) stay non-video by existing tests (`audioQuery.test.ts:347-371`). The inline Film SVG artwork is supplied at implementation time (exact artwork provided in implementation phase).

### 5.3 Sticky column header

`src/ui/Settings/Trash/TrashItemsContent.tsx` — extend the existing sticky bar (`:62-93`) into a 3-column Google-Drive-style header rather than adding a second sticky element (two sticky bars would double the offset for rows). Keep the checkbox + select-all label on the left; add column labels aligned to the row grid (Name flex-1, Date `w-24 hidden sm:block`, Size `w-16`), same `text-xs font-medium text-gray-500` token family, `aria-hidden` decorative labels or proper `<th scope>` semantics per chosen markup. Align via the same width classes as `TrashItemRow` so columns line up exactly (shared width constants are acceptable if trivially small; prefer literal duplication over premature abstraction for a 3-column match).

### 5.4 Tests (also see §7)

Update the pinned masks/expectations in place: `driveApi.test.ts` fields-mask test, `TrashScreen.test.tsx` icon stub list (add `Film` if the artwork is an SVG component; a raw inline `<svg>` needs no stub), `useTrashedFiles.test.tsx` mapping test (add appProperties pass-through cases).

---

## 6. Timestamp handling recommendation (with web-research citations + lifecycle table)

### 6.1 Research findings (verified 2026-10-30)

| Question | Finding | Source |
|---|---|---|
| Does `files.list`/`files.get` return `trashedTime` for My Drive files? | **No.** `trashedTime` is "Output only. The time that the item was trashed (RFC 3339 date-time). **Only populated for items in shared drives.**" Applies to both `files.list` and `files.get` (field is on the File resource). In v2 the field was called `trashedDate`. The `trashed`/`explicitlyTrashed`/`trashingUser` fields have their own population rules; `trashed` itself IS populated for My Drive. | REST Resource: files — https://developers.google.com/workspace/drive/api/reference/rest/v3/files ; Shared drive vs My Drive differences — https://developers.google.com/workspace/drive/api/guides/shared-drives-diffs ("The following fields in the files resource are only populated for files located within a shared drive: … trashedTime … If you're using the older Drive API v2, this field is called trashedDate") |
| Since which API version? | Available since Drive API **v3** (v2 equivalent: `trashedDate`, per the shared-drives-diffs guide). The field is documented in the current v3 reference (pages last updated 2026-07). | same as above |
| appProperties limits | Max **100 properties per file total** (all sources); max **30 public** (`properties`); max **30 private per app** (`appProperties`); **124 bytes per property (key + value, UTF-8)**. There is **no 30-byte value limit** — the 30 figure is the *count* cap per app. `appProperties` are **private to the requesting app** (visible only via an authenticated request from the same OAuth client; not visible to other apps); `properties` are visible to all apps. Private properties require an OAuth token (API keys cannot read them). Setting a value to `null` **clears** the entry in update requests. | Add custom file properties — https://developers.google.com/workspace/drive/api/guides/properties (and https://developers.google.com/drive/api/v3/properties) ; File resource — https://developers.google.com/workspace/drive/api/reference/rest/v3/files ("Entries with null values are cleared in update and copy requests… private to the requesting app") |
| Does trashing update `modifiedTime`? | **Not documented anywhere official.** `modifiedTime` = "The last time the file was modified by anyone"; the docs say *setting* `modifiedTime` in an update also updates `modifiedByMeTime`, and v2 had `modifiedDateBehavior` to control bumping — but no page states that `files.update {trashed:true}` bumps `modifiedTime`. DrPlay's in-code comment claiming "Drive bumps it when the file is trashed via PATCH" is an **unverified assumption**; treat the modifiedTime fallback as an approximation of unknown accuracy. | File resource — https://developers.google.com/workspace/drive/api/reference/rest/v3/files (modifiedTime definition) ; v2 files.update (modifiedDateBehavior) — https://developers.google.com/workspace/drive/api/reference/rest/v2/files/update ; Trash/delete guide — https://developers.google.com/workspace/drive/api/guides/delete |
| Does `files.update` support adding appProperties? | **Yes** — the properties guide shows exactly this: "To add or update properties restricted to your app, use the `files.update` method to set the `appProperties` field". DrPlay already does this (PATCH with appProperties at `driveFiles.ts:147-161`, `:251-265`). | https://developers.google.com/workspace/drive/api/guides/properties |

Note: DrPlay's Trash is My-Drive-scoped in practice (the app lists My Drive content), so the shared-drives-only `trashedTime` restriction directly hits the current UI.

### 6.2 Size check: `deletedByDrPlayAt` ISO-8601 value

- Key `deletedByDrPlayAt` = 17 ASCII bytes. Value `new Date().toISOString()` = `"2026-10-30T12:34:56.789Z"` = 24 ASCII bytes. Total = **41 bytes ≤ 124-byte limit** (headroom ~83 bytes). Property count: +1 private property per file (DrPlay currently uses 1 of its 30 private slots → 2 of 30). Safe.
- ISO-8601 string round-trips losslessly through `new Date(...)` and sorts lexicographically. No risk of the count/bytes caps being hit by this change alone.

### 6.3 Lifecycle table (proposed `deletedByDrPlayAt`)

| Event | Drive mutation | appProperties after | Timestamp shown in Trash |
|---|---|---|---|
| Soft delete (deleteFile) | PATCH `{trashed:true, appProperties:{deletedByDrPlay:"true", deletedByDrPlayAt:<ISO now>}}` — single update | `deletedByDrPlay="true"`, `deletedByDrPlayAt="2026-…Z"` | `deletedAt` (exact) |
| Trash fetch (getTrashedFiles) | fields mask adds `appProperties` | (read-only) | row maps `appProperties.deletedByDrPlayAt` → `deletedAt` |
| Restore (restoreFile) | PATCH `{trashed:false, appProperties:{deletedByDrPlay:null, deletedByDrPlayAt:null}}` — single update | both cleared | — |
| Delete again after restore | same as soft delete (overwrite with latest time) | fresh `deletedByDrPlayAt` | latest deletion time |
| Legacy item (marker, no timestamp) | none (item predates change) | `deletedByDrPlay="true"` only | fallback chain: `deletedAt` → `trashedTime` (shared drives only) → `modifiedTime` (approximation) → `—` |
| Item trashed from Drive Web UI by the user (no DrPlay marker) | n/a | no marker | not listed (existing query scope — unchanged) |

### 6.4 What NOT to promise

- Do not claim `modifiedTime` equals the trashed time — unverified (§6.1). Label it an approximation in code comments and docs; prefer omitting (render `—`) over asserting a wrong date is not required — the chain keeps it as the last-resort tier because a rough date beats an empty column, but the comment must say "approximation".
- Do not claim `trashedTime` availability on My Drive; keep it only as the middle fallback tier (it is correct when present, i.e. shared drives).
- No timestamp guarantee exists for `files.emptyTrash`; irrelevant here since DrPlay implements empty-trash as per-item permanent deletes.

---

## 7. Required tests (narrow list, mapped to existing test files)

1. **`src/utils/driveApi.test.ts` → `getTrashedFiles pagination`**
   - Update the fields-mask pin (line 1199-1207) to expect `…,trashedTime,appProperties`.
   - Keep/extend the `orderBy=folder,name` pin untouched.
2. **`src/ui/Settings/useTrashedFiles.test.tsx` → "metadata mapping" describe**
   - Forwards `appProperties.deletedByDrPlayAt` as `deletedAt` when present.
   - Omits `deletedAt` when `appProperties` is absent (exactOptionalPropertyTypes — must not write `undefined`).
3. **`src/ui/Settings/TrashScreen.test.tsx`**
   - Row renders the Film icon for a recognized video extension (e.g. `movie.mkv`) and Music for `song.mp3`; **negative control**: unknown extension (`notes.txt` or extension-less) does NOT get the Film icon.
   - Deleted-date column: `deletedAt` preferred over `trashedTime`/`modifiedTime`; legacy item (no `deletedAt`) falls back; missing everything renders `—`. (Mirrors the existing "metadata columns" describe at lines 1079-1130.)
   - Existing skeleton/selection/bulk/confirm/a11y suites must stay green unchanged (they pin behaviors the new header/icon must not break — e.g. the select-all indeterminate test, the `—` count test `getAllByText("—")).toHaveLength(2)` will need updating only if the header adds visible `—` text; prefer column labels that avoid `—`).
4. **`src/utils/audioQuery.test.ts`** — no changes required (predicates already covered incl. negative controls); referenced here to justify reuse of `isVideoFile`.

---

## 8. Potential regression risks

1. **Fields-mask test drift**: two tests pin the exact `fields=`/`orderBy=` URL (`driveApi.test.ts:1186-1207`); changing the mask without updating them breaks the suite — update in the same commit as `drivePagination.ts`.
2. **TrashScreen icon stub list**: `TrashScreen.test.tsx:25-41` mocks lucide-react with an explicit icon list; if the Film icon is implemented as a lucide import it must be added to the stub list or all icon-swap tests (spinner detection via className) can fail oddly.
3. **exactOptionalPropertyTypes**: mapping `deletedAt: f.appProperties?.deletedByDrPlayAt` directly would write `undefined` into the optional field — follow the existing omit-if-absent pattern (`useTrashedFiles.ts:41-47`) or compile fails.
4. **Header/row column misalignment**: the new header must reuse the row's exact width classes (`w-24 hidden sm:block`, `w-16`); a mismatch is a visual-only break with no test net — verify against the row markup, and mind `px-3` padding parity (header `px-3` vs row `px-3`).
5. **Second sticky element**: adding a *separate* sticky header below the select-all bar would double the sticky offset for rows and break the "sticky top-0 z-10" contract; extend the existing bar instead.
6. **Restore clearing semantics**: appProperties null-clearing is documented behavior DrPlay already depends on for `deletedByDrPlay` (`driveFiles.ts:251-256`); forgetting to null `deletedByDrPlayAt` on restore would leak a stale timestamp visible if the user re-trashes from Drive Web UI and DrPlay re-deletes later (overwrite path) — keep both keys in lockstep in both `deleteFile` and `restoreFile`.
7. **Query stability**: the trash query filters on `appProperties has { key='deletedByDrPlay' … }` (`useTrashedFiles.ts:29`); adding a *second* key does not affect the filter, but do not switch to filtering on the timestamp key (legacy items would vanish).
8. **Locale-dependent date rendering**: `toLocaleDateString()` output varies by environment; any new test asserting an exact string must use the same `new Date(raw).toLocaleDateString()` expression (existing pattern) rather than a hardcoded date string.
9. **`npm run build` is repository-wide** (`tsc && vite build`) — do not use it as a scoped check during this change; use the targets in §9.

---

## 9. Concrete implementation checklist (ordered, each item small and verifiable)

1. `driveTypes.ts` — add `appProperties?: Record<string, string>` to `DriveFileItem` (type-only; zero behavior). Verify: `npx tsc --noEmit`.
2. `driveFiles.ts` `deleteFile` — add `deletedByDrPlayAt: new Date().toISOString()` next to `deletedByDrPlay` in the same `appProperties` map. Verify: read diff; `npx tsc --noEmit`.
3. `driveFiles.ts` `restoreFile` — add `deletedByDrPlayAt: null` next to `deletedByDrPlay: null`. Verify: `npx tsc --noEmit`.
4. `drivePagination.ts` — append `,appProperties` to the `getTrashedFiles` fields mask; update the comment block above it (remove the "Drive bumps modifiedTime via PATCH" claim; state the fallback chain + approximation tier). Verify: update + run `npx vitest run src/utils/driveApi.test.ts`.
5. `useTrashedFiles.ts` — map `appProperties?.deletedByDrPlayAt` → optional `deletedAt` on `TrashedItem` (omit-when-absent pattern); extend the mapping test in `useTrashedFiles.test.tsx` (present + absent cases). Verify: `npx vitest run src/ui/Settings/useTrashedFiles.test.tsx`.
6. `TrashItemRow.tsx` — extend `TrashItemData` with `deletedAt?`; change `formatDeletedDate` chain to `deletedAt ?? trashedTime ?? modifiedTime` with the "approximation" comment; add the video branch using `isVideoFile(item.mimeType, item.name)` + inline Film SVG (artwork per implementation spec). Verify: `npx tsc --noEmit`; targeted vitest next step.
7. `TrashScreen.test.tsx` — add Film/Music/negative-control icon tests + deleted-date fallback tests; add `Film` to the lucide stub list if implemented as a component. Verify: `npx vitest run src/ui/Settings/TrashScreen.test.tsx`.
8. `TrashItemsContent.tsx` — extend the existing sticky select-all bar with the Name / Date added / Size column labels aligned to row widths (`flex-1` / `w-24 hidden sm:block` / `w-16`); add i18n keys (e.g. `settings.trash_col_name`, `settings.trash_col_date`, `settings.trash_col_size`) to **both** `src/locales/en/translation.json` and `src/locales/vi/translation.json`. Verify: `npx vitest run src/ui/Settings/TrashScreen.test.tsx`; `npm run i18n:check`.
9. Scoped checks (per repo conventions — `build` is repository-wide, avoid): `npx tsc --noEmit`; `npx vitest run src/ui/Settings/TrashScreen.test.tsx src/ui/Settings/useTrashedFiles.test.tsx src/utils/driveApi.test.ts src/ui/Settings/trashBulkOps.test.ts`; `npx eslint src/ui/Settings/TrashItemRow.tsx src/ui/Settings/Trash/TrashItemsContent.tsx src/ui/Settings/useTrashedFiles.ts src/utils/driveFiles.ts src/utils/drivePagination.ts src/utils/driveTypes.ts`.
10. Final full gate (once, end of session): `npx vitest run` + `npm run build`; confirm `npx prettier --check` on touched files (lint-staged runs prettier on commit via husky).
