# Slice 0 — Đo kích thước payload sync + kiểm kê key

> Feature: **Sync cài đặt + lịch sử qua R2 + Worker**.
> Slice 0 **không đổi hành vi app**. Tài liệu này chỉ ĐO và KIỂM KÊ.
> Không file nào trong `src/` hay `src-tauri/` bị sửa.

Branch: `fix/pending-issues`
Ngày đo: 2026-12-13

> **ẢNH CHỤP SLICE 0.** Số đo và danh sách key dưới đây đúng tại thời điểm đo.
> Sau khi feature hoàn tất, hai chỗ đã thay đổi và được ghi lại ở
> `docs/sync-r2-design.md`:
> - `db.ts` đã có `RecentTrackDocRow.watchUpdatedAt` (lúc đo còn là dự kiến);
> - feature thêm ~12 key `drplay_sync_*` (MACHINE-ONLY) ⇒ tổng key hiện tại
>   nhiều hơn 47, nhưng allowlist SYNCABLE vẫn đúng **14**.
> Khi cần con số hiện hành, đọc `docs/sync-r2-design.md` §8–§9 trước.

---

## 1. Cách đo

### Lệnh

```powershell
node scripts/measure-sync.mjs
```

### Script

`scripts/measure-sync.mjs` — Node ESM thuần, **không import gì từ `src/`** (src là
TypeScript, `node` không chạy trực tiếp được). Vì vậy mọi cap và mọi shape được
**chép lại** kèm comment ghi rõ nguồn `file:dòng`:

| Hằng / shape | Nguồn thật |
|---|---|
| `RECENT_CAP = 1000`, `PLAY_COUNT_CAP = 1000`, `FOLDER_VISIT_CAP = 1000` | `src/utils/history.ts:10-12` |
| `RecentTrackRow` (`id, track, userEmail, createdAt, watchPosition?, watchDuration?`) | `src/db/db.ts:59-75` |
| `PlayCountRow` (`id, track, count, userEmail`) | `src/db/db.ts:134-139` |
| `FolderVisitRow` (`id, name, count, lastVisited, userEmail`) | `src/db/db.ts:140-146` |
| `PlaylistRow` (`id, name, createdAt, tracks[], coverImage?, pinned?, userEmail`) | `src/db/db.ts:49-58` |
| `favorites` = `Track & { userEmail, createdAt? }` | `src/db/db.ts:264-267`, `282-285` |
| `Track` (không có ảnh/base64; `streamUrl` = `/drive-stream/<id>`) | `src/types.ts:13-54` (streamUrl: `:17`) |

Script còn in thêm field `watchUpdatedAt` trên mỗi row history, vì **slice 3 dự
kiến thêm field đó** (chưa có trong `db.ts` hôm nay).

### Giả định (có chủ đích, không phải số đo của tài khoản thật)

| Giả định | Giá trị | Vì sao |
|---|---|---|
| favorites | **300 row** | Code **không có cap** cho favorites (đã grep `CAP|LIMIT` toàn `src/utils`: chỉ `history.ts` có cap). 300 là con số giả định cho thư viện lớn. |
| playlists | **50 playlist × 200 track** | Cũng **không có cap** trong code. 200 track/playlist là giả định nặng tay. |
| `coverImage` | **30% playlist (15/50) có cover**, data URL JPEG ~**40 KB** | `PlaylistRow.coverImage` là data URL (`src/db/db.ts:54`). 40 KB ≈ ảnh JPEG 30 KB nhị phân sau khi base64 (+33%). |
| settings | **25 setting**, mỗi cái `{value, updatedAt}` | Kích thước `settings-v1.json` theo thiết kế slice 1. |
| Track được persist | 9 field (`id, title, artist, streamUrl, size, modifiedTime, originalName, parentId, parentName`) | Bỏ các field transient (`restoreTime`, `queueItemId`, `folderGroupId`…) vì chúng là state của player/queue, không phải session. |

### Tính chất của số đo

- **Deterministic**: PRNG `mulberry32` seed cố định `0x51c0ffee`, không có
  `Math.random()` trần. Chạy 2 lần cho hash SHA-256 giống hệt (xem §7).
- **Byte thật**: `Buffer.byteLength(JSON.stringify(x), "utf8")`.
- **Là UPPER BOUND, không phải số đo tài khoản thật**: dữ liệu sinh ra **đúng
  bằng mức cap**, và `recentTracks`/`playCounts` được sinh **id khác nhau** trong
  khi thực tế hai bảng này phần lớn **trùng cùng một track** → số thật nhỏ hơn.
