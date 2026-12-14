# Investigation — folder-scoped search và file chưa vào Dexie

Ngày: 2026-12-11. Nhánh `fix/pending-issues`. **Chỉ đọc code/test, không sửa code.**
Phạm vi: hybrid search (local MiniSearch + Drive `files.list`), chế độ global vs
recursive (folder-scoped). Không xét Shared Drive (đã loại), không xét
metadata/download/listing/sync/playback.

> **CẬP NHẬT 2026-12-15:** đã triển khai **chế độ thứ ba `"folder"`** (chỉ con trực
> tiếp của folder đang mở, local-only, 0 request Drive; VIRTUAL_ROOT = chính các
> configured root). Đây KHÔNG phải phương án A/B/C dưới đây (A/B đều mở Drive cho
> scope đệ quy) — xem hợp đồng đã chốt ở `docs/plan-hybrid-search-and-neutral-labels.md`,
> mục "Bổ sung 2026-12-15 — chế độ search thứ ba (folder-only)". Gap của `recursive`
> (mục 1-2 dưới đây) **vẫn còn nguyên**: recursive vẫn local-only.

## 1. Câu hỏi và trả lời ngắn

| Câu hỏi | Trả lời |
|---|---|
| Search trong 1 folder (recursive) có gọi Drive fallback? | **KHÔNG.** Gate đòi `mode === "global"`. |
| File trong folder đó nhưng chưa từng sync/browse vào `db.files` có hiện? | **KHÔNG**, không có đường nào (local index thiếu row, Drive bị tắt). |
| `remoteScope` chứng minh được "thuộc folder đang search"? | Không. Nó chỉ chứng minh "chuỗi tổ tiên chạm một **configured root**". Không có `currentFolderId` trong input. |
| Recursive lấy danh sách file từ đâu? | MiniSearch index dựng từ **toàn bộ `db.files`** (Dexie), rồi scope bằng BFS `computeRootMembership` + `computeSubtreeIds` **trên index**. Không có Drive. |

Kết luận: **có gap thật** ở chế độ folder-scoped (recursive). Ở chế độ global
(mặc định) thì file chưa sync **có** hiện, nhưng chỉ khi qua đủ các cổng + chứng
minh được scope.

## 2. Dẫn chứng

### 2.1 Hai chế độ, mặc định là global

- `src/hooks/useDriveSearch.ts:20` — `SearchMode = "global" | "recursive"`.
- `src/hooks/useDriveSearch.ts:98` — state mặc định `"global"`.
- `src/hooks/useDriveSearch.ts:119-128` — `context` gửi worker luôn kèm
  `mode` và `currentFolderId` (nếu có).
- `src/hooks/useDriveSearch.ts:147-152` — remote hook nhận `mode: searchMode`.
- `src/ui/MainContent/MainContent.tsx:513-521` — nút toggle chỉ đảo
  global ↔ recursive.
- `src/locales/vi/translation.json:602-605` — nhãn: "Tìm trong toàn bộ thư viện"
  / "Tìm trong thư mục này và các thư mục con".
- `src/hooks/useDriveExplorer.ts:123-124` — khi có query, danh sách hiển thị là
  `globalSearchItems` (kết quả search), **không** lọc thêm theo folder hiện tại.
  Nghĩa là "search trong folder" chỉ có nghĩa khi user bật recursive.

### 2.2 Gate của remote search: recursive bị chặn

- `src/hooks/useDriveRemoteSearch.ts:129-151` — `isRemoteSearchEnabled` yêu cầu
  ĐỒNG THỜI: token, `mode === "global"` (:139), `rootIds.length > 0` (:140),
  account không rỗng và không phải sentinel `DEFAULT_USER_EMAIL` (:147-148),
  query trim ≥ 2 ký tự (:149).
- `src/hooks/useDriveRemoteSearch.ts:257-262` — effect tăng seq rồi `return`
  ngay khi `!enabled` (không tạo timer, không fetch).
- `src/hooks/useDriveRemoteSearch.ts:399` — `if (!enabled) return IDLE_STATE;`.
- `src/hooks/useDriveRemoteSearch.ts:31,379-381` — debounce 500ms, 1 request/query
  đã settle.

