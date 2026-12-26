# My Drive Tab — Trash-Style Sortable Header + Film Icon — Audit Report

Date: 2026-10-30 · Scope: My Drive tab (main file browsing list) — enabling a safe implementation of the Trash-screen treatment (sortable sticky column header, blue circular indicator, aria-sort, folders-first comparator, lucide-film video icon, date/size columns).
Method: read-only code inspection of `D:\drplay`. Reference implementations read first: `.agent/reports/trash-ui-audit.md` (§1.2, §5), `src/ui/Settings/sortTrashedItems.ts`, `src/ui/Settings/Trash/TrashItemsContent.tsx`. No application code was modified.

---

## 1. Current architecture (list layout, virtualization, selection, menus)

### 1.1 Composition

```
TabContentRouter (owns sortOption → driveStore.setSortOption + LS persist)
└── MainContent (props: sortOption, onSortChange)
    ├── main (THE scroll element, overflow-y-auto)         MainContent.tsx:197-199
    │   ├── [data-testid=main-header-chrome] sticky top-0 z-20   :219-263
    │   │   ├── TopNavigationBar (back / breadcrumb / search / SortDropdown / New Folder)
    │   │   └── SelectionToolbar (select-all / bulk move / bulk delete — selection mode only)
    │   ├── [data-drop-region] pl-8 pr-4 pb-6 pt-4         :265-332
    │   │   ├── skeleton | empty-state | VirtualizedSongList + PaginationControls
    │   ├── BulkDeleteConfirmModal, NewFolderModal
```

State ownership mirrors Trash: `VirtualizedSongList` and `SongCard` are presentational; listing/sort/selection/pagination live in `useDriveExplorer` (composed from `useDriveListing` + `useDriveSearch` + `useDriveOnDemandFetch` + `useDriveBulkOps`).

### 1.2 Sort state — THE key difference from Trash

- Trash owns local `sortKey`/`sortDirection` state in `TrashScreen` (TrashScreen.tsx:76-77, 386-393).
- My Drive sort state is a **single zustand string** `driveStore.sortOption` (`"name"`, `"name desc"`, `"modifiedTime"`, `"modifiedTime desc"`, `"size"`, `"size desc"`), default `"name"` (src/store/driveStore.ts:97,130-132), persisted to localStorage `drplay_sort_option` on every change (src/ui/layouts/TabContentRouter.tsx:156-167) and restored at init (src/hooks/useDriveInit.ts:112-118, key in src/utils/storageKeys.ts:17).
- Flow: `SortDropdown` (TopNavigationBar.tsx:159-167) → `MainContent.onSortChange` prop → `TabContentRouter.onSortChange` → `setSortOption` + LS write. **A column header can drive the exact same callback — no new state, no new persistence.**

### 1.3 List layout & virtualization

- Rows are **cards, not table columns**: `VirtualizedSongList` (src/ui/MainContent/components/VirtualizedSongList.tsx) renders `SongCard` rows via `@tanstack/react-virtual` with `estimateSize: 92` (ROW_ESTIMATED_SIZE_PX, :11), `overscan: 15`, and **`measureElement` dynamic measuring** on every row (ref at :280) — row height is measured, not fixed, but the 92px estimate must stay close or scrollToIndex (used by highlight + pagination) jumps.
- **There is NO header row of any kind over the list** — the only header is the sticky toolbar chrome (`main-header-chrome`). No column labels exist anywhere in MainContent.
- The grid is an ARIA composite widget: container `role="grid"`, `aria-colcount={1}`, `aria-rowcount`, rows `role="row"` + `aria-rowindex` + `role="gridcell"`, keyboard model (arrows/Home/End/PageUp/Down with wrap) owned by the container (VirtualizedSongList.tsx:233-331). Any header must live OUTSIDE this grid container or the aria-colcount/rowindex contract pinned by VirtualizedSongList.test.tsx:150-162 breaks.
- Pagination: `ITEMS_PER_PAGE = 50` (src/hooks/useDriveExplorer.ts:8); `sortDriveItems` sorts the **full loaded folder list** (all Dexie rows for the folder) and pagination slices afterwards (useDriveListing.ts:152 → useDriveExplorer.ts:122-129) — header sorting is automatically global across pages.