- Dữ liệu giả có title/artist tiếng Việt **có dấu** để byte count phản ánh UTF-8
  nhiều byte, không phải ASCII lạc quan.

---

## 2. Số đo thật (dán từ output script, không sửa)

```
==============================================================================
1) Per-table size (each table serialised on its own)
==============================================================================
  item                                    bytes            KB           MB  per-row
  ------------------------------------------------------------------------------
  recentTracks                          538393 B      525.8 KB      0.51 MB  538 B/row
  playCounts                            452694 B      442.1 KB      0.43 MB  453 B/row
  folderVisits                          143274 B      139.9 KB      0.14 MB  143 B/row
  favorites                             125491 B      122.5 KB      0.12 MB  418 B/row
  playlists (30% coverImage)           4179367 B     4081.4 KB      3.99 MB  83587 B/row
  playlists (no coverImage)            3564382 B     3480.8 KB      3.40 MB  71288 B/row
  ------------------------------------------------------------------------------
  SUM (all tables, no cover)           4824234 B     4711.2 KB      4.60 MB  —
  SUM (all tables, 30% cover)          5439219 B     5311.7 KB      5.19 MB  —

==============================================================================
2) settings-v1.json (single document, 25 settings)
==============================================================================
  settings-v1.json                        1682 B        1.6 KB      0.00 MB  67 B/row

==============================================================================
3) history-v1.json — ALL history tables in ONE document
==============================================================================
  history-v1 (30% coverImage)          5439324 B     5311.8 KB      5.19 MB  —
  history-v1 (no coverImage)           4824339 B     4711.3 KB      4.60 MB  —

==============================================================================
4) history split into 2 documents
==============================================================================
  A: recent+playCounts+folders         1134440 B     1107.9 KB      1.08 MB  —
  B: favorites+playlists (cover)       4304917 B     4204.0 KB      4.11 MB  —
  B: favorites+playlists (no cvr)      3689932 B     3603.4 KB      3.52 MB  —
  ------------------------------------------------------------------------------
  A + B (30% coverImage)               5439357 B     5311.9 KB      5.19 MB  —
  A + B (no coverImage)                4824372 B     4711.3 KB      4.60 MB  —

==============================================================================
5) How heavy is PlaylistRow.coverImage?
==============================================================================
  playlists WITH coverImage            4179367 B     4081.4 KB      3.99 MB  83587 B/row
  playlists WITHOUT coverImage         3564382 B     3480.8 KB      3.40 MB  71288 B/row
  coverImage overhead (delta)           614985 B      600.6 KB      0.59 MB  40999 B/row
  ------------------------------------------------------------------------------
  covered playlists: 15/50  → about 40.0 KB per covered playlist

==============================================================================
6) SUMMARY — 1 doc vs 2 docs
==============================================================================
  history-v1.json as 1 doc (30% cover)         5.19 MB  > 1 MB  ✗
  history-v1.json as 1 doc (no cover)          4.60 MB  > 1 MB  ✗
  history as 2 docs, A + B (30% cover)         5.19 MB  > 1 MB  ✗
  history as 2 docs, A + B (no cover)          4.60 MB  > 1 MB  ✗
  ------------------------------------------------------------------------------
  Threshold used here: 1 MB = 1048576 bytes
  settings-v1.json alone:       1.6 KB (1682 B)
  largest doc AFTER the split: B (    4.11 MB) — still over 1 MB

==============================================================================
7) Sensitivity — Track field set (why the numbers move)
==============================================================================
  recentTracks (9-field Track)          538393 B      525.8 KB      0.51 MB  538 B/row
  recentTracks (6-field Track)          414166 B      404.5 KB      0.39 MB  414 B/row
  delta (originalName+parentId+name)    124227 B      121.3 KB      0.12 MB  124 B/row
  ------------------------------------------------------------------------------
  → persisting fewer Track fields shrinks recentTracks by 23.1%

==============================================================================
8) Sensitivity — playlists carrying track IDs instead of full Tracks
==============================================================================
  playlists: full Tracks (30% cover)   4179367 B     4081.4 KB      3.99 MB  83587 B/row
  playlists: full Tracks (no cover)    3564382 B     3480.8 KB      3.40 MB  71288 B/row
  playlists: id refs (30% cover)        983052 B      960.0 KB      0.94 MB  19661 B/row
  playlists: id refs (no cover)         368067 B      359.4 KB      0.35 MB  7361 B/row
  B with id refs (no cover)             493617 B      482.0 KB      0.47 MB  —
  ------------------------------------------------------------------------------
  → id refs shrink playlists by 89.7% (no-cover comparison)
```