Hệ quả: recursive → `hits = []`, `status = "idle"` → không có request nào, và
band UI (vốn chỉ hiện khi pending/error/có hit/hidden/incomplete) cũng không nói
gì — user không được giải thích.

### 2.3 Local index = mirror Dexie, không hơn

- `src/search/search.worker.ts:258-274` — rebuild đọc `deps.db.files.toArray()`
  và `metadataCache.toArray()`, lọc theo owner email rồi build index.
- `src/search/searchEngine.ts:166-189` — doc của index sinh từ `files` (mỗi row
  Dexie 1 doc).
- `src/db` mirror được nuôi bởi browse/on-demand + sync:
  - `src/hooks/useDriveOnDemandFetch.ts:49-56, 68-80` — mỗi lần mở folder đều
    list folder đó rồi upsert; `:180` `bulkPut`.
  - `src/hooks/useDriveListing.ts:111-118` — listing đọc `db.files` theo
    `[userEmail+parentId]`.
- Hệ quả: folder/file **chưa từng** browse hay sync → không có row → không có
  doc → local search không thể trả.

### 2.4 Recursive scope tính hoàn toàn trên index

- `src/search/search.worker.ts:332-334` — `rootIds` rỗng → trả `[]` (fail closed).
- `src/search/search.worker.ts:371-391` — dựng `SearchQueryScope` rồi gọi engine.
- `src/search/searchEngine.ts:376-420`:
  - `:380` không scope → `[]`.
  - `:383-388` `inRootIds` = `computeRootMembership(...)`; rỗng → `[]`.
  - `:390-403` recursive: `VIRTUAL_ROOT_ID` → scope = toàn bộ roots; thiếu
    `currentFolderId` → `[]` (fail closed).
  - `:408` folder hiện tại **phải** nằm trong `inRootIds`, nếu không → `[]`.
  - `:412-418` `computeSubtreeIds(parentToChildren, currentFolderId)`, bỏ chính
    folder, rỗng → `[]`.
- `src/search/searchEngine.ts:199-210` — `parentToChildren` dựng từ **doc của
  index**; `:291-311` `computeSubtreeIds` BFS trên adjacency đó.
- `src/search/searchEngine.ts:247-287` — `computeRootMembership` cũng BFS trên
  index (đọc chú thích `:240-246`: root không có doc vẫn seed được nếu có con
  trỏ `parentId` tới nó).

Hệ quả kép: (a) file không có trong Dexie không bao giờ là kết quả; (b) một
**subfolder chưa browse** không phải node của adjacency → BFS dừng ở đó, nên file
nằm sâu trong nhánh chưa browse cũng không thể được tìm thấy, dù folder cha đã có
trong Dexie.

### 2.5 `remoteScope` chỉ chứng minh "chạm configured root"

- `src/search/remoteScope.ts:33-38` — input chỉ có `getLocalParent`,
  `fetchDriveParents`; **không** có `currentFolderId`/target folder.
- `src/search/remoteScope.ts:215-246` — `walkToRoot`: hit.id là root → inScope;
  ngược lại đi ngược từ `hit.parentId`, chạm `rootIds` ở bất kỳ bước nào →
  inScope; gặp terminal → outOfScope; không chứng minh được (cycle/depth/budget/
  lookup fail) → unresolved.
- `src/search/remoteScope.ts:258-294` — `filterHitsToRootScope`; `:267-269`
  không có root → mọi hit là unresolved (fail closed).
- Ngân sách cứng: `:67-68` budget 20 lookup Drive/lần gọi, max depth 20.
- `src/hooks/useDriveRemoteSearch.ts:339-367` — mirror trước
  (`db.files.get([account, id])` → `parentId`), Drive `files.get?fields=parents`
  chỉ cho folder mirror chưa biết; cache theo account.

