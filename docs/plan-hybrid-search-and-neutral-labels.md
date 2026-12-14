# Plan: search toàn thư viện (hybrid) + đổi nhãn "song" sang trung tính

- **Repo:** `D:\drplay-pending-issues`, nhánh `fix/pending-issues`, HEAD `7a0bf62d`
  (code đã đi trước clone `45bdf2f8` 10 commit metadata).
- **Nguồn:** brief Aholler 2026-12-10 (mục 1-4). Mục 5 (review download) KHÔNG làm.
- **Loại việc:** tách 2 task độc lập (Luật router 2.2):
  - **T1 — FEATURE**: hybrid search (local MiniSearch + Drive `files.list`), cộng
    state UI phân biệt nguồn kết quả.
  - **T2 — REFACTOR nhãn hiển thị**: đổi chuỗi "song" → trung tính (audio + video),
    KHÔNG rename định danh nội bộ.
- **Cách làm:** orchestrator dispatch subagent tuần tự trên cùng working tree
  (5C.4), mỗi slice TDD + tự verify (test scoped, tsc, eslint, prettier), Main
  Agent review diff + 1 lệnh sanity, commit local. Không push.

## Baseline đã đo (trước khi sửa)

```
node node_modules/vitest/vitest.mjs run src/search/searchEngine.test.ts \
  src/search/search.worker.test.ts src/hooks/useDriveSearch.test.tsx \
  src/hooks/useSearchWorker.test.tsx src/i18n.test.ts
→ 5 files / 162 tests passed, 11.5s
```

`npx` bị ExecutionPolicy chặn → dùng `node node_modules/...`.

## Cơ chế search hiện tại (đã đọc code, không suy đoán)

- `src/search/searchEngine.ts`: MiniSearch v7, fields name/title/artist, boost 3/2/1.5,
  `prefix: true, fuzzy: 0.2`, `combineWith: "AND"`, sort folders-first trước khi cắt cap.
- `src/search/search.worker.ts` + `src/hooks/useSearchWorker.ts`: index build từ
  TOÀN BỘ `db.files` + `metadataCache` trong RAM worker, debounce 150ms,
  invalidate throttle 300ms, identity+epoch chống kết quả cũ.
- `src/hooks/useDriveSearch.ts`: `GLOBAL_SEARCH_LIMIT = 500`, scope roots/subtree,
  sort model, mapping hit → DriveItem.
- Index phủ = phủ của mirror local (`db.files`). Mirror đầy do `performFullSync`
  (query `getMediaQuery()`, account-wide, pageSize 1000) + `performDeltaSync`.
- **Giả thuyết gốc của triệu chứng "duyệt tới đâu search tới đó"** (ghi rõ là giả
  thuyết, chưa kiểm chứng được trên account Aholler): `getMediaQuery()` không set
  `corpora`/`includeItemsFromAllDrives`, nên item trong **Shared Drives** không vào
  full sync, trong khi listing theo `'<folderId>' in parents` (đường browse) vẫn thấy
  → chỉ những gì đã browse mới nằm trong mirror. Vì vậy server-side search của T1
  phải set `corpora=allDrives&includeItemsFromAllDrives=true&supportsAllDrives=true`.

## Quyết định thiết kế T1 (kèm đánh đổi)

1. **Local-first, server-bổ-sung.** Đường local giữ nguyên 100% (debounce 150ms,
   cap 500, scope, sort) — không thay index, không thay worker. Drive chỉ chạy
   thêm và merge.
2. **Chỉ `name contains` phía Drive** (không `fullText`): `fullText` chỉ có nghĩa
   với file có text/OCR, tốn quota và không khớp kỳ vọng "tìm theo tên file".
   Title/artist lấy từ metadata là **local-only** (đã có sẵn) — ghi rõ hạn chế.
3. **Query builder tách token**: mỗi token thành `name contains '<raw>'`
   (OR thêm biến thể bỏ dấu bằng `normalizeText` khi khác raw), nối bằng `and`
   (mô phỏng AND của engine), escape `\` và `'` theo docs.