### Bảng tổng hợp (dễ đọc)

| Thành phần | Bytes | KB | MB | Ghi chú |
|---|---:|---:|---:|---|
| recentTracks (1000) | 538 393 | 525.8 | 0.51 | 538 B/row |
| playCounts (1000) | 452 694 | 442.1 | 0.43 | 453 B/row |
| folderVisits (1000) | 143 274 | 139.9 | 0.14 | 143 B/row |
| favorites (300) | 125 491 | 122.5 | 0.12 | 418 B/row |
| playlists (50×200, 30% cover) | 4 179 367 | 4 081.4 | **3.99** | **83 587 B/row** |
| playlists (no cover) | 3 564 382 | 3 480.8 | 3.40 | 71 288 B/row |
| **Playlist `coverImage` (delta)** | **614 985** | **600.6** | **0.59** | 15 ảnh × 40.0 KB |
| settings-v1.json (25 setting) | 1 682 | 1.6 | 0.002 | 67 B/setting |
| **history 1 doc (30% cover)** | **5 439 324** | 5 311.8 | **5.19** | |
| history 1 doc (no cover) | 4 824 339 | 4 711.3 | 4.60 | |
| doc A (recent+counts+folders) | 1 134 440 | 1 107.9 | **1.08** | |
| doc B (favorites+playlists, cover) | 4 304 917 | 4 204.0 | 4.11 | |
| doc B (favorites+playlists, no cover) | 3 689 932 | 3 603.4 | 3.52 | |
| doc B (no cover + track id refs) | 493 617 | 482.0 | **0.47** | biến thể §8 |

---

## 3. Quyết định: 1 doc hay 2 doc?

### Ngưỡng

**1 MB = 1 048 576 bytes.**

### Số thực tế

| Phương án | Số đo | So với ngưỡng 1 MB |
|---|---:|---|
| 1 doc, có cover | **5 439 324 B = 5.19 MB** | **gấp 5.19 lần** ✗ |
| 1 doc, không cover | 4 824 339 B = 4.60 MB | gấp 4.60 lần ✗ |
| 2 doc A + B, có cover | 5 439 357 B = 5.19 MB | ✗ |
| 2 doc A + B, không cover | 4 824 372 B = 4.60 MB | ✗ |

### QUYẾT ĐỊNH: **TÁCH 2 DOC**

Ranh giới tách:

- **Doc A (`history-a-v1.json`)** = `recentTracks` + `playCounts` + `folderVisits`
  → **1 134 440 B (1.08 MB)**.
  Đây là dữ liệu **sinh ra do HÀNH VI NGHE**: mỗi lần play ghi lại, tần suất cao.
- **Doc B (`history-b-v1.json`)** = `favorites` + `playlists`
  → **3 689 932 B (3.52 MB)** khi bỏ cover, **4 304 917 B (4.11 MB)** khi giữ cover.
  Đây là dữ liệu **do người dùng CHỦ ĐỘNG tạo**: favorite/playlist, tần suất thấp,
  và là nơi duy nhất chứa payload nặng (`coverImage`).

### Lý do (dựa trên số, không dựa trên cảm tính)

1. **Vượt ngưỡng quá xa**: 1 doc là 5.19 MB = **5.19× ngưỡng 1 MB**. Không có
   cách nào gọi 1 doc là "vừa" ở đây.
2. **Tách theo tần suất ghi (write amplification)**: nếu gộp 1 doc, **mỗi lần
   play** (A đổi) phải PUT lại toàn bộ 5.19 MB — trong đó 3.99 MB là playlists
   không hề đổi. Tách ra thì mỗi lần play chỉ ghi lại **1.08 MB** (A). Đây là lý
   do mạnh nhất và **không phụ thuộc** vào ước lượng 200 track/playlist.
3. **Tách theo đơn vị xung đột**: A xung đột theo *từng row track* (last-writer-wins
   theo `watchUpdatedAt`/`createdAt`), B xung đột theo *từng playlist/favorite*.
   Gộp 1 doc thì một lần merge lỗi ở playlist làm hỏng cả lịch sử nghe.