### 1.4 Selection model

- Selection is a mode, not always-on: `isSelectionMode` + `selectedIds: Set<string>` in useDriveExplorer (useDriveExplorer.ts:38-39). Rows show a checkbox/square only in selection mode (SongCard.tsx:161-169); bulk actions live in `SelectionToolbar` inside the sticky chrome (MainContent.tsx:249-262) — there is **no select-all in a list header** (unlike Trash). Select-all = `SelectionToolbar` button.
- **Sorting CLEARS selection and page**: any `sortOption` change triggers the render-time reset block — `setCurrentPage(1)`, `setSelectedIds(new Set())`, `setIsSelectionMode(false)` (useDriveExplorer.ts:75-103). The dropdown already behaves this way today; a header inherits the same contract.

### 1.5 Menus / open behavior

- `SongCard` = `role="button"` card: click plays a track or opens a folder (SongCard.tsx:109-132); `onContextMenu` + hover-revealed `MoreMenu` (3-dots) with per-item actions (SongCard.tsx:150-155, 223-252); `hideRowMenus` on the virtual root (MainContent.tsx:312).
- `data-drop-region` on the list container (MainContent.tsx:266) is asserted by a test (MainContent.windowing.test.tsx:172-174) but has **no HTML5 drag handlers in the repo** (grep: no `onDrop`/`onDragOver` on it) — it is a marker attribute only.

---

## 2. Relevant source-file paths (file:line for key symbols)

