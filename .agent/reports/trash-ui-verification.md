# DrPlay Trash UI Upgrade — Independent Verification Report

Date: 2026-10-30 · Verifier: independent verification subagent (did not author the changes)
Method: read-only inspection of git diff + full source of changed files, grep-based consumer analysis, installed-dependency comparison (lucide-react), and scoped validation commands. No application code was modified.

---

## 1. Functional requirements

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 1 | Sticky header with exactly Name / Date added to Trash / Size; no Owner column | PASS | `TrashItemsContent.tsx:151-208` — exactly 3 `role="columnheader"` wrappers (`trash_col_name`, `trash_col_date_added`, `trash_col_size`) + select-all label + `aria-hidden` trailing spacer. `Owner` appears nowhere in the Trash UI (grep across `src/ui/Settings`). Header retains the pre-existing `sticky top-0 z-10` bar (extended, not duplicated — no double sticky offset). |
| 2 | Every column clickable, both directions; new column = default direction (Name asc, Date desc, Size desc); active click toggles | PASS | `sortTrashedItems.ts:13-20` `DEFAULT_TRASH_SORT_DIRECTION = { name: "asc", deletedAt: "desc", size: "desc" }`. `TrashScreen.tsx:386-393` `handleSortChange`: same key → toggle; new key → default direction. All 3 headers are native `<button type="button">` with onClick. Pinned by `Trash header sorting` tests (asc→desc→asc toggle; new-column default). |
| 3 | Active column shows blue circular directional indicator; inactive none | PASS | `SortIndicator` (`TrashItemsContent.tsx:36-60`): `rounded-full bg-brand-primary text-white` disc (brand blue `#4285f4`, `App.css:5`) + white arrow; arrow-up for asc, `rotate-180` for desc. Rendered only when `sortKey === key` (conditional render on all three columns). `aria-hidden="true"` so it is not announced. |
| 4 | aria-sort on columnheader wrappers; button keyboard semantics | PASS (note) | `ariaSortFor()` returns `ascending`/`descending` only on the active column, `"none"` otherwise — placed on the `role="columnheader"` wrapper spans, not the buttons. Buttons are native `<button type="button">` → Enter/Space activatable, focusable. **Note:** the columnheaders sit in a plain `div` list without `role="table"`/`role="row"` ancestors; aria-sort is on the correct role per ARIA, but full table semantics are not declared. Acceptable for a non-table list; minor a11y imperfection, not a requirement violation. |
| 5 | Default sort = Date added, newest first on mount | PASS | `TrashScreen.tsx:76-79` initial state `sortKey="deletedAt"`, `sortDirection=DEFAULT_TRASH_SORT_DIRECTION.deletedAt = "desc"`. Pinned by the "Date column is active by default with aria-sort descending" test and the "orders rows … desc by default" test (row order asserted without any click). |

## 2. Sorting correctness (`src/ui/Settings/sortTrashedItems.ts`)

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 6 | Name: natural/case-insensitive/numeric-aware, stable tie-break | PASS | `Intl.Collator(undefined, { numeric: true, sensitivity: "base" })` (lines 24-27) — same configuration as `useDriveListing`'s SORT_COLLATOR. Tests pin `"Track 10.mp3"` after `"track 2.mp3"` (numeric), `"Alpha"` before `"track 2"` (case-insensitive), and `"Same.mp3"`/`"same.MP3"` preserving original order in both directions (collator returns 0; `Array.prototype.sort` stability + explicit name tie-break for date/size keys). |
| 7 | Date: uses deletedAt chain; missing at END in both directions | PASS | `effectiveDeletedTime` = `deletedAt ?? trashedTime ?? modifiedTime` → `new Date(raw).getTime()`; `Number.isNaN` → missing. Missing/malformed rows return `1` regardless of direction (lines 64-68) — pinned by a test asserting identical order for asc AND desc with missing + malformed (`not-a-date`) rows. A dedicated test also verifies the sort key equals the displayed value across the fallback chain (trashedTime row vs modifiedTime row). |
| 8 | Size: numeric byte comparison; missing/malformed at END both directions; folders included | PASS | `Number(a.size)` with `valid = size !== undefined && size !== "" && Number.isFinite(bytes)` (lines 74-90) — `"999" < "1000"` compares numerically (test-pinned; a string comparison would invert). Missing/`"abc"`/folders → END in both directions (test-pinned both ways). Folders are not dropped: the folder-first branch runs before the size branch, so folders group first and sort among themselves by name tie-break (test-pinned). |
| 9 | Folder-first preserved; sort within groups; no input mutation | PASS | Lines 46-47 compare `mimeType === FOLDER_MIME` (imported from `driveApi` barrel → `driveTypes` — the single source of truth) before any key comparison, mirroring `sortDriveItems`. Test loops all 3 keys × 2 directions asserting folder first. `[...items].sort(...)` = copy-on-sort (line 43); test asserts the input array is unchanged; `TrashScreen.tsx:397` passes the hook's state array through and only consumes the returned copy. |