Hệ quả: nếu folder user đang đứng **không** nằm dưới một configured root thì
(a) local recursive trả `[]` (`searchEngine.ts:408`), (b) global remote cũng
hidden vì outOfScope (test R4). Folder càng sâu/càng "lạnh" thì càng dễ rơi vào
`unresolved` (hidden) do budget 20/query.

### 2.6 Chế độ global thì tìm được file chưa sync — có điều kiện

- `src/search/driveSearchQuery.ts:121-135` — 1 `files.list` với
  `q=(name contains ...) and trashed=false`, `pageSize=1000`,
  `corpora=allDrives` (`:48`), `includeItemsFromAllDrives`/`supportsAllDrives`.
  Không có tham số folder → phạm vi là cả account, sau đó mới lọc scope.
- `src/search/driveSearchQuery.ts:208-228` — map row → hit, lọc media.
- `src/search/mergeSearchHits.ts:75-99` — merge, dedupe theo id (local thắng),
  sort chung, cap 500 (`GLOBAL_SEARCH_LIMIT`, `useDriveSearch.ts:13`), hiển thị
  tối đa `DRIVE_SEARCH_REMOTE_LIMIT = 100` (`driveSearchQuery.ts:33`).
- Điều kiện để đúng: global mode + token + ≥1 configured root + account đã
  hydrate + query ≥2 ký tự + chờ qua debounce 500ms + chuỗi tổ tiên chứng minh
  được trong budget/depth + folder nằm dưới configured root + hit rơi trong
  trang đầu 1000 row.

## 3. Test đã đọc / đã chạy

Pin hành vi hiện tại:

- `src/hooks/useDriveRemoteSearch.test.tsx:143-181` — **R1**: recursive (cùng
  query ngắn, không root, không token) → `idle`, **0 request**.
- `src/hooks/useDriveRemoteSearch.test.tsx:219-263` — **R2**: hit `f1` chỉ có từ
  Drive (không có row trong `db.files`), chuỗi tổ tiên chứng minh bằng folder
  rows trong mirror → hiện. Đây chính là bằng chứng "global tìm được file chưa
  sync".
- `src/hooks/useDriveRemoteSearch.test.tsx:299-348` — **R4**: hit ngoài root bị
  ẩn, `hiddenCount = 1`.
- `src/hooks/useDriveSearch.test.tsx:119-146` — **H4**: recursive chỉ trả trong
  subtree (dữ liệu test đều nằm trong Dexie).
- `src/hooks/useDriveSearch.test.tsx:108-117` — **H3**: `rootFolders` rỗng → `[]`.
- `src/hooks/useDriveSearch.remote.test.tsx:130-166` — **M2**: remote hit (id chỉ
  có từ Drive) được merge vào kết quả global.
- `src/search/searchEngine.test.ts` — **R7** (recursive = subtree, loại chính
  folder), **R8** (VIRTUAL_ROOT = toàn bộ roots), **R9** (folder ngoài roots →
  `[]`), **R1** (rootIds rỗng → `[]`).
- `docs/plan-hybrid-search-and-neutral-labels.md:60-70` (quyết định 5: remote chỉ
  global, recursive local-only), `:91` (hợp đồng "Recursive mode: không đổi hành
  vi, không gọi Drive"), `:187-189` (ghi rõ "recursive mode vẫn local-only" trong
  mục chưa làm).

Lệnh đã chạy (scoped, không full suite/build):

```
node ./node_modules/vitest/vitest.mjs run src/hooks/useDriveRemoteSearch.test.tsx src/search/remoteScope.test.ts src/search/searchEngine.test.ts
→ 3 files passed, 76 tests passed (26.35s)
```

(`npx` bị chặn bởi execution policy trên máy này — dùng `node .../vitest.mjs`.)

## 4. Phương án sửa tối thiểu (CHƯA triển khai — chờ approval)

Mục tiêu: folder-scoped search tìm được file chưa vào Dexie mà không phá
fail-closed và không đốt quota vô hạn.

### Phương án A (khuyến nghị) — mở remote cho recursive, scope = folder hiện tại

1. Bỏ điều kiện `mode === "global"` khỏi gate (`useDriveRemoteSearch.ts:139`) và
   thêm `currentFolderId` vào options/identity (identity phải gồm folder id để
   đổi folder là đổi lifecycle, tránh hiện kết quả của folder cũ).