4. **`coverImage` cần xử lý riêng, không nên nằm trong doc** (xem §5).

### CẢNH BÁO: tách 2 doc là CẦN nhưng CHƯA ĐỦ

- Doc A **1 134 440 B = 1.08 MB vẫn vượt ngưỡng 8.2%**.
- Doc B **3.52 MB (không cover) vẫn vượt ngưỡng 3.5 lần**.

Nghĩa là: sau khi tách, slice 1 **vẫn phải** chọn thêm ít nhất một biện pháp cho
từng doc. Các phương án đã ĐO được:

| Biện pháp | Tác động đã đo | Áp dụng cho |
|---|---|---|
| Bỏ `coverImage` khỏi payload | −614 985 B (−0.59 MB) | doc B |
| Playlist chỉ gửi `trackIds` thay vì full `Track` | playlists 3 564 382 → **368 067 B (−89.7%)** | doc B |
| Bỏ 3 field Track (`originalName`, `parentId`, `parentName`) | recentTracks −124 227 B (−23.1%) | doc A |
| Nén (gzip/zstd) trước khi PUT | **CHƯA ĐO** — không đưa vào quyết định | cả hai |

Nếu áp 2 biện pháp đầu cho B: **doc B = 493 617 B (0.47 MB) ✓ dưới ngưỡng**.
Doc A vẫn 1.08 MB → slice 1 phải chốt thêm quy tắc cho A (giảm cap sync, rút gọn
field, hoặc nén). **Slice 0 không tự quyết định thay slice 1.**

---

## 4. Kiểm kê key

Tổng: **47 key** — **14 SYNCABLE**, **24 MACHINE-ONLY**, **5 SECRET**, **4 SKIP**.

Chú thích: key có hậu tố `::<email>` hoặc `:<email>` là key **scope theo tài
khoản** (theo `src/utils/storageKeys.ts` + `playerPersistence.ts:59-64` +
`shortcuts/storage.ts:63-67` + `folderScanScope.ts:40-42`).

### 4.1 SYNCABLE (14) — chỉ những cái thực sự là *cài đặt người dùng*

| Key | Nguồn (file:dòng) | Loại | Lý do |
|---|---|---|---|
| `drplay_theme` | `src/hooks/useTheme.ts:12`, `:69` | SYNCABLE | Sở thích hiển thị thuần tuý (`light/dark/system`), cùng ý nghĩa trên mọi máy. |
| `drplay_language` | `src/utils/storageKeys.ts:6` (ghi: `src/ui/Settings/components/LanguageDropdown.tsx:20`) | SYNCABLE | Ngôn ngữ UI là preference, không phụ thuộc phần cứng. |
| `drplay_watch_bar_audio` | `src/utils/displaySettings.ts:28` | SYNCABLE | Bật/tắt thanh tiến trình cho audio — preference hiển thị. |
| `drplay_watch_bar_video` | `src/utils/displaySettings.ts:29` | SYNCABLE | Như trên, cho video. |
| `drplay_watch_bar_recent_files` | `src/utils/displaySettings.ts:33` | SYNCABLE | Như trên, theo từng view. |
| `drplay_watch_bar_recently_added` | `src/utils/displaySettings.ts:34` | SYNCABLE | Như trên. |
| `drplay_watch_bar_my_drive` | `src/utils/displaySettings.ts:35` | SYNCABLE | Như trên. |
| `drplay_watch_bar_liked` | `src/utils/displaySettings.ts:36` | SYNCABLE | Như trên. |
| `drplay_resume_from_last_position` | `src/utils/displaySettings.ts:39` | SYNCABLE | Hành vi phát lại mà người dùng mong đợi giống nhau trên mọi máy. |
| `drplay_metadata_fetch_enabled` | `src/utils/metadata/settings.ts:3` | SYNCABLE | Bật/tắt fetch metadata — preference người dùng, không phải khả năng máy. |
| `drplay_minimize_to_tray` | `src/appUiState.ts:15` | SYNCABLE | Preference hành vi app (thu xuống tray). |
| `drplay_sort_option` | `src/utils/storageKeys.ts:17` (ghi: `src/ui/layouts/TabContentRouter.tsx:164`) | SYNCABLE | Cách sắp xếp danh sách là sở thích người dùng. **Lưu ý:** hiện bị xoá khi logout (`src/utils/sessionCleanup.ts:13`) — khi sync phải quyết định lại chính sách này. |
| `drplay_skip_actions_v1` | `src/store/skipSegmentsStore.ts:51` | SYNCABLE | Đây là **setting của tính năng skip** (map `category → off/ask/auto`). **Dữ liệu segment đi đường khác** — qua `drplay_config.json` trong Drive `appDataFolder` (`src/utils/skipSegments/sync.ts:1-35`). Chỉ sync preference, KHÔNG sync segment qua R2. |
| `drplay_shortcut_overrides_v1` | `src/player/commands/shortcuts/storage.ts:34` | SYNCABLE | Phím tắt người dùng tự đặt; key đã scope `::<email>`, là preference thuần. |