## 3. Timestamp handling

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 10 | deleteFile writes marker + timestamp in ONE PATCH; restoreFile nulls BOTH in one update; named constants | PASS | `driveFiles.ts:142-143` exports `DELETED_BY_DRPLAY_PROPERTY` / `DELETED_AT_PROPERTY`. `deleteFile` (`:156-166`) builds a single `metadata` object `{ trashed: true, appProperties: { [DELETED_BY_DRPLAY_PROPERTY]: "true", [DELETED_AT_PROPERTY]: new Date().toISOString() } }` → one PATCH. `restoreFile` (`:268-274`) sets both keys to `null` in one update (null-clearing is the documented Drive behavior DrPlay already relied on). Both write sites use the constants — no raw literals. **Note (pre-existing, outside the diff):** the read-side query in `useTrashedFiles.ts:34` still contains the literal `key='deletedByDrPlay'`; the in-code warning "never change the key" covers this, but wiring the constant into the query template would make it a true single source of truth. |
| 11 | Fields mask includes appProperties; mapping omit-when-absent (exactOptionalPropertyTypes) | PASS | `drivePagination.ts:133` mask = `nextPageToken,files(id,name,mimeType,size,modifiedTime,trashedTime,appProperties)`; `driveApi.test.ts` pin updated in the same change. `useTrashedFiles.ts:52-53`: `const deletedAt = f.appProperties?.deletedByDrPlayAt; if (deletedAt !== undefined) item.deletedAt = deletedAt;` — conditional assignment, never writes `undefined`. Test explicitly asserts `Object.prototype.hasOwnProperty.call(item, "deletedAt") === false` for a legacy item. `npx tsc --noEmit` clean (tsconfig has strict + exactOptionalPropertyTypes). |
| 12 | Fallback chain deletedAt → trashedTime → modifiedTime → "—"; modifiedTime documented as approximation; no fabrication | PASS | `TrashItemRow.tsx` `formatDeletedDate`: `deletedAt ?? trashedTime ?? modifiedTime`, empty string or `NaN` date → `"—"`. The old "Drive bumps it when the file is trashed via PATCH" claim is **removed**; `TrashItemRow.tsx:49-52` and `drivePagination.ts:117-123` both state modifiedTime is "ONLY AN APPROXIMATION … no official Drive doc states trashing bumps modifiedTime". Malformed dates render `—` (never fabricated). Pinned by 4 fallback-chain tests incl. the `—` case. |

## 4. Extension rendering

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 13 | Badge for files; absent for folders/hidden/extension-less; no truncation break; not part of name-sort key | PASS | `fileExtension` (`TrashItemRow.tsx:60-64`): `lastIndexOf(".")`, `dot <= 0` → `""` — so `.gitignore` (dot at index 0) and extension-less names yield nothing; folders short-circuit via `extension = isFolder ? "" : …` (`:112`). Tests pin `.mp3` shown; `.gitignore` / folder / extension-less → no `trash-extension` node. The badge span is rendered **inside** the name `<p className="flex-1 min-w-0 truncate …">` (`:148-158`), so name+badge truncate as one unit within the flex-1 column — no column misalignment possible; on very long names the badge can be truncated away with the name (graceful degradation, no overlap). The sort reads `item.name` from the data model; the badge is display-only DOM and cannot feed the comparator. |