4. **Lọc media phía client, không nhồi 26 extension vào `q` lần nữa**: `q` =
   `(name clauses) and trashed=false`; rows trả về được lọc bằng
   `isPlayableMediaFile(name) || mimeType === FOLDER_MIME`. Nhờ vậy `q` ngắn
   (giới hạn độ dài query của Drive không được document), và predicate trùng
   đúng predicate ingest.
5. **1 request/lần query đã settle**: debounce remote 500ms, chỉ chạy ở mode
   `global`, query trim ≥ 2 ký tự, `pageSize=1000` (max theo docs, vẫn chỉ 1
   request), lọc media + cắt hiển thị ở client (`DRIVE_SEARCH_REMOTE_LIMIT = 100`).
   Không recursive (Drive không có query đệ quy — docs xác nhận; recursive giữ
   local-only và ghi rõ trong UI/report).
6. **Scope roots vẫn được tôn trọng**: hit remote phải chứng minh được tổ tiên
   chạm một root đã cấu hình, dùng mirror local (`db.files`, có index `parentId`;
   full sync index cả folder account-wide) + fallback `files.get?fields=parents`
   có cache và **budget cứng** cho folder chưa có trong mirror. Không chứng minh
   được → không hiện (fail closed như local) và đếm vào "hidden" để UI nói thật.
   Root rỗng → không có remote (đồng nhất fail-closed của engine).
7. **Merge khử trùng theo id, local thắng** (local có title/artist thật). Sort
   dùng CHUNG một comparator với engine (tách ra module) để folders-first và
   thứ tự relevance không lệch nguồn sự thật. Relevance: giữ thứ tự local trước,
   remote sau, trong cùng nhóm folder/file.
8. **429/5xx/timeout**: không viết retry mới — `driveFetch` đã có retry 4 lần +
   backoff + timeout 20s; search chỉ abort request cũ khi query đổi.
9. **Không ghi kết quả remote vào `db.files`** ở v1: tránh tạo row không có sync
   sở hữu (orphan/fail-closed) và tránh đụng ranh giới mirror của full/delta sync.
   Độ phủ local vẫn tăng qua sync như hiện tại. Ghi vào "chưa làm" + lý do.
10. **Không làm gợi ý khi không khớp chính xác** (fuzzy đã có ở local; thêm
    suggestion phía Drive = thêm request + thuật toán xếp hạng, phá ngân sách
    tốc độ). Ghi vào "chưa làm".

### Hợp đồng hành vi phải giữ nguyên (T1)

- Query rỗng/whitespace: `[]`, không gọi Drive.
- `searchTotalMatches`/`searchTruncated` của đường local khi KHÔNG có remote giữ
  đúng như test đang pin (2/`false`).
- `searchStatus` (idle/pending/success/error) giữ nguyên nghĩa local; trạng thái
  Drive là field RIÊNG (`driveSearchStatus`) để không phá test/UI hiện có.
- Recursive mode: không đổi hành vi, không gọi Drive.
- Mapping hit → DriveItem (folder không có `trackInfo`, file có `parentName`,
  `modifiedTime` đi vào trackInfo) giữ nguyên cho cả hit remote.
- Sort: folders-first ở mọi direction; invalid size/date pin cuối; relevance
  không resort.

## Slice T1

| # | Nội dung | File chính |
|---|---|---|
| S1 | Tách comparator/sort dùng chung (không đổi hành vi) | `src/search/hitSort.ts` (mới), `searchEngine.ts` |
| S2 | Query builder + parse/normalize response Drive (pure) | `src/search/driveSearchQuery.ts` (mới) + test |
| S3 | Lọc scope roots cho hit remote (mirror + Drive parents, cache, budget) | `src/search/remoteScope.ts` (mới) + test |
| S4 | Merge hit local + remote (dedupe, limit, totalMatches) | `src/search/mergeSearchHits.ts` (mới) + test |
| S5 | Hook remote + tích hợp `useDriveSearch`/`useDriveExplorer` | `src/hooks/useDriveRemoteSearch.ts` (mới), `useDriveSearch.ts`, `useDriveExplorer.ts` |
| S6 | UI trạng thái nguồn kết quả + i18n + test | `MainContent.tsx`, `locales/en|vi`, `MainContent.driveSearch.test.tsx` (mới) |