### 4.2 MACHINE-ONLY (24) — **tuyệt đối không sync**

| Key | Nguồn (file:dòng) | Loại | Lý do |
|---|---|---|---|
| `drplay_current_user_email` | `src/utils/storageKeys.ts:4` | MACHINE-ONLY | Danh tính tài khoản **của máy này**. Sync nó = tự động đăng nhập tài khoản lạ trên máy khác. |
| `drplay_root_folder` | `src/utils/storageKeys.ts:7` | MACHINE-ONLY | Root đang chọn; **đã sync qua Drive config** (`drplay_config.json`, `src/utils/driveConfig.ts:6`). Sync thêm = hai nguồn sự thật. |
| `drplay_root_folders` | `src/utils/storageKeys.ts:9` | MACHINE-ONLY | Danh sách root **đã sync qua Drive config** (`src/hooks/driveInit/rootConfig.ts:60`, `rootCache.ts:52`). Không sync lại lần 2. |
| `drplay_root_folders_updated_at` | `src/utils/storageKeys.ts:13` | MACHINE-ONLY | Mốc commit **của máy này** dùng để so với `updatedAt` remote; là đồng hồ/trạng thái cục bộ. |
| `drplay_current_folder_id` | `src/utils/storageKeys.ts:14` | MACHINE-ONLY | Trạng thái điều hướng (đang mở folder nào). |
| `drplay_current_folder_name` | `src/utils/storageKeys.ts:15` | MACHINE-ONLY | Như trên. |
| `drplay_folder_history` | `src/utils/storageKeys.ts:16` | MACHINE-ONLY | Back/forward stack của explorer. |
| `drplay_nav_state` | `src/utils/storageKeys.ts:18` — **thực tế nằm trong IndexedDB `syncState`, không phải localStorage** (`src/hooks/useNavStatePersistence.ts:65`) | MACHINE-ONLY | Vị trí điều hướng + history; xem §6 điểm lệch 1. |
| `drplay_sidebar_open` | `src/utils/sidebarState.ts:7` | MACHINE-ONLY | **Chọn MACHINE-ONLY, không sync.** Đây là trạng thái layout cửa sổ: laptop màn nhỏ muốn sidebar đóng, desktop muốn mở. Sync sẽ làm layout nhảy mỗi lần thiết bị kia toggle. |
| `drplay_download_path` | `src/utils/downloadPath.ts:4` | MACHINE-ONLY | Đường dẫn tuyệt đối trên ổ đĩa máy này (`D:\Music` không tồn tại trên máy kia). |
| `drplay_upload_streams` | `src/utils/storageKeys.ts:30` | MACHINE-ONLY | Knob truyền tải theo máy; chính comment nguồn nói rõ "device-local transfer knobs, not account state" (`src/utils/uploadSettings.ts:8-22`). |
| `drplay_upload_chunk_mib` | `src/utils/storageKeys.ts:31` | MACHINE-ONLY | Như trên (RAM budget khác nhau theo máy). |
| `drplay_last_session` | `src/utils/playerPersistence.ts:25` | MACHINE-ONLY | Track/thời điểm phát cuối **của máy này**; là session, không phải preference. |
| `drplay_queue` (kv) | `src/utils/playerPersistence.ts:26`, `:255` | MACHINE-ONLY | Hàng đợi phát hiện tại của máy. |
| `drplay_playmode` (kv) | `src/utils/playerPersistence.ts:27`, `:263` | MACHINE-ONLY | Play mode của phiên máy này (shuffle/repeat…). |
| `drplay_home_visit` | `src/ui/HomeTab/useHomeData.ts:36` | MACHINE-ONLY | **sessionStorage**, không phải localStorage — đếm lượt ghé Home để đổi greeting. Thuần máy/phiên. |
| `drplay.downloadFab.position` | `src/utils/downloadFabPosition.ts:15` | MACHINE-ONLY | Toạ độ FAB theo pixel trong content area — phụ thuộc kích thước cửa sổ từng máy. |
| `drplay_chapter_scope_v1:<email>` | `src/utils/chapters/folderScanScope.ts:34` (`:40-42`) | MACHINE-ONLY | Folder chọn để scan chapter — tham chiếu tới folder id của tài khoản, và là state tính năng cục bộ, không phải preference portable. |
| `__drplay_metadata_lru` | `src/utils/metadata/constants.ts:3` (ghi: `src/utils/metadata/cache.ts:99`) | MACHINE-ONLY | Bookkeeping LRU của metadata cache — cache thuần, sync = vô nghĩa và ghi đè cache máy kia. |
| `drplay_chapters_scan_v1:<email>:<folderId>` (kv) | `src/utils/chapters/scanLedger.ts:44`, `:64-66` | MACHINE-ONLY | Sổ ghi lần scan trước (~1000 entry/folder) — bookkeeping cục bộ, mất thì chỉ tốn 1 lần scan lại. |
| `upload_folder_map::<batchId>` (kv) | `src/utils/uploadFolderMapStore.ts:25` | MACHINE-ONLY | Map relDir→folderId của batch upload đang chạy **trên máy này**. |
| `startPageToken` (IDB `syncState`) | `src/workers/syncState.ts:13` | MACHINE-ONLY | Con trỏ Drive Changes của máy này; sync nó = bỏ mất delta của máy kia. |
| `fullSyncCheckpoint` (IDB `syncState`) | `src/workers/fullSyncCheckpoint.ts:34` | MACHINE-ONLY | Tiến độ full-sync đang chạy của máy này. |
| `fullSyncChain:<id>` (IDB `syncState`) | `src/workers/fullSyncCheckpoint.ts:46` | MACHINE-ONLY | Cursor từng chain của full-sync; cùng lý do. |