2. Mở rộng `remoteScope` bằng một target scope tuỳ chọn:
   - `inScope` nếu chuỗi tổ tiên đi ngược từ `hit.parentId` **đi qua**
     `currentFolderId`; hoặc hit.id chính là `currentFolderId` (folder hiện tại
     là container nên loại khỏi kết quả, giống local).
   - Fallback nhanh, không tốn quota: nếu `parentId` của hit nằm trong
     `computeSubtreeIds` của mirror thì inScope ngay (mirror đã có adjacency).
   - Vẫn phải là con cháu của configured root (điều kiện hiện có) → giữ nguyên
     tính fail-closed của library.
3. Query Drive giữ nguyên `name contains` + `corpora=allDrives` (không có cách
   lọc descendant server-side — `remoteScope.ts:11-20` dẫn docs), nên vẫn 1
   `files.list`/query; phần "thuộc folder" chứng minh client-side.

Trade-off:
- Tốc độ: thêm 1 request Drive + chờ debounce 500ms cho cả recursive → search
  trong folder chậm hơn hiện tại (hiện ~150ms local) và có thể hiện 2 giai đoạn
  (local trước, Drive sau) như global.
- Quota: `files.list` = 100 units/query đã settle (comment
  `driveSearchQuery.ts:22-24`); + tối đa 20 `files.get`/query cho folder mirror
  chưa biết. User đổi mode liên tục sẽ tốn gấp đôi so với chỉ global.
- Phạm vi: chỉ tìm được hit có chuỗi tổ tiên chứng minh được trong budget 20 /
  depth 20. Mirror càng lạnh (chưa full sync) thì tỉ lệ `unresolved` càng cao →
  vẫn có thể "không thấy file" nhưng ít nhất UI đếm được `hidden` và nói thật.
- Kết quả vẫn giới hạn 100 hit hiển thị / 1000 row trang đầu và chỉ 1 trang
  (chưa phân trang remote).

### Phương án B — BFS liệt kê subtree từ Drive rồi search trong đó

Gọi `files.list` với `'<folderId>' in parents` cho folder hiện tại và đệ quy
từng subfolder, rồi search local trên tập đó. Chính xác phạm vi nhất nhưng:
- 1 request/folder (100 units mỗi request) → folder 50 subfolder = 5000 units
  cho 1 lần tìm; phải cache + giới hạn độ sâu/số folder.
- Latency cao (N round trip tuần tự song song có giới hạn).
- Chỉ nên làm nếu cần "search chính xác trong cây" và chấp nhận quota.

### Phương án C — không đổi search, đổi kỳ vọng/UI

Giữ recursive local-only, nhưng nói rõ trong band kết quả: "chỉ tìm trong mục đã
đồng bộ; bật tìm toàn thư viện để tìm cả trên Drive". Rẻ nhất, nhưng không giải
quyết đúng điều user báo.

### Ghi chú triển khai nếu được duyệt

- Test-first: mở rộng `remoteScope.test.ts` (chain đi qua folder X → inScope;
  chain song song → outOfScope; chain không chứng minh được → unresolved) và
  `useDriveRemoteSearch.test.tsx` (recursive + folder → đúng 1 request; đổi
  folder → abort + request mới).
- Không đụng `db.files`/sync/metadata; không ghi hit Drive vào mirror (giữ quyết
  định 9 của plan).
- `hiddenCount` của recursive phải được UI hiển thị (band hiện có).

## 5. Rủi ro còn lại / giới hạn của lần kiểm chứng này

- Không chạy app thật với account thật (không có session Drive) → kết luận dựa
  trên code + unit test + plan, không có reproduction end-to-end.
- Chưa xác minh chi phí quota của `files.get` (chỉ chắc `files.list` = 100
  units theo comment trong code); phương án A nên đo lại trước khi chốt.
- Chưa kiểm tra hành vi khi `rootFolders` rỗng trên UI thật (code fail-closed,
  test H3 pin).