| Symbol / concern | Location |
|---|---|
| Sort state store | `src/store/driveStore.ts:97` (default `"name"`), `:130-132` (`setSortOption`) |
| LS persistence of sort | `src/ui/layouts/TabContentRouter.tsx:156-167` (`onSortChange` → `setSortOption` + `LS_SORT_OPTION` write); key `src/utils/storageKeys.ts:17`; restore `src/hooks/useDriveInit.ts:112-118` |
| MainContent (chrome + list + props) | `src/ui/MainContent/MainContent.tsx:54` (component), `:46-47` (`sortOption`/`onSortChange` props, default `"name_natural"` at `:70` — unreachable in production since TabContentRouter always passes both), `:219-263` sticky chrome, `:265-332` list region |
| TopNavigationBar + SortDropdown wiring | `src/ui/MainContent/components/TopNavigationBar.tsx:64-68` (sort options: `name` / `modifiedTime` **defaultDesc** / `size`), `:159-167` (dropdown render, `token && !isSelectionMode`) |
| SortDropdown (APG menu-button) | `src/ui/components/SortDropdown.tsx:24`; base-key derivation `:49` (`sortOption.replace(" desc", "")`); arrow toggle `:106-112` |
| Pure comparator (folders-first) | `src/hooks/useDriveListing.ts:30-78` (`sortDriveItems` — already folders-first, supports `name[ desc]`, `modifiedTime[ desc]`, `size[ desc]`, collator tie-breaks; frozen asymmetry documented `:25-29`); collator `:15-18` |
| Listing hook (mapping + sort application) | `src/hooks/useDriveListing.ts:111-153` — maps Dexie `DriveFile` → `DriveItem` **with `size` + `modifiedTime`** (`:132-133`) and `trackInfo.originalName` = full file name **with extension** (`:145`) |
| Explorer (pagination/reset/selection) | `src/hooks/useDriveExplorer.ts:8` (ITEMS_PER_PAGE=50), `:75-103` (sort-change resets page+selection), `:108` (`filteredItems = search ? globalSearchItems : items`), `:122-129` (page slice) |
| Search replaces the listing | `src/hooks/useDriveSearch.ts:55-65` — search results are **relevance-sorted, NOT sortOption-sorted** (deliberate, commented) |
| Virtualized list | `src/ui/MainContent/components/VirtualizedSongList.tsx:11` (ROW_ESTIMATED_SIZE_PX=92), `:70-78` (useVirtualizer config), `:280` (measureElement), `:233-331` (ARIA grid + keyboard) |
| SongCard icon branch | `src/ui/MainContent/components/SongCard.tsx:170-193` (cover → Folder → Music; tile `w-12 h-12`, icons `w-6 h-6`) |
| SongCard metadata/subtitle | `src/ui/MainContent/hooks/useSongCardMetadata.ts:44-66` (`meta.size` fallback chain); subtitle renders duration • size **only when `meta.loaded`** (SongCard.tsx:196-221) |
| **SongCard memo comparator** | `src/ui/MainContent/components/SongCard.tsx:258-273` — compares `item.size` but **NOT `item.modifiedTime`** (critical if a date column is added) |
| Row data availability (sync) | `src/workers/syncState.ts:23` (`FILES_FIELDS = "id,name,mimeType,parents,size,modifiedTime"` — full sync + delta), `src/workers/fullSync.ts:72`, `src/workers/deltaSync.ts:37` |
| Row data availability (on-demand) | `src/hooks/useDriveOnDemandFetch.ts:96` (fields `id,name,mimeType,parents,size,modifiedTime`) |
| Dexie row shape | `src/db/db.ts:5-16` (`DriveFile`: name, mimeType, size, modifiedTime, isFolder) |
| Film artwork precedent (Trash) | `src/ui/Settings/TrashItemRow.tsx:64-88` (inline lucide-film SVG, className `lucide lucide-film preview-icon w-4 h-4`), classification `:131-135` |
| Video predicate (single source of truth) | `src/utils/audioQuery.ts:219-224` (`isVideoFile(_mimeType, name)` — **extension-only, mimeType intentionally ignored**; negative controls tested in `src/utils/audioQuery.test.ts:347-371`) |
| Trash header (pattern to mirror) | `src/ui/Settings/Trash/TrashItemsContent.tsx:119-211` (sticky bar, `ariaSortFor` :28-35, `SortIndicator` :41-64) |
| Trash sort comparator | `src/ui/Settings/sortTrashedItems.ts:37-93` (mirrors `sortDriveItems` folders-first) |
| i18n keys (existing) | `src/locales/en/translation.json:482-489` (`sort.name`="A-Z", `sort.date`="Date", `sort.size`="Size"); Trash column keys `:395-398`; vi mirror `src/locales/vi/translation.json:478+` |
| formatBytes (reuse) | `src/ui/MainContent/components/SongCard.tsx:6` (already imported) |

### Test files

| File | Covers |
|---|---|
| `src/ui/MainContent/components/TopNavigationBar.sort.test.tsx` | Dropdown contract (3 options, `"modifiedTime desc"` on Date click, arrow toggle appends/strips `" desc"`, APG keyboard) — must stay green unchanged |
| `src/hooks/useDriveListing.sortDriveItems.test.ts` | Comparator contract incl. folders-first, raw-title tie-breaks, unknown-option fallback — must stay green unchanged |
| `src/ui/MainContent/components/SongCard.test.tsx` | Icon assertions via real lucide classes (`.lucide-music`, `.lucide-folder` — lines 101, 128); does **not** stub lucide-react, so an inline SVG with `lucide-film` class is queryable with no stub changes |
| `src/ui/MainContent/components/VirtualizedSongList.test.tsx` | Grid semantics (`aria-colcount="1"`, rowindex, gridcell-per-row :150-162) — a header OUTSIDE the grid keeps these green |
| `src/ui/MainContent/MainContent.{windowing,escape,backspace,highlight,virtualRoot,coverwindowing}.test.tsx` | Chrome/windowing/drop-region — mocks `useDriveExplorer`; new header markup must not collide with their `getByRole`/`getByText` queries |
| `src/ui/Settings/TrashScreen.test.tsx:1259+` | Reference: header-sorting test pattern (aria-sort per column, default directions, toggle) |