### 4.3 SECRET (5) — không bao giờ rời máy, không log, không sync

| Key | Nguồn (file:dòng) | Loại | Lý do |
|---|---|---|---|
| `drplay_access_token` | `src/utils/storageKeys.ts:19` | SECRET | OAuth access token Google. |
| `drplay_refresh_token` | `src/utils/storageKeys.ts:20` | SECRET | Refresh token (fallback localStorage khi keyring lỗi — `src/utils/refreshTokenStore.ts:196-206`). |
| `drplay_token_time` | `src/utils/storageKeys.ts:21` | SECRET | Thời điểm cấp token — metadata của credential, không có giá trị sync và làm lộ mốc phiên. |
| `drplay_refresh_token_newer` | `src/utils/storageKeys.ts:26` | SECRET | Marker cho biết bản localStorage của refresh token **mới hơn** keyring — tiết lộ trạng thái credential. |
| `uploadSessions.sessionUri` (IDB table `uploadSessions`) | `src/db/db.ts:92-132`, field comment `:101-102` | SECRET | **Resumable upload URI = write credential** cho 1 file. Comment nguồn: "a signed WRITE credential … NOTHING logs it". Sync = tặng quyền ghi Drive cho nơi khác. |

### 4.4 SKIP (4) — nội bộ/legacy, không đụng tới

| Key | Nguồn (file:dòng) | Loại | Lý do |
|---|---|---|---|
| `drplay_skip_mode_v1` | `src/store/skipSegmentsStore.ts:59` | SKIP | **Legacy**, chỉ đọc 1 lần để migrate sang `drplay_skip_actions_v1` rồi **không bao giờ ghi lại** (`:54-60`). Sync key chết = mang rác sang máy khác. |
| `drplay_skip_categories_v1` | `src/store/skipSegmentsStore.ts:60` | SKIP | Cùng lý do legacy như trên. |
| `drplay_show_date_recent_files` | chỉ xuất hiện trong `src/utils/displaySettings.test.ts:322,375-376` (test khẳng định **bị bỏ qua**) | SKIP | Không có code production nào đọc/ghi. Di sản đã chết. |
| `drplay_buffer_seconds` (kv) | chỉ trong `src/db/db.test.ts:11-12,248,376` | SKIP | Giá trị legacy dùng làm mẫu trong test migration DB; không có production writer. |