### Chuỗi UI trạng thái nguồn (S6)

| Key (`drive.*`) | en | vi |
|---|---|---|
| `searching_drive` | Also searching Drive… | Đang tìm thêm trên Drive… |
| `search_drive_included` | Includes matches from Drive | Đã gồm kết quả từ Drive |
| `search_drive_error` | Couldn't search Drive. Showing synced items only. | Không tìm được trên Drive. Chỉ hiển thị mục đã đồng bộ. |
| `search_drive_hidden_one` | {{count}} Drive match is outside your library and was hidden. | {{count}} kết quả trên Drive nằm ngoài thư viện nên đã ẩn. |
| `search_drive_hidden_other` | {{count}} Drive matches are outside your library and were hidden. | {{count}} kết quả trên Drive nằm ngoài thư viện nên đã ẩn. |

## Slice T2 — bảng nhãn (đổi cả en + vi)

| Key | en cũ → mới | vi cũ → mới |
|---|---|---|
| `sidebar.liked_songs` | Liked Songs → **Liked** | Bài hát đã thích → **Đã thích** |
| `liked_songs.title` | Liked Songs → **Liked** | Bài hát đã thích → **Đã thích** |
| `liked_songs.empty_title` | No liked songs yet → **No liked items yet** | Bạn chưa thích bài hát nào → **Bạn chưa thích mục nào** |
| `liked_songs.empty_subtitle` | …heart on a song… → **…heart on an item…** | …ở bài hát… → **…ở một mục…** |
| `liked_songs.add_failed` | the song to Liked Songs → **this item to Liked** | bài hát vào Bài hát đã thích → **mục này vào Đã thích** |
| `liked_songs.remove_failed` | the song from Liked Songs → **this item from Liked** | bài hát khỏi Bài hát đã thích → **mục này khỏi Đã thích** |
| `song_one` | 1 song → **1 item** | 1 bài hát → **1 mục** |
| `song_other` | {{count}} songs → **{{count}} items** | {{count}} bài hát → **{{count}} mục** |
| `song` (flat) | {{count}} songs → **{{count}} items** | {{count}} bài hát → **{{count}} mục** |
| `playlist.add_track_error` | the song → **this item** | bài hát → **mục này** |
| `playlist.remove_track_error` | the song → **this item** | bài hát → **mục này** |
| `playlist.remove_error` | the song → **this item** | bài hát → **mục này** |
| `playlist.empty_state_subtitle` | Songs you add… → **Items you add…** | Những bài bạn thêm… → **Những mục bạn thêm…** |
| `playlist.arrange_mode` | Reorder songs → **Reorder items** | Sắp xếp bài hát → **Sắp xếp mục** |
| `playlist.arrange_hint` | selected songs → **selected items** | các bài đã chọn → **các mục đã chọn** |
| `player.add_favorite` | Add to Liked Songs → **Add to Liked** | Thêm vào Bài hát đã thích → **Thêm vào Đã thích** |
| `player.remove_favorite` | Remove from Liked Songs → **Remove from Liked** | Bỏ khỏi Bài hát đã thích → **Bỏ khỏi Đã thích** |
| `menu.remove_from_liked` | Remove from Liked Songs → **Remove from Liked** | Bỏ khỏi Bài hát đã thích → **Bỏ khỏi Đã thích** |
| `settings.metadata_fetch` | Fetch song information → **Fetch media information** | Lấy thông tin bài hát → **Lấy thông tin media** |
| `cache.label.metadata` | Song information cache → **Media information cache** | Bộ nhớ đệm thông tin bài hát → **Bộ nhớ đệm thông tin media** |