---

## 3. Existing behavior (sorting, icons, columns shown today)

### 3.1 Sorting

- `sortDriveItems` (useDriveListing.ts:30-78): folders always first; then per option — `name`/`name desc` (collator on `cachedTitle(id) || title`), `modifiedTime[ desc]` (missing → 0), `size[ desc]` (`a.size || 0`), unknown options fall to name-asc. Copy-on-sort. **No comparator change is needed** — the Trash-style behavior (folders-first + all 3 keys + both directions) already exists; only the "missing dates/sizes sink to the end" nicety from `sortTrashedItems` is absent (My Drive treats missing as 0). Acceptable: leave `sortDriveItems` untouched (its contract is test-frozen and load-bearing).
- SortDropdown options (TopNavigationBar.tsx:64-68): `name` (asc), `modifiedTime` (**defaultDesc = newest first**), `size` (asc). Note asymmetry vs Trash defaults: Trash size default is desc; My Drive dropdown default for size is asc (`"size"`). A header that applies "largest first" on first click would DISAGREE with the dropdown's first-click behavior — pick one (recommendation in §5: mirror the dropdown, `"size"` asc, to keep one source of truth for direction defaults... or update both; see §5.2).

### 3.2 Icons today

`SongCard.tsx:173-192`: `coverUrl && !isFolder` → cover `<img>`; `isFolder` → lucide `Folder fill="currentColor"` on amber tile; else lucide `Music`. **Videos render as Music** (or as a cover image if the metadata pipeline found embedded art). No Film branch exists in MainContent.

### 3.3 Columns shown today

- Files: title + subtitle `duration • size` — **both only after async metadata loads** (`meta.loaded` gate, SongCard.tsx:201). Before load (or when metadata fetch fails), the subtitle is empty: **no size and no date visible at all** for unloaded rows.
- Folders: subtitle is the localized word "Folders" (`drive.folders`). No date, no size.
- `modifiedTime` is **fetched, stored in Dexie, mapped onto `DriveItem`, and passed into SongCard — but never rendered**. Same for `size` (number) at the top level.
- No header row exists; nothing indicates the active sort beyond the dropdown label.

---

## 4. Confirmed problems / gaps vs the Trash-style header

1. **No column header at all.** The only sticky band is the toolbar chrome; there is no Name/Date/Size header anywhere (contrast: Trash got one in a59cc834).
2. **Sort affordance is a small dropdown** with no persistent indicator of direction on the list itself; discoverability gap vs the Trash treatment.
3. **Videos are invisible as videos** — a `movie.mkv` row shows Music (or cover art); the Trash row now shows the film icon for the same file.
4. **Date is never shown** in My Drive even though `modifiedTime` rides every row (data already fetched; zero API work needed — see §D analysis below).
5. **Size visibility is unstable**: shown only after metadata loads (async, per-row, requires token) even though the listing already carries `item.size` — a Size column sourced from `item.size` would be immediate and deterministic.
6. Minor: `SongCard`'s memo comparator ignores `item.modifiedTime` (SongCard.tsx:258-273) — must be extended when the card starts rendering it, or rows show stale dates after a delta-sync update.

---

## 5. Recommended implementation (smallest safe scope)

**Scope principle: the header drives the EXISTING `sortOption` string through the existing `onSortChange` chain; `sortDriveItems`, the dropdown, the store, and persistence stay untouched. Zero Drive-API/fields-mask/Dexie changes (data is already fetched — §5.4).**

### 5.1 New presentational component: `FileListHeader`