### 4.5 Key "trông như setting" nhưng là per-machine — CẢNH BÁO

Đừng sync 6 key sau dù chúng nằm cạnh các preference thật:

1. **`drplay_sidebar_open`** — layout, phụ thuộc kích thước cửa sổ (§4.2).
2. **`drplay_chapter_scope_v1`** — trỏ tới folder id; folder đó có thể không tồn tại trên thiết bị/tài khoản khác.
3. **`drplay_sort_option`** — SYNCABLE, nhưng hiện **bị xoá khi logout** (`sessionCleanup.ts:13`). Nếu sync mà vẫn xoá local khi logout, lần đăng nhập sau sẽ kéo lại giá trị cũ từ cloud → hành vi mâu thuẫn với ý định "reset khi logout". Slice 1 phải chốt.
4. **`drplay_upload_streams` / `drplay_upload_chunk_mib`** — là số người dùng chọn trong Settings (trông y hệt setting), nhưng là knob phần cứng/RAM.
5. **`drplay_root_folders` + `drplay_root_folders_updated_at`** — là lựa chọn của người dùng, nhưng **đã có đường sync riêng** (Drive config). Thêm R2 = hai writer cùng một khái niệm.
6. **`drplay_last_session` / `drplay_queue` / `drplay_playmode`** — trông giống "sở thích nghe" nhưng là session của máy.

---

## 5. Dữ liệu nặng cần loại khỏi payload

### `PlaylistRow.coverImage`

- Nguồn: `src/db/db.ts:49-58`, field `coverImage?: string` (`:54`) — là **data URL**
  (`data:image/jpeg;base64,…`), ảnh bìa người dùng tự đặt cho playlist.
- **Số đo:** 15/50 playlist có cover → **614 985 B (600.6 KB, 0.59 MB)**.

| Tỷ lệ | Giá trị |
|---|---|
| Trên toàn payload 1 doc | 614 985 / 5 439 324 = **11.3%** |
| Trên doc B (có cover) | 614 985 / 4 304 917 = **14.3%** |
| Trên bảng playlists | 614 985 / 4 179 367 = **14.7%** |
| Trung bình mỗi playlist có cover | **40.0 KB** (data URL) |

- **Chi tiết đáng chú ý:** 40 KB data URL thực chất chỉ là **~30 KB ảnh JPEG nhị
  phân**; base64 làm phình **+33%**. Gzip gần như không cứu được (JPEG đã nén).

### Đề xuất (KHÔNG sửa code ở slice này)

**Có — loại `coverImage` khỏi document JSON.** Ba phương án, xếp theo mức khuyến nghị:

1. **(Khuyến nghị) Đưa cover lên R2 dưới dạng object riêng**, document chỉ giữ
   `coverKey` (ví dụ `covers/<sha256>.jpg`) → doc nhỏ đi 614 985 B, ảnh vẫn sync
   được qua cùng hạ tầng R2, và có thể cache/CDN riêng.
   Với doc B: 4 304 917 → **3 689 932 B (3.52 MB)**; cộng thêm biện pháp id-refs
   (§3) → **493 617 B (0.47 MB) ✓ dưới 1 MB**.
2. **Không sync cover** (chỉ sync metadata playlist). Đơn giản nhất, nhưng mất ảnh
   bìa khi đổi máy — cần người dùng đồng ý.
3. **Sync nhưng tách doc riêng theo playlist** (`playlist-cover-<id>.json`).
   Không khuyến nghị: N object nhỏ, N lần PUT, khó merge.

---

## 6. Điểm lệch so với mô tả trong spec

1. **`drplay_nav_state` KHÔNG nằm trong localStorage.** Nó là key của bảng
   IndexedDB `syncState` (`src/hooks/useNavStatePersistence.ts:65`,
   `src/db/db.ts:263`). Vẫn phân loại MACHINE-ONLY.
2. **`drplay_home_visit` nằm trong `sessionStorage`**, không phải localStorage
   (`src/ui/HomeTab/useHomeData.ts:36`). MACHINE-ONLY, và không thuộc phạm vi
   quét localStorage.
3. **`drplay_root_folder` / `drplay_buffer_seconds` không phải key kv đang dùng.**
   `drplay_root_folder` là **localStorage** (`storageKeys.ts:7`); `drplay_buffer_seconds`
   chỉ còn trong test DB migration, không có production writer.