- Giữ nguyên: `menu.download_song` ("Download file" — đã trung tính),
  `drive.song_list` ("Library"), `playlist_name`, toàn bộ tên component/hàm/test id
  (`SongCard`, `VirtualizedSongList`, `likedSongs` id nội bộ trừ `TABS.likedSongs`).
- `TABS.likedSongs` ("Liked Songs") là **id tab**, không persist; đổi sang `"Liked"`
  cho khỏi lệch với nhãn hiển thị. Grep xác nhận chỉ 3 chỗ so sánh, không chỗ nào
  đọc như translation key.
- Test pin chuỗi cũ phải cập nhật: `src/i18n.test.ts` (71-72),
  `LikedSongs.test.tsx` (101/111/113/128/132/187), `PlayerBar.test.tsx` (873+,
  literal "Add/Remove from Liked Songs"), `PlaylistView.test.tsx` (244, 792+),
  `SettingsTab.test.tsx` (339/347/359). Fixture trong `CacheManagerModal.test.tsx`,
  `SettingsTab.toast.test.tsx`, `FallbackEngineSection.test.tsx` là dữ liệu giả
  truyền qua prop (không đọc i18n) — chỉ cập nhật nếu đổi cho nhất quán, không bắt buộc.

## Verify chung mỗi slice

```
node node_modules/vitest/vitest.mjs run <test files liên quan>
node node_modules/typescript/bin/tsc --noEmit
node node_modules/eslint/bin/eslint.js <file đã sửa>
node node_modules/prettier/bin/prettier.cjs --check <file đã sửa>
```

Không chạy full suite/build trong session này (yêu cầu của lệnh chạy).

## Kết quả thực hiện (session 2026-12-10/11)

8 commit local trên `fix/pending-issues` (không push):

| Commit | Nội dung |
|---|---|
| `6278d08` | tách `hitSort.ts` dùng chung cho engine + merge |
| `66b6317` | `driveSearchQuery.ts` (build URL + parse response Drive) |
| `793d177` | `remoteScope.ts` (chứng minh hit Drive thuộc root) |
| `3e43110` | `mergeSearchHits.ts` (dedupe local-thắng + sort + cap) |
| `cea6ecc` | `useDriveRemoteSearch.ts` + nối `useDriveSearch`/`useDriveExplorer` |
| `0c50003` | sửa: parents lookup thất bại = unproven (không phải root) |
| `5798e7b` | dải trạng thái nguồn kết quả trong MainContent + 6 key i18n |
| `9d9cccb` | đổi 20 nhãn song → item/media (en+vi) + `TABS.likedSongs` + toast mpv |

Sai lệch so với kế hoạch ban đầu (đã cập nhật ở trên): `pageSize=1000` thay vì 100
(một request, lọc ở client); `TABS.likedSongs` đổi giá trị vì không được persist;
toast lỗi phát trong `src/lib/mpvAudio.ts` đổi "bài hát" → "tệp" (vẫn hardcode
tiếng Việt — nợ kỹ thuật có sẵn, chưa i18n hoá).

Chưa làm (có lý do): ghi hit Drive vào `db.files`; gợi ý khi không khớp chính xác;
phân trang remote (chỉ 1 trang); tách `hiddenCount` thành "ngoài thư viện" vs
"không xác minh được"; recursive mode vẫn local-only; i18n hoá toast mpv.

## Bổ sung 2026-12-15 — chế độ search thứ ba (folder-only)

Mở rộng **quyết định 5** (mục trên) thay vì sửa nó: remote vẫn **GLOBAL-ONLY**;
`recursive` vẫn local-only; thêm `folder` cũng local-only.

### Hợp đồng đã chốt