New file `src/ui/MainContent/components/FileListHeader.tsx` (name at implementer's discretion), mirroring the TrashItemsContent header block (TrashItemsContent.tsx:119-211):

- Props: `sortOption: string`, `onSortChange?: (option: string) => void`. Presentational only — no state.
- Derive active key + direction with the same rule as SortDropdown: `base = sortOption.replace(" desc", "")`; direction = `sortOption.endsWith(" desc")`. Unknown base (e.g. corrupt LS value) → no column active (all `aria-sort="none"`) — honest and safe.
- Three `role="columnheader"` wrappers with inner buttons: Name (flex-1), Date modified (hidden sm:block w-24), Size (w-16 text-right). Copy `ariaSortFor` + `SortIndicator` (blue disc + arrow) **verbatim in spirit** from TrashItemsContent.tsx:28-64 — repo convention prefers literal duplication over premature abstraction (trash-ui-audit §5.3); do not extract a shared module for a 3-column match.
- Click semantics (same state machine as the dropdown):
  - Click non-active column → `onSortChange(base-default)`: Name → `"name"`, Date → `"modifiedTime desc"`, Size → `"size desc"`.
  - Click active column → toggle: strip/append `" desc"` (identical to SortDropdown arrow toggle, SortDropdown.tsx:106-112).
  - **Direction-default decision (one deliberate choice)**: the dropdown's first click on Size yields `"size"` (asc). For the header, Trash applied desc (largest first). Recommendation: make the header use **`"size desc"`** and leave the dropdown as-is — they are independent entry points and Google Drive's size default is largest-first; document the difference in the component comment. If the team prefers strict consistency, use `"size"` instead — either is safe; only tests pin it.
- Include a trailing spacer so Size's right edge aligns with row content (Trash uses `w-[68px]` for its action cluster; My Drive rows have a MoreMenu hover cluster whose width varies — align to `pr-4` of the container instead and accept approximate alignment, or hide the spacer entirely; do not over-engineer).

**Placement — the critical layout decision.** Trash's header is sticky because the modal body is its own scroll container. In MainContent the scroll element is `<main>` and the toolbar chrome is already `sticky top-0 z-20` with a **variable height** (~90-130px; SelectionToolbar appears/disappears; `HEADER_CHROME_HEIGHT_PX = 140` is only a min-height estimate, useSkeletonRows.ts:6). A second sticky band would need a measured offset:

- **Option A — RECOMMENDED for v1: non-sticky header row** rendered inside `[data-drop-region]` directly above `VirtualizedSongList`, only in the non-loading/non-empty branch (exactly where the list renders today, MainContent.tsx:290-313). Zero sticky-offset risk, zero interaction with the chrome, satisfies "sortable header + film icon" fully. Tradeoff: header scrolls away — acceptable, users sort at the top of a folder.
- Option B (stretch, only if the team insists on always-visible): render the header INSIDE the sticky chrome div, below TopNavigationBar/SelectionToolbar. Always visible, but grows the chrome (affects the 140px min-height estimate and skeleton count — benign but must be eyeballed) and shows in selection mode too.
- Option C (not recommended): separate sticky band with `top: <measured chrome height>` — requires ResizeObserver machinery; fragile against the selection-mode height change. Reject.

**Visibility guards** (each mirrors an existing precedent):
- Hide while `explorer.searchQuery.trim() !== ""` — search results are relevance-ordered and IGNORE sortOption (useDriveSearch.ts:57-63); a clickable header that does nothing is a lie. (TopNavigationBar keeps its dropdown visible during search today — that inconsistency already exists; the header should not add another.)
- Hide when `explorer.isVirtualRoot` — root rows are all folders with no size/date (useDriveListing.ts:112-124); precedent: `showNewFolderButton={!isVirtualRoot}`.
- Hide during loading skeleton and empty state (render only in the list branch).

**Selection mode**: keep the header visible and clickable — clicking a header changes sort, which clears selection (existing contract, §1.4). That is acceptable and matches dropdown behavior; no special-casing.

### 5.2 Film icon in SongCard

`src/ui/MainContent/components/SongCard.tsx` icon branch (:173-192) — insert between the Folder and Music branches:

```
coverUrl && !isFolder ? <img/>
: isFolder            ? <Folder fill="currentColor"/>
: isVideoFile(undefined, item.trackInfo?.originalName ?? "") ? <FilmIcon/>   // NEW
:                       <Music/>
```

- Import `isVideoFile` from `../../../utils/audioQuery` (same predicate Trash uses; **mimeType is intentionally ignored by the predicate** — extension-only — so the absence of `mimeType` on `DriveItem` is a non-issue).
- `DriveItem` has no `mimeType` field, but every non-folder row from the listing mapper carries `trackInfo.originalName` = the full Drive name **with extension** (useDriveListing.ts:145; search mapper likewise, useDriveSearch.ts:35). The `?? ""` guard covers the "non-folder without trackInfo" edge (already tested, SongCard.test.tsx:131-144): `hasVideoExtension("")` is false → Music, no crash.
- Copy the inline Film SVG artwork **exactly** from `TrashItemRow.tsx:64-88` but size it `w-6 h-6` (SongCard tile is `w-12` with `w-6` icons; Trash's tile is `w-8` with `w-4`). Keep `className="lucide lucide-film …"` so test queries work; drop the Trash-only `preview-icon` class unless it has shared CSS (grep first).
- Cover art still wins over Film (cover-first precedence unchanged) — a video with embedded art keeps showing art; Film replaces only the Music fallback. Same relationship as Trash (Film replaces Music for non-folders).

### 5.3 Date + Size columns — feasibility verdict: FEASIBLE, zero API changes

**Data audit (mission §D answered):**
- `modifiedTime` and `size` are requested by BOTH ingest paths: worker sync `FILES_FIELDS = "id,name,mimeType,parents,size,modifiedTime"` (syncState.ts:23, used by fullSync.ts:72 and deltaSync.ts:37) and on-demand folder fetch (useDriveOnDemandFetch.ts:96). `listFolderChildren` (subfolders, fields `id,name` only) feeds neither the browse list nor this feature.
- Dexie `DriveFile` stores both (db.ts:10-11); `useDriveListing` maps both onto `DriveItem` (useDriveListing.ts:132-133); the search mapper too (useDriveSearch.ts:21-22). **No fields-mask change, no test mask pin update, no Dexie schema change.**

**Row changes (SongCard.tsx:194-222 area):**
- Add a right-aligned date span (`hidden sm:block w-24 shrink-0 text-xs text-gray-500 tabular-nums`, value `formatModifiedDate(item.modifiedTime)` → `toLocaleDateString()` / `"—"` when missing/malformed — mirror `TrashItemRow.formatDeletedDate` :52-58 as a small local helper).
- **Do NOT add a separate Size column to rows.** Size is already rendered in the subtitle (`formatBytes(meta.size)`, gated on `meta.loaded`). A second Size column duplicates it and, worse, would disagree with the subtitle whenever metadata hasn't loaded (column says 12 MB from the listing, subtitle empty). Recommended variant: header shows **Name / Date modified / Size**; rows gain **only the Date column** (new information, no duplication); the existing subtitle `duration • size` continues to serve as the size display, aligned loosely under the Size header. Tradeoff: size column alignment is approximate and folders show no size — the same is true today. If the team wants a strict Size column, it must ALSO decide what happens to the subtitle size (hide it when the column shows → behavior change to existing UI + more test churn). Smallest safe scope = date column only.
- Folder rows: show the date too (folders carry `modifiedTime`) — matches Trash; or `"—"`; pick one and pin in tests (recommendation: real date, same helper).
- **Row height does not change**: the span joins the existing horizontal flex row; the 48px icon still dominates. Virtualizer's `measureElement` re-measures anyway, and `ROW_ESTIMATED_SIZE_PX = 92` stays accurate. (If a future change makes rows taller, only the estimate needs updating — VirtualizedSongList.tsx:8-11 comment.)

**Required SongCard memo fix**: add `prev.item.modifiedTime === next.item.modifiedTime` to the comparator (SongCard.tsx:258-273). Without it, a delta-sync update that changes modifiedTime re-sorts the list (items memo re-runs) but the mounted card keeps rendering the stale date — silent staleness. (The Film icon is safe: a rename changes `title`, which IS compared.)

### 5.4 What NOT to do

- Do not create a `sortMyDriveItems` clone of `sortTrashedItems` — `sortDriveItems` already does the job; duplicating it splits the source of truth (Luật 4: no parallel old/new logic).
- Do not touch `FILES_FIELDS`, `drivePagination.ts`, `driveTypes.ts`, `driveFiles.ts` — this feature needs nothing from the API layer.
- Do not make the header a row inside the ARIA grid (`aria-colcount={1}` and rowindex math are pinned by tests).
- Do not replace the SortDropdown — coexist (mission directive; both write the same store field and stay in sync automatically).

---

## 6. Required tests

1. **New: `FileListHeader.test.tsx`** (mirror TrashScreen.test.tsx:1259+ "Trash header sorting"):
   - Default state (`sortOption="name"`): Name column `aria-sort="ascending"`, others `"none"`; indicator on Name only.
   - Click Date (inactive) → `onSortChange("modifiedTime desc")`; click again (active) → `"modifiedTime"`; click again → `"modifiedTime desc"` (toggle).
   - Click Name (inactive while date active) → `"name"`; Size → `"size desc"` (per the chosen §5.1 default — pin whichever the team picks).
   - Unknown sortOption (`"name_natural"` / garbage) → all columns `aria-sort="none"`, no indicator.
2. **Extend `SongCard.test.tsx`**:
   - Film icon: `originalName: "movie.mkv"` (and `.mp4`) → `container.querySelector(".lucide-film")` non-null; `song.mp3` → `.lucide-music` (negative control); extension-less non-folder → `.lucide-music`; folder → `.lucide-folder` unchanged (existing test :120-129 must stay green).
   - Date column: `modifiedTime` set → rendered via the same `new Date(raw).toLocaleDateString()` expression in the assertion (locale-dependent output — never hardcode a date string, trash-ui-audit §8.8); missing → `"—"`.
   - Memo regression: rerender with same id + changed `modifiedTime` → the rendered date updates (guards the §5.3 comparator addition).
3. **`MainContent.*` suites must stay green unchanged** — run them; watch for `getByText` collisions between the new header labels and existing queries (header labels come from NEW i18n keys, so collisions are unlikely).
4. **`VirtualizedSongList.test.tsx` / `TopNavigationBar.sort.test.tsx` / `useDriveListing.sortDriveItems.test.ts`** — no changes expected; run to confirm the contract froze.
5. **i18n**: add new keys to BOTH locales (e.g. `drive.col_name`, `drive.col_date_modified`, `drive.col_size` — reusing `sort.name`="A-Z" as a column label reads wrong); run `npm run i18n:check` (i18next-cli, wired into CI + lint-staged).

---

## 7. Potential regression risks

1. **SongCard memo staleness (highest real risk)**: comparator ignores `item.modifiedTime` (SongCard.tsx:258-273) — MUST extend it in the same change as the date column, or dates go stale after delta sync. Covered by test 2c.
2. **Virtualization**: rows are dynamically measured (`measureElement`), so layout additions are tolerated, but the 92px estimate must stay close (scrollToIndex accuracy for highlight/pagination — VirtualizedSongList.tsx:8-11). Keeping the date span inside the existing flex row preserves height. Do not add vertical padding to rows.
3. **ARIA grid contract**: any header markup inside the `role="grid"` container breaks the pinned `aria-colcount="1"` + rowindex/gridcell tests (VirtualizedSongList.test.tsx:150-162). Header stays a sibling ABOVE the grid container, with standalone `role="columnheader"` spans (same standalone pattern Trash ships).
4. **Sorting clears selection + resets page** (useDriveExplorer.ts:75-103) — existing contract, inherited by the header. Not a regression, but reviewers/users may perceive the header as "losing my selection"; document in the component comment; do NOT change the reset behavior in this task.
5. **Sticky-offset trap**: a naive `sticky top-0` header inside the scroll container would slide UNDER/behind the z-20 chrome, and a hardcoded `top-[140px]` gaps when the chrome is shorter (selection mode changes its height). This is why Option A (non-sticky) is recommended (§5.1).
6. **Search interplay**: sortOption has no effect on search results (useDriveSearch.ts:57-63). Header hidden during search (§5.1) prevents a dead control; if the team overrides this, tests must pin the chosen behavior.
7. **Text-query collisions in MainContent tests**: the mocked-explorer suites assert by role/text; new buttons with NEW i18n keys avoid collisions, but run all six MainContent suites (§6.3).
8. **Locale-dependent dates**: any exact-string date assertion must use the same `new Date(raw).toLocaleDateString()` expression (existing repo pattern); never hardcode.
9. **`npm run build` is repository-wide** (`tsc && vite build`) — do not use as a scoped check; use the commands in §8.
10. **Size-header/row mismatch (cosmetic, accepted)**: the Size header sits above rows whose size lives in the subtitle (variable position). Documented tradeoff of the smallest-scope variant (§5.3); no test net — visual check only.

---

## 8. Concrete ordered implementation checklist

Validation commands on this machine use `npx.cmd` (PowerShell blocks `npx.ps1`). Each step is small and independently verifiable.

1. **i18n keys**: add `drive.col_name`, `drive.col_date_modified`, `drive.col_size` to `src/locales/en/translation.json` AND `src/locales/vi/translation.json`. Verify: `npm run i18n:check`.
2. **`FileListHeader.tsx`** (new, presentational): props `sortOption` + `onSortChange`; `ariaSortFor` + `SortIndicator` + click semantics per §5.1; comment documenting the size-direction-default choice and the selection-clearing contract. Verify: `npx.cmd vitest run src/ui/MainContent/components/FileListHeader.test.tsx` (write the test file in the same step — RED first: component absent → import fails; GREEN after).
3. **SongCard Film icon**: import `isVideoFile`; add inline `FilmIcon` (Trash artwork, `w-6 h-6`); insert the branch between Folder and Music (§5.2). Verify: `npx.cmd vitest run src/ui/MainContent/components/SongCard.test.tsx` with the new Film/Music/negative-control tests (RED→GREEN).
4. **SongCard date column + comparator**: add `formatModifiedDate` local helper (toLocaleDateString, `"—"` fallback); render the `hidden sm:block w-24 shrink-0` span for all rows (folders included per chosen choice); extend the memo comparator with `item.modifiedTime`. Verify: `npx.cmd vitest run src/ui/MainContent/components/SongCard.test.tsx` (date + memo-staleness tests).
5. **Wire the header into MainContent**: render `<FileListHeader sortOption={sortOption} onSortChange={onSortChange} />` inside `[data-drop-region]`, directly above `<VirtualizedSongList>`, only in the list branch (not skeleton/empty), guarded by `!explorer.isVirtualRoot && explorer.searchQuery.trim() === ""`. Verify: `npx.cmd vitest run src/ui/MainContent/` (all six suites) + `src/ui/MainContent/components/`.
6. **Scoped static checks**: `npx.cmd tsc --noEmit`; `npx.cmd eslint src/ui/MainContent/components/FileListHeader.tsx src/ui/MainContent/components/SongCard.tsx src/ui/MainContent/MainContent.tsx src/locales/en/translation.json src/locales/vi/translation.json` (0 errors — husky pre-commit blocks otherwise).
7. **Playwright sanity (UI-touching task)**: launch the app, open My Drive, confirm: header visible with indicator on Name; clicking Date reorders (newest first) and dropdown label shows "Date"; dropdown arrow toggle and header stay in sync; a `.mkv` row shows the film icon; rows show dates; selection mode still works; sort during selection clears selection (expected); search hides the header; virtual root hides the header.
8. **Final full gate (once, end of session)**: `npx.cmd vitest run` + `npm run build`; confirm `npx.cmd prettier --check` on touched files (lint-staged runs prettier via husky).