## 5. Video icon correctness

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 14 | EXACT lucide-film artwork; required classes; currentColor; reuses isVideoFile; negative controls; folders/others unchanged | PASS | **Geometry cross-verified against the installed package** (see Cross-verification #3): `rect width=18 height=18 x=3 y=3 rx=2` + exactly 7 paths (`M7 3v18`, `M3 7.5h4`, `M3 12h18`, `M3 16.5h4`, `M17 3v18`, `M17 7.5h4`, `M17 16.5h4`) — identical to `lucide-react@1.22.0` `film.mjs`. `className="lucide lucide-film preview-icon w-4 h-4"` present; `stroke="currentColor"`, `fill="none"`, `strokeLinecap/Linejoin="round"`. Import is `import { isVideoFile } from "../../utils/audioQuery"` (`:12`) — no allowlist duplicated in the file (grep confirms the only extension list touched is the shared one). Branch order `isFolder → isVideoFile → Music` (`:140-146`). Tests pin: `movie.mkv` → film SVG with rect; `song.mp3` → Music; `notes.txt` and extension-less → no film SVG. Folder keeps amber `Folder fill="currentColor"`; non-folder non-video keeps `Music`. |

## 6. UI alignment & responsive behavior

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 17 | Header/row width classes match; narrow-width overlap risk | PASS (notes) | Row container: `flex h-12 items-center gap-3 px-3`; header container: `flex h-9 items-center gap-3 px-3` — identical grid tokens. Date column `hidden sm:block w-24 shrink-0` and Size column `w-16 shrink-0` are **byte-identical** between header (`TrashItemsContent.tsx:159-176`) and row (`TrashItemRow.tsx:159-164`). Trailing header spacer `w-[68px]` matches the row action cluster exactly: 2 × (p-2 padding 16px + w-4 icon 16px = 32px) + gap-1 4px = 68px; the cluster is always in the DOM (opacity-toggled), so the width is stable. Header Date label carries the same `hidden sm:block` as row dates (test-pinned). Name column uses `flex-1 min-w-0` + `truncate` in both. **Notes:** (a) the select-all *text* ("Select all"/"Unselect all", `shrink-0`) sits left of the header Name column, so the "Name" label starts further right than row names — a pre-existing trait of the bar, retained per the audit's explicit recommendation ("Keep the checkbox + select-all label on the left"); the right-aligned date/size columns still line up because their widths match exactly. (b) At very narrow widths the select-all text does not truncate but the Name column does (`min-w-0` + `truncate`) — degrades gracefully, no overlap. (c) Below `sm`, Date is hidden in header and row consistently. |

## 7. Regression risks

1. **Legacy-item UX (accepted by design):** items deleted before this feature have no `deletedByDrPlayAt`; they sort on `trashedTime` (shared drives) / `modifiedTime` (approximation) while new items sort on the exact timestamp. Mixing both in one list sorts on each row's *effective displayed date* — consistent with what the user sees, which is the stated contract ("sort key can never disagree with the visible value"). No data migration performed — as planned.
2. **Query/filter untouched:** the trash query still filters on `deletedByDrPlay` only (not the timestamp key) — legacy items remain visible. The `deletedByDrPlayAt` addition does not affect the filter.
3. **Property-count/size budget:** 2 of 30 private appProperties; 41 of 124 bytes per property — documented in-code, no cap risk from this change alone.
4. **`preview-icon` class** currently has no other consumer in the codebase (grep: only `TrashItemRow.tsx:86`). Harmless; presumably reserved for shared preview styling. Worth a glance if lint-staged style rules ever key on it.
5. **aria table hierarchy** (see §1 #4): if a future refactor wants full SR column navigation, wrap the list in `role="table"/"row"`. Not required by the spec.
6. **No full-suite/full-build run** per scoped-validation instruction; full gate remains for the end-of-session step.

## 8. Scoped test and validation results (real output)

| Command | Result |
|---|---|
| `npx.cmd vitest run TrashScreen.test.tsx useTrashedFiles.test.tsx driveApi.test.ts sortTrashedItems.test.ts trashBulkOps.test.ts` | **5 files passed, 169/169 tests passed** (5.16s). Per-file: TrashScreen 56/56 (16 suites), useTrashedFiles 8/8, sortTrashedItems 13/13, driveApi + trashBulkOps combined 92/92. |
| `npx.cmd tsc --noEmit` | Clean — zero errors. |
| `npx.cmd eslint` (12 changed files listed in the task) | Clean — zero errors, zero warnings. |
| `npx.cmd prettier --check` (14 changed files) | "All matched files use Prettier code style!" |
| `npm run i18n:check` (run via `npx.cmd i18next-cli extract --ci` + `status` because npm.ps1 is blocked by execution policy) | `extract --ci`: "No files were updated — Extraction complete" (CI mode = fails on missing keys; none). `status`: 390 keys found, 1 namespace, locales en+vi, **vi 100% (377/377 keys)**. |

New-test coverage observed: 13 unit tests for the comparator (both-direction missing-at-END, numeric size, folder-first × 6 combos, no-mutation, defaults map) + 10 new TrashScreen describes-entries for header sorting/a11y + 3 video-icon + 4 date-fallback + 2 extension-badge + 2 appProperties mapping tests.

## 9. Cross-verification notes (independent re-checks, ≥2 required)

1. **"No other component consumed TrashedItem shape that breaks" — VERIFIED.** Grepped `TrashedItem` across `src/`: consumers are exactly `useTrashedFiles.ts` (definition + mapping), `TrashScreen.tsx` (pass-through to sortedItems), `Trash/TrashItemsContent.tsx` and `sortTrashedItems.ts` (type-only imports), `sortTrashedItems.test.ts` (structural mirror). No component outside `src/ui/Settings/` references it; `deletedAt` is additive-optional, so no consumer could break. Also verified the only renderers of trash rows are `TrashItemRow` (used by `TrashItemsContent` and the tests) — `Skeleton.tsx` only mirrors its dimensions in comments.
2. **"All trash mutation flows untouched" — VERIFIED.** `git diff src/ui/Settings/TrashScreen.tsx` touches only: imports, sort-state declaration, `handleSortChange`, `sortedItems`, and the new props passed to `TrashItemsContent`. Zero diff hunks in `handleRestore` / `performDelete` / bulk restore / bulk delete / empty trash / confirm latch / Escape handler / focus management. `grep setSortKey|setSortDirection` shows the only writes are the initial state and `handleSortChange` — restores/deletes prune via `setItems(prev.filter(...))` (lines 169/189/217/222/252/283) and cannot reset sort. `driveFiles.ts` diff touches only the constants block + the two `appProperties` maps; `permanentlyDeleteFile` is untouched.
3. **"Exact SVG geometry matches the spec" — VERIFIED against the installed package, not memory.** Read `node_modules/lucide-react/dist/esm/icons/film.mjs` (v1.22.0, package.json confirms `^1.22.0`): `__iconNode` = rect `{width:"18", height:"18", x:"3", y:"3", rx:"2"}` + paths `M7 3v18`, `M3 7.5h4`, `M3 12h18`, `M3 16.5h4`, `M17 3v18`, `M17 7.5h4`, `M17 16.5h4` — attribute-for-attribute identical to `FilmIcon` in `TrashItemRow.tsx` (7 paths, same order).
4. **Bonus — lucide stub consistency:** `TrashScreen.test.tsx` mocks lucide-react with a fixed stub list; the film icon is inline SVG, so no stub entry was needed, and the test asserts the film node is a real `<svg>` with a `<rect>` (not the empty stub span) — internally consistent with the implementation choice.

## 10. VERDICT

**PASS-with-notes.**

All 17 requirement items verified PASS. No functional failures. Notes are non-blocking observations:

- Header Name column starts right of the select-all text (pre-existing bar layout, retained by design; date/size columns align exactly).
- `role="columnheader"` used without table/row role ancestors (aria-sort placement itself is spec-correct).
- `useTrashedFiles.ts:34` query keeps the pre-existing raw `'deletedByDrPlay'` literal instead of the new exported constant (outside the diff; documented warning exists in `driveFiles.ts`).
- `preview-icon` class is currently unique to the new icon.

Validation: 169/169 scoped tests, tsc clean, eslint clean (12 files), prettier clean (14 files), i18n extraction clean with vi at 100% (377/377).