| # | Nội dung |
|---|---|
| 1 | `SearchMode = "global" \| "recursive" \| "folder"`. `folder` = **chỉ con trực tiếp** của `currentFolderId`, không đệ quy. |
| 2 | Fail-closed: thiếu `currentFolderId` → rỗng; folder ngoài configured roots → rỗng; folder không có con trong index → rỗng. |
| 3 | `VIRTUAL_ROOT_ID` (màn "Root Folders") ở mode `folder` = **chính các configured root** — khớp theo tên root, KHÔNG khớp nội dung bên trong (đối xứng với ngoại lệ của `recursive`). |
| 4 | `global` và `recursive` **không đổi hành vi**. Gate remote vẫn `mode === "global"` ⇒ `folder` và `recursive` = **0 request Drive**. |
| 5 | UI: **một dropdown 3 lựa chọn** trong gutter trái search input (tái dùng `OptionDropdown`, prop additive `showTriggerLabel`), trigger icon-only ~28px phản ánh mode hiện tại ⇒ input `w-40 sm:w-56 pl-9` không nhảy. Vẫn 1 spinner + 1 danh sách + **không nhãn nguồn**. |
| 6 | Nhãn i18n: `search.mode_global` / `mode_recursive` (tái dùng key cũ) + `search.mode_folder` (vi "Chỉ tìm trong thư mục này", en "Search this folder only"). |
| 7 | Default vẫn `global`. `Ctrl/Cmd+D` xoay vòng `global → recursive → folder → global`; `switch_to_*` (toggle cũ) không còn được code dùng. |
| 8 | Mọi điểm quyết định theo mode phải exhaustive: `assertNever` trong engine/worker; `nextSearchMode` là `switch` kín trong `src/ui/MainContent/searchMode.ts` (một nguồn sự thật cho cả dropdown và phím tắt). |

### Điểm chạm đã triển khai

| Tầng | File |
|---|---|
| Engine | `src/search/searchEngine.ts` — `SearchQueryScope.mode`, `case "folder"`, `assertNever` |
| Worker | `src/search/search.worker.ts` — `SearchQueryContext.mode`, `isSearchMode`, `modeRequiresCurrentFolderId` (folder bắt buộc folderId) |
| Hook | `src/hooks/useDriveSearch.ts` (`SearchMode`), `src/hooks/useDriveRemoteSearch.ts` (union + comment; gate giữ `global`) |
| UI | `src/ui/MainContent/components/TopNavigationBar.tsx`, `.../MainHeaderChrome.tsx`, `MainContent.tsx`, `searchMode.ts` (mới), `src/ui/components/OptionDropdown.tsx` (additive) |
| i18n | `src/locales/{vi,en}/translation.json` — `search.mode_folder` |
| Test | `searchEngine.test.ts` (E1-E4), `search.worker.test.ts` (W11/W12), `useDriveSearch.test.tsx` (H13/H14), `useDriveRemoteSearch.test.tsx` (folder → idle), `TopNavigationBar.searchMode.test.tsx`, `MainContent.searchSort.test.tsx` (Ctrl+D xoay vòng) |

### Giới hạn đã biết (ghi thẳng)

- `folder` là **local**: item không có trong mirror (listing lỗi, folder chưa fetch,
  Shared Drive ngoài full sync) sẽ không tìm thấy. Kết quả luôn ⊆ danh sách đang
  hiển thị, nên không xuất hiện "hit ma" nhưng cũng không vượt được mirror.
- Mirror chỉ chứa folder + audio/video extension (`getFolderMediaQuery`), nên file
  không phải media không xuất hiện — đúng bằng những gì listing hiển thị.
- Query ngay sau khi mở folder lớn có thể đọc index cũ trong cửa sổ invalidate
  ~300ms (cùng hạn chế với `recursive`).
- Layout menu (w-80, neo phải, `max-w-[calc(100vw-2rem)]`) mới verify bằng jsdom,
  **chưa** bằng playwright trên cửa sổ hẹp.
- Nếu cần độ chính xác cả khi mirror cũ/lỗi → mở rộng hybrid cho `folder`
  (`'<folderId>' in parents and name contains ...`) là slice riêng, chưa làm.