4. **`favorites` và `playlists` KHÔNG có cap trong code.** Spec cho con số
   300 / 50, nhưng grep `CAP|LIMIT` toàn `src/utils` chỉ thấy cap của `history.ts`
   và `driveRangeTokenizer.ts`. 300/50 là **giả định của phép đo**, không phải
   hằng số code — đã ghi rõ trong script và §1.
5. **`drplay_upload_streams` / `drplay_upload_chunk_mib` vẫn tồn tại** dù comment
   lịch sử nói "upload đã bị bỏ" (bảng `uploadSessions` bị drop ở schema v11 rồi
   **thêm lại ở v15**, `src/db/db.ts:477-549`). Upload đang hoạt động trở lại →
   `uploadSessions.sessionUri` là SECRET đang tồn tại thật.
6. **Playlist chiếm ưu thế tuyệt đối** (3.99/5.19 MB = 77% payload 1-doc) —
   spec không dự đoán điều này; nó đổi trọng tâm tối ưu của slice 1 từ
   "history rows" sang "playlist track payload".

---

## 7. Verify (đã chạy)

```
node scripts/measure-sync.mjs         → chạy thành công (output ở §2)
node scripts/measure-sync.mjs (lần 2) → SHA-256 GIỐNG HỆT lần 1
  871B12D39DFF6FA21C7FE26D801C26B1EE2546B02B948FE3258F99966D271377  (run 1)
  871B12D39DFF6FA21C7FE26D801C26B1EE2546B02B948FE3258F99966D271377  (run 2)
  → IDENTICAL: deterministic
```

`tsc` / `eslint`: **N/A** — chỉ thêm `.mjs` + `.md`, không đụng file TS/TSX.

---

## 8. Rủi ro / lưu ý

1. **`Track` được lưu NGUYÊN OBJECT** vào `recentTracks`/`playCounts`
   (`src/types.ts:8-11`, `:35-39`). Nếu sau này thêm field nặng vào `Track`
   (ảnh, waveform, transcript…), payload sync phình **âm thầm** — không có
   migration, không có cảnh báo. Đã đo độ nhạy: chỉ 3 field thừa
   (`originalName`, `parentId`, `parentName`) đã chiếm **23.1%** của recentTracks.
   → Slice 1 nên chốt **allowlist field** khi serialize, đừng spread cả object.
2. **`streamUrl` là `/drive-stream/<id>` — an toàn để sync.** Đây là đường dẫn
   proxy của chính app (service worker chặn và gắn token khi request), **không
   phải token và không phải URL Drive có chữ ký**. Không có credential trong URL.
3. **Số đo là upper bound.** `recentTracks` và `playCounts` trong thực tế chia sẻ
   cùng track id; script sinh id khác nhau (chọn phía an toàn). Tài khoản nhẹ sẽ
   nhỏ hơn nhiều.
4. **`playlists × tracks` là biến số lớn nhất và chưa có cap.** Một người dùng có
   50 playlist × 2000 track sẽ làm payload lớn gấp 10 lần ước lượng này. Khuyến
   nghị slice 1 đặt **cap cứng cho playlist sync** hoặc gửi id-refs, đừng dựa vào
   hành vi người dùng.
5. **Chưa đo nén.** gzip/zstd trên JSON này chưa được đo (script chỉ đo JSON thô).
   JSON lặp khoá nhiều nên tỷ lệ nén thường tốt, nhưng **không có số** → không
   đưa vào quyết định §3.
6. **Đa tài khoản:** `recentTracks`/`playCounts`/`folderVisits`/`favorites` có PK
   `[userEmail+id]` (`src/db/db.ts:379-382`). Payload sync **phải** mang
   `userEmail` và phải tách theo tài khoản ở remote, nếu không hai tài khoản trên
   cùng máy sẽ ghi đè nhau đúng cái bug mà schema v7 đã sửa.
7. **Không có secret nào trong các file của slice này.** `wa_credential.json`
   không được mở/đọc. Không token, không email thật trong script (chỉ
   `listener@example.com`).
8. **`drplay_sort_option` bị xoá khi logout** (`src/utils/sessionCleanup.ts:13`)
   nhưng được xếp SYNCABLE — đây là xung đột chính sách cần slice 1 chốt, không
   phải lỗi của slice này.
