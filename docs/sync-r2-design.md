# Thiết kế — Sync cài đặt + lịch sử qua R2 + Cloudflare Worker

> Feature: **Đồng bộ cài đặt, lịch sử nghe và bộ sưu tập giữa các thiết bị**, qua
> một Worker trung gian và một bucket R2 **private**.
>
> Tài liệu này mô tả **code đang có** (không mô tả kế hoạch). Mọi con số đều
> trích từ code hoặc từ phép đo ở `docs/sync-measurement.md`; chỗ nào tài liệu cũ
> lệch code thì tài liệu sửa theo code.
>
> Liên quan: `docs/sync-measurement.md` (slice 0 — đo payload, kiểm kê key),
> `docs/sync-worker-deploy.md` (các bước deploy của chủ app).

---

## 1. Mục tiêu & phạm vi

### 1.1 Cái gì được sync

Ba nhóm, mỗi nhóm là **một document riêng** trên R2:

| Nhóm | Nội dung | Document |
|---|---|---|
| Cài đặt | 14 key preference trong allowlist (`SYNCABLE_SETTING_KEYS`) | `settings-v1.json` |
| Lịch sử xem | `recentTracks` (vị trí phát lại), `playCounts` (số lượt nghe), `folderVisits` (lượt vào folder) | `history-watch-v1.json` |
| Bộ sưu tập | `favorites` (bài yêu thích), `playlists` (playlist + track bên trong) | `history-collections-v1.json` |

Mỗi nhóm có một công tắc riêng (`drplay_sync_category_settings` /
`drplay_sync_category_history` / `drplay_sync_category_collections`,
`src/utils/sync/syncSettings.ts:114-118`). Tắt một công tắc thì nhóm đó **không
được đọc, không được ghi** trong cycle đó (`engine.ts:722-742`; test
`engine.test.ts:501`).

### 1.2 Cái gì KHÔNG sync, và vì sao

| Thứ bị loại | Lý do |
|---|---|
| **Skip segments** (dữ liệu segment đã cắt) | Đã có đường sync riêng qua Drive `drplay_config.json` trong `appDataFolder` (`src/utils/skipSegments/sync.ts`). Thêm R2 = hai đường ghi cùng một khái niệm, hai writer đánh nhau. Chỉ **preference** `drplay_skip_actions_v1` đi qua R2 (`syncSettings.ts:387`), **dữ liệu segment thì không**. |
| **Chapters / kết quả scan chapter** | Là cache sinh lại được từ file media. Cache không phải preference: sync chỉ tốn byte và ghi đè cache của máy kia bằng dữ liệu của máy này (`drplay_chapter_scope_v1`, `drplay_chapters_scan_v1` ∈ `MACHINE_KEYS`). |
| **`uploadSessions.sessionUri`** | Là **URI upload resumable** = credential ghi Drive có chữ ký cho một file. Nằm trong `TOKEN_KEYS` (`syncSettings.ts:288-305`), không bao giờ rời máy. |
| **Mọi key MACHINE** | Trạng thái của **máy này**: đường dẫn tải xuống tuyệt đối, knob upload theo RAM, queue/session của player, con trỏ Drive Changes, layout sidebar… Sync chúng = hai máy ghi đè nhau (mục 8). |
| **Mọi key TOKEN** | 4 key token + `sessionUri`. Không log, không sync. |
| **`coverImage` của playlist** | Data URL ~40 KB/playlist; đã đo 614 985 B cho 15 ảnh (`sync-measurement.md` §5). Document **không có** field này (mục 9). |
| **`Track` nguyên object** | Chỉ 9 field được copy sang wire shape; các field queue/session (`queueItemId`, `restoreTime`, `restoreDuration`, `folderGroupId`, `folderGroupName`) bị bỏ vì chỉ có nghĩa trong phiên tạo ra chúng (`syncDocs.ts:10-19`, `toSyncedTrack` test `syncDocs.test.ts:536`). |

---

## 2. Kiến trúc

### 2.1 Đường đi

```
Tauri webview (app)
   │  fetch + Authorization: Bearer <Google access token>
   ▼
Cloudflare Worker  (sync-worker/src/index.ts)
   │  verify token → sub → SHA-256 → key
   │  bucket binding SYNC_BUCKET (quyền của Worker, app không giữ key R2)
   ▼
R2 bucket private
   users/<sha256hex(sub)>/settings-v1.json
   users/<sha256hex(sub)>/history-watch-v1.json
   users/<sha256hex(sub)>/history-collections-v1.json
```

App **không bao giờ** gửi key R2: nó chỉ chọn route, Worker tự dựng key từ danh
tính đã xác thực (`sync-worker/src/keys.ts:1-11`, `index.ts:9-10`). Vì vậy một
request chỉ có thể chạm đúng prefix `users/<hash>/` của chính người gọi.

### 2.2 Ba document, và vì sao tách watch / collections

| Document | Bảng | Ghi chú |
|---|---|---|
| `settings-v1.json` | 14 setting trong allowlist | nhỏ, ghi khi user đổi preference |
| `history-watch-v1.json` | `recentTracks`, `playCounts`, `folderVisits` | ghi theo **hành vi nghe** (tần suất cao) |
| `history-collections-v1.json` | `favorites`, `playlists` | ghi khi user **chủ động** sửa bộ sưu tập |

Lý do tách (số đo ở `docs/sync-measurement.md` §3):

- **Write amplification**: nếu gộp 1 document, mỗi lần nghe phải PUT lại toàn bộ
  **5.19 MB** (1 doc, có cover) dù 3.99 MB trong đó là playlist không đổi. Tách ra
  thì mỗi lần nghe chỉ ghi lại **1.08 MB** (doc watch).
- **Đơn vị xung đột khác nhau**: watch xung đột theo *từng row track*, collections
  theo *từng playlist/favorite*. Gộp 1 doc thì một merge lỗi ở playlist làm hỏng
  cả lịch sử nghe.
- **Payload nặng nằm một chỗ**: chỉ collections có `coverImage`.

Tách 2 doc là **cần nhưng chưa đủ**: doc watch đo được 1.08 MB, doc collections
3.52 MB (không cover) / 4.11 MB (có cover) — vẫn trên ngưỡng 1 MB mà slice 0 đề
xuất. Đây là **giới hạn đã biết** (mục 11), không phải điều đã giải quyết.

### 2.3 Route (chỉ 3 path — `/v1/settings`, `/v1/history`, `/v1/all`; path khác 404)

| Route | Method | Việc |
|---|---|---|
| `/v1/settings` | GET, PUT | document cài đặt |
| `/v1/history?part=watch` | GET, PUT | document lịch sử xem |
| `/v1/history?part=collections` | GET, PUT | document bộ sưu tập |
| `/v1/all` | DELETE | xóa cả 3 document của người gọi |

`part` thiếu hoặc rỗng ⇒ `watch` (tương thích client cũ); `part` lạ ⇒ 400
`bad-part` (`keys.ts:44-52`, `index.ts:357-361`). Method không được phép ⇒ 405 +
`Allow` (`index.ts:322-328`). Client map route ở `syncClient.ts:159-170`.

### 2.4 ETag, điều kiện và CAS

- Mỗi **200** (GET hoặc PUT) đều mang `ETag` dạng có quote (`quoteEtag` trong
  `sync-worker/src/http.ts:122-125`). Client bóc `W/` và quote rồi lưu bare value
  (`syncClient.ts:136-157`).
- **GET + `If-None-Match`**: khớp ⇒ **304**, body rỗng, vẫn kèm `ETag`
  (`index.ts:121-128`). Client hiểu 304 = "giữ bản local, không parse gì"
  (`syncClient.ts:343`); engine coi 304 là `unchanged` và bỏ qua merge
  (`engine.ts:437`, `engine.ts:561`).
- **PUT + `If-Match: "<etag>"`**: chỉ ghi nếu chưa ai ghi sau revision đó. PUT khi
  document chưa tồn tại dùng `If-None-Match: *` (`syncClient.ts:385-388`).
- **412 `precondition-failed`**: R2 trả `null` cho `put` có điều kiện sai
  (`index.ts:265-267`) ⇒ client trả `{ status: "conflict" }`.
- **CAS 3 lần** (`SYNC_CAS_MAX_ATTEMPTS = 3`, `syncClient.ts:91`): mỗi lần là
  GET → merge → PUT có điều kiện (`putDocWithCas`, `syncClient.ts:445-485`). Hết
  3 lần ⇒ `conflict` + một log `sync-put-cas-exhausted`, dirty flag **không** bị
  xoá.
- **413 `payload-too-large`**: Worker chặn theo `Content-Length` khai báo **và**
  theo số byte thực nhận, ngưỡng `SIZE_LIMIT_BYTES = 5_242_880` (5 MB,
  `http.ts:16`, `index.ts:215-234`).
- **404 `not-found`**: không phải lỗi — nghĩa là "tài khoản này chưa có document
  đó", lần đầu. Client trả `missing` (`syncClient.ts:344`), engine merge với
  `null` và PUT `If-None-Match: *`.
- **400 `bad-document`**: body PUT không phải JSON object có `v === 1`
  (`index.ts:156-177`, `236-238`). Worker chỉ kiểm **envelope**, không parse sâu.
- **Body được trả về nguyên byte đã lưu** (không parse, không re-serialize,
  `index.ts:144-153`) để ETag ổn định giữa các client.
- Mọi request có **timeout 15 s** (`SYNC_REQUEST_TIMEOUT_MS`, `syncClient.ts:88`);
  abort/timeout được phân loại là `network`, không phải lỗi vĩnh viễn.

### 2.5 Phân loại lỗi phía client

`SyncFailureReason` (`syncClient.ts:41-47`) → `SyncResultKind` (`syncState.ts:65-66`):

| HTTP / tình huống | reason | status UI |
|---|---|---|
| chưa điền `SYNC_WORKER_URL` | `not-configured` | `not-configured` (không request nào được gửi) |
| 401, 403 | `unauthorized` | `unauthorized` |
| fetch reject / timeout | `network` | `offline` |
| 413 | `too-large` | `error` (log level `error`) |
| 5xx | `server` | `error` |
| body không parse được / 200 thiếu ETag | `bad-response` | `error` (log level `error`) |

Một cycle gộp status của các part theo **mức độ nghiêm trọng**
`ok < conflict < error < offline < unauthorized < not-configured`
(`engine.ts:187-198`) để "hãy đăng nhập lại" không bị che bởi "một document trả
body lạ".

---

## 3. Bảo mật

### 3.1 Danh tính

1. App gửi `Authorization: Bearer <Google access token>` (không đặt token trong
   query string — token trong URL sẽ đi vào log/proxy).
2. Worker gọi `GET https://www.googleapis.com/oauth2/v3/userinfo` với **một**
   lần thử, timeout **5 s** (`auth.ts:23-26`).
3. `400/401/403` ⇒ `invalid` ⇒ **401** cho app. Network/timeout/5xx/body hỏng ⇒
   `unavailable` ⇒ **503 `verifier-unavailable`** (để client phân biệt "token
   hỏng" với "Google đang lỗi" và **không** xoá token của user).
4. Danh tính = `sub` (fallback `email` nếu thiếu `sub`), rồi **SHA-256 hex
   lowercase** → prefix `users/<hash>/` (`auth.ts:64-72`, `115`).

### 3.2 Bí mật

- Bucket **private**: không public access, không `r2.dev`, không presigned URL.
  App chỉ đi qua Worker.
- **App không giữ key R2** và không biết key của document: chỉ chọn route.
- Không có file `.env`, không `wrangler secret`, không API token trong repo.
- **Không log**: token, email, `sub`, hash, nội dung document, track/playlist
  title.
  - Worker: chỉ log `event` + route (`index.ts:68-71`).
  - Client: `sync-<op>-failed: kind=<kind> reason=<reason>`
    (`syncClient.ts:195-205`).
  - Engine: tên part + **tên** `Error` (message có thể chứa title/URL,
    `engine.ts:221-224`).
  - `syncRows`: nhãn + tên `Error` (`syncRows.ts:43-49`).

### 3.3 CORS

- Allowlist theo **origin chính xác**, không wildcard: mặc định 4 origin webview
  — `http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`,
  `http://localhost:1420` (`http.ts:22-27`). Biến `ALLOWED_ORIGINS` (phẩy phân
  tách) **thay** danh sách mặc định khi khác rỗng (`http.ts:63-73`).
- Preflight từ origin không nằm trong allowlist ⇒ **403**, không trả CORS header
  (`index.ts:82-87`).
- Response thật có `Access-Control-Allow-Origin: <origin>` + `Vary: Origin`
  (`http.ts:90-100`).
- **`Access-Control-Expose-Headers: ETag`** (`http.ts:34-46`): `ETag` **không**
  nằm trong danh sách response header được đọc mặc định (chỉ `Cache-Control`,
  `Content-Language`, `Content-Length`, `Content-Type`, `Expires`,
  `Last-Modified`, `Pragma`). Thiếu header expose này thì
  `response.headers.get("ETag")` trả `null` trong webview ⇒ mọi write có điều
  kiện âm thầm thành write đè vô điều kiện (mất CAS). Vì vậy header này được đặt
  trong `corsHeaders` để mọi nhánh (200, 304, lỗi JSON) đều có.
- Preflight khai báo: methods `GET,PUT,DELETE,OPTIONS`, headers
  `Authorization,Content-Type,If-Match,If-None-Match`, `Max-Age: 600`
  (`http.ts:29-32`).

### 3.4 Giới hạn bảo mật (chưa làm — biết trước)

- Worker **chưa** kiểm `aud` / `azp`: một access token hợp lệ của **app khác**
  cũng dùng được, miễn token còn hiệu lực.
- **Chưa rate-limit**: ai có token hợp lệ có thể gọi bao nhiêu lần tùy ý.
- **Chưa mã hóa đầu-cuối**: document lưu plaintext JSON trong R2, và Worker đọc
  được plaintext. Ai có quyền vào bucket/Worker (tức là chủ tài khoản Cloudflare)
  đọc được dữ liệu người dùng. Muốn chặt hơn phải mã hóa ở client trước khi PUT
  — chưa có trong slice này.
- `DELETE /v1/all` không có cờ xác nhận phía Worker: app hỏi user trước; ai có
  token hợp lệ vẫn xóa được dữ liệu của chính họ (đúng thiết kế).

---

## 4. Luật merge từng loại

Nguyên tắc chung: **pull trước, push sau**. Push một document không đọc là ghi đè
mù; nên đường push cũng đi qua `putDocWithCas` (GET → merge → PUT có điều kiện),
để write luôn merge với đúng revision mà nó sắp thay thế (`engine.ts:10-16`).

Hòa (bằng timestamp) **luôn** về **remote**, để hai máy đã hội tụ không đẩy qua
đẩy lại. Ghi local chỉ xảy ra khi row/giá trị thắng **thật sự khác** bản local
(`resolveRow`, `syncDocs.ts:624-642`).

| Loại | Khóa so sánh | Luật |
|---|---|---|
| Settings | `updatedAt` (ISO, **phải có zone**) của **từng key** | key nào mới hơn thắng; hòa ⇒ remote thắng **giá trị** (và vẫn apply local nếu giá trị khác); `updatedAt` không parse được / không có zone ⇒ `-Infinity` (thua mọi ISO hợp lệ); key chỉ remote có ⇒ nhận; key chỉ local có ⇒ giữ để push sau (`syncDocs.ts:767-829`). |
| `recentTracks` | `watchUpdatedAt`, fallback `createdAt` | lớn hơn thắng; hòa ⇒ remote; dòng chỉ remote có ⇒ nhận; `watchPosition`/`watchDuration` đi kèm row thắng (`syncDocs.ts:848-857`, `syncRows.ts:95-106`). |
| `playCounts` | `count` | **max** (fold đơn điệu qua các máy); remote lớn hơn ⇒ ghi remote (kèm track của nó) xuống local, bằng ⇒ doc lấy remote nhưng không ghi local, local lớn hơn ⇒ giữ local (`syncDocs.ts:864-883`). |
| `folderVisits` | `lastVisited` cho "lần cuối", `count` luôn **max** | `lastVisited` mới hơn quyết định row; `count` = `Math.max(local, remote)` trong **mọi** trường hợp; hòa ⇒ remote (`syncDocs.ts:890-913`). |
| `favorites` | `updatedAt` | như settings: mới hơn thắng, hòa ⇒ remote; `deleted: true` thắng row live cũ ⇒ xóa local, còn `deleted` đi lên document (`syncDocs.ts:946-961`). |
| `playlists` | `updatedAt` | như trên, áp cho cả `tracks`/`name`/`pinned`/`deleted` (`syncDocs.ts:963-978`). |

Chi tiết quan trọng:

- **`updatedAt` của settings phải có zone** (`Z` hoặc `±hh:mm`): dạng không
  offset bị `Date.parse` hiểu là giờ **local** ⇒ kết quả merge phụ thuộc timezone
  máy, tức là không deterministic (`ISO_WITH_ZONE`, `syncDocs.ts:580-597`).
- **Settings không có setter hook**: stamp của local được **suy ra** bằng so
  sánh giá trị hiện tại với `drplay_sync_settings_snapshot`; key không có stamp
  ⇒ `EPOCH_ISO` = "máy này chưa từng stamp" ⇒ **cloud thắng** (mục 11).
- **Không bao giờ merge với remote `null` nếu remote không đọc được**: GET lỗi,
  hoặc document `v` khác `1` ⇒ part dừng trước merge (`failed`), hai bên giữ
  nguyên. Merge với `null` sẽ biến "cloud có row" thành "cloud rỗng" — đó là
  cách một lần sync xóa dữ liệu (`engine.ts:24-30`, `engine.ts:433-452`,
  `engine.ts:556-575`; test: `engine.test.ts:477` cho settings,
  `engine.test.ts:705` cho collections).
- **Không write khi nội dung không đổi**: `sameDocContent` bỏ qua `updatedAt`
  envelope rồi so JSON đã canonicalize; nếu merged ≡ remote thì merge callback
  trả `null` ⇒ `putDocWithCas` trả `unchanged`, không PUT (`engine.ts:240-261`,
  `479-482`).

---

## 5. Chính sách tombstone

### 5.1 Tombstone được sinh khi nào

Chỉ khi **`drplay_sync_enabled === "true"`**:

- `removeFavorite` (`src/utils/favorites.ts:117-127`): sync bật ⇒ ghi
  `deleted: true` + `updatedAt: Date.now()`; sync tắt ⇒ **xóa row thật** như hành
  vi cũ.
- `deletePlaylist` (`src/utils/playlists.ts:136-143`): như trên, dùng
  `nextUpdatedAt` để stamp tăng nghiêm ngặt.

Vì sao gate theo công tắc:

1. Người **không** sync thì tombstone là rác thuần: bảng phình ra vĩnh viễn mà
   không ai đọc.
2. Giữ nguyên hành vi xóa cũ (xóa là xóa) cho mặc định — sync là opt-in, nên
   mặc định không được đổi ngữ nghĩa dữ liệu.
3. Hệ quả đã biết: **xóa trước khi bật sync sẽ không lan** sang máy khác (không
   có tombstone để đi).

### 5.2 Tombstone được prune khi nào

Có **hai** tầng, và chúng không thay thế nhau:

| Tầng | Ở đâu | Luật |
|---|---|---|
| Prune trong **document** | `pruneExpiredTombstones` (`syncDocs.ts:718-742`) | Chỉ xóa khỏi document khi: row là tombstone **và** remote **cũng** có tombstone cùng `id` (`deleted: true`) **và** `now - updatedAt > 30 ngày`. So khớp theo `id` + `deleted`, **không** theo `updatedAt` (bản remote có thể mang stamp khác). |
| Prune **local** | `pruneLocalTombstones` (`syncRows.ts:345-387`) | Chỉ xóa row tombstone trong IndexedDB khi tuổi `> TOMBSTONE_MAX_AGE_MS`, và **chỉ được gọi sau khi PUT đã được Worker chấp nhận** (`engine.ts:601-606`; `afterPush` chỉ có ở collections). |

- `TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000` (`syncDocs.ts:65`), cùng giá
  trị với `TOMBSTONE_MAX_AGE_MS` của skip-segments.
- **Tombstone tem trong tương lai không bao giờ bị prune**: `age < 0` ⇒ bỏ qua
  (`syncDocs.ts:737-739`, `syncRows.ts:349-354`). Clock skew âm không được đọc
  thành "đã cũ".
- So sánh là **strict** (`age > 30 ngày`): đúng 30 ngày thì sống
  (`syncRows.test.ts:441`).
- **Prune local chỉ sau push thành công**: nếu PUT fail (offline/5xx/413) thì
  tombstone vẫn nằm local, vì cloud chưa có bản xóa — prune lúc đó sẽ làm
  playlist sống lại ở lần push sau của máy kia (`engine.test.ts:635`). Ngược lại,
  khi PUT được chấp nhận thì tombstone quá 30 ngày bị xoá khỏi IndexedDB và biến
  khỏi document (`engine.test.ts:666`).
- Không giữ tombstone mãi: quá 30 ngày, một máy offline lâu sẽ đẩy row live của
  nó lên và last-write-wins sẽ thắng — đây là **giới hạn đã biết** của luật.

---

## 6. Nhịp & luồng

### 6.1 Bảng trigger

| Trigger | Hành vi | Hằng số / code |
|---|---|---|
| Mount, đổi token, bật công tắc, quay lại `auto` | **1 cycle `both`** ngay (pull trước, push sau) | `useAccountSync.ts:223-226` |
| Settings: poll | so `collectSyncableSettings()` với snapshot mỗi **2 000 ms** | `SYNC_SETTINGS_POLL_MS = 2_000` |
| Settings: push | debounce **2 000 ms** sau lần **đổi giá trị** cuối; burst ⇒ **1 cycle** | `SYNC_SETTINGS_PUSH_DEBOUNCE_MS = 2_000` |
| History: `recent-updated` | throttle **30 000 ms, trailing**; event trong cửa sổ ⇒ **một** push ở cuối cửa sổ (last play không bị mất) | `SYNC_HISTORY_PUSH_THROTTLE_MS = 30_000` |
| History: pause / đổi track | push **ngay**, chỉ khi `dirty.history` đang bật | `useAccountSync.ts:315-325` |
| `online` | chạy lại nếu cycle trước `offline` **hoặc** còn dirty | `useAccountSync.ts:337-350` |
| `pagehide` / `beforeunload` | **1 cycle `both` có `keepalive`** | `useAccountSync.ts:365-375` |

Ghi chú về settings poll/debounce: fingerprint của tập giá trị được dùng để
phân biệt "burst đang chờ" với "thay đổi mới". Nếu reset timer mỗi poll thì push
bị hoãn vĩnh viễn, vì snapshot chỉ đổi **sau khi engine chạy**
(`useAccountSync.ts:233-261`). `markDirty("settings")` được gọi ngay khi phát
hiện khác biệt, nên kể cả debounce không kịp chạy thì thay đổi vẫn được giữ cho
cycle sau.

Ghi chú về history throttle: `lastHistoryPushAt` khởi tạo bằng lúc mount (mount
cycle vừa upload đúng document đó), nên play đầu tiên của phiên được xếp vào cuối
cửa sổ chứ không push ngay (`useAccountSync.ts:275`). Elapsed được clamp về
`[0, 30 000]` vì `Date.now()` có thể chạy lùi.

### 6.2 Keepalive ≤ 60 000 chars

- `keepalive: true` bảo browser không hủy request khi trang unload — nhưng Fetch
  standard biến một keepalive request vượt **64 KiB** thành **network error**
  (fetch reject, byte không bao giờ rời máy).
- Vì vậy engine có gate `KEEPALIVE_MAX_BYTES = 60_000` (`engine.ts:133-150`):
  - đo bằng `JSON.stringify(doc).length` — đúng số byte sẽ gửi;
  - **lớn hơn** ⇒ **không PUT** (`putDocGated` trả `null` ⇒ `unchanged`), dirty
    flag **giữ nguyên**, log `keepalive-skip-large-doc: kind=… bytes=…`
    (`engine.ts:356-395`);
  - nhỏ hơn hoặc bằng ⇒ PUT bình thường với `keepalive: true`.
- Hệ quả: **doc lớn hơn 60 000 chars thì KHÔNG được đẩy lúc đóng app**. Nó vẫn
  dirty và sẽ được đẩy ở cycle bình thường lần mở sau. Keepalive là
  best-effort, không phải bảo đảm.
- 60 000 chừa biên dưới 65 536 cho URL + header + các keepalive request khác
  đang in-flight (phần này browser tính nội bộ).

### 6.3 Một scheduler duy nhất

- `useAccountSync(accessToken)` được gọi **đúng một lần**, ở `src/App.tsx:144`.
  Nó bind timer/listener; không trả state.
- UI (`SyncSection`) chỉ đọc qua `useAccountSyncState()` — hook này **không**
  bind `setInterval`, `setTimeout`, `recent-updated`, `pagehide` nào
  (`useAccountSyncState.ts:1-28`). Test: panel một mình ⇒ `getTimerCount()` không
  đổi, 0 cycle (`useAccountSyncState.test.ts:174`); shell + Settings cùng lúc ⇒
  **1** mount cycle và **1** `setInterval` (`useAccountSyncState.test.ts:142`).
- Mọi trigger đi qua **một** hàng đợi single-flight (`src/utils/sync/syncRunner.ts`):
  một cycle tại một thời điểm, request đến giữa cycle gộp thành **tối đa 1** lần
  chạy lại; `subscribeIsSyncing` cho N reader cùng thấy một cờ in-flight.
  Không có lock này thì 2 component = 2 lock ⇒ 2 cycle đọc/merge/ghi chồng nhau.
- Manual mode bind **không gì cả** (kể cả unload push): chỉ 3 nút
  (`useAccountSync.ts:188-190`).

### 6.4 Luồng một cycle (engine)

```
runSyncCycle({token, email, direction, categories, keepalive?})
  ├─ chưa cấu hình Worker → { status: "not-configured", parts: skipped×3 }  (0 request)
  ├─ nowMs = Date.now(); nowIso = ISO(nowMs)   ← MỘT mốc cho cả cycle
  ├─ settings   (nếu category bật)
  │    collect → stamp → build doc
  │    direction ≠ push: GET (If-None-Match = etag cache)
  │        failure → part failed, DỪNG part này
  │        304 → không parse
  │        404 → remote = null
  │        parse lỗi/`v` lạ → part failed, KHÔNG merge, KHÔNG ghi
  │        merge → applySyncedSettings → ghi snapshot + meta + etag
  │    cần push (direction ≠ pull && (dirty || localChanged)):
  │        putDocGated (CAS 3 lần; gate keepalive; null = không ghi)
  │        ok → ghi etag + snapshot + meta + clearDirty
  ├─ history    (collectWatchDoc → mergeWatch → applyWatchMerge → push)
  └─ collections(collectCollectionsDoc → mergeCollections → applyCollectionsMerge
                 → push → afterPush: pruneLocalTombstones)
  status = worst(status của các part đã chạy)
```

`pull` không bao giờ PUT; `push` không bao giờ apply giá trị remote xuống local
(nó vẫn merge để không xoá dữ liệu máy kia). `both` làm cả hai (`engine.ts:18-23`).

---

## 7. Tự động vs thủ công

| | **Tự động** (`drplay_sync_mode` = `auto`, mặc định) | **Thủ công** (`manual`) |
|---|---|---|
| Cycle khi mở app / đổi token / bật công tắc | có (1 cycle `both`) | **không** |
| Poll settings 2 s | có | **không** |
| Debounce push settings | có | **không** |
| Listener `recent-updated` + throttle 30 s | có | **không** |
| Flush khi pause/đổi bài | có | **không** |
| Listener `online` | có | **không** |
| Push lúc đóng app (`pagehide`/`beforeunload`, keepalive) | có | **không** |
| 3 nút "Đồng bộ ngay" / "Tải lên" / "Tải xuống" | có | có (đường duy nhất) |
| Xóa dữ liệu trên mây | có | có |

Copy trong Settings nói đúng điều này: auto = "Tự kéo về khi mở app và tự đẩy lên
sau mỗi thay đổi"; manual = "Không tự đẩy hay kéo gì cả; chỉ chạy khi bạn bấm
nút" (`src/locales/vi/translation.json`, `settings.sync_mode_*_note`).

Đổi mode giữa phiên có hiệu lực **ngay**: mode là React state có subscribe cả
event cùng-window (`SYNC_MODE_CHANGED_EVENT`) và `storage` event của cửa sổ khác
(`useAccountSync.ts:176-182`), nên teardown/rebuild schedule xảy ra ngay chứ
không đợi lần mở app sau.

Ba nút map sang engine như sau (`useAccountSyncState.ts:132-142`):

| Nút | `direction` | Nghĩa |
|---|---|---|
| Đồng bộ ngay | `both` | pull rồi push |
| Tải lên | `push` | đẩy sửa đổi của máy này, **không** để cloud viết lại local |
| Tải xuống | `pull` | kéo + merge, **không** publish gì |

---

## 8. Danh sách key

Nguồn: `syncSettings.ts` (allowlist + deny-list), `syncState.ts` (bookkeeping),
`docs/sync-measurement.md` §4 (kiểm kê gốc). Bốn nhóm tách biệt, tổng **59 tên**
(14 SYNCABLE + 5 TOKEN + 36 MACHINE + 4 SKIP); allowlist mới là **ranh giới bảo
mật** — key không nằm trong `SYNCABLE_SETTING_KEYS` thì không thể được collect
hay apply.

> Con số **47** ở `sync-measurement.md` §4 là kiểm kê **trước** khi feature này
> tồn tại (14 + 24 + 5 + 4). Nay 24 MACHINE đo được + **12 key của chính feature**
> (5 cấu hình + 7 bookkeeping) = 36 MACHINE, nên tổng thành 59. Không có key nào
> đổi nhóm: 14 SYNCABLE, 5 TOKEN, 4 SKIP vẫn y như bản đo.

### 8.1 SYNCABLE (14) — đi qua R2

| # | Key | Loại giá trị | Ghi chú |
|---|---|---|---|
| 1 | `drplay_theme` | `light` / `dark` / `system` | live (bắn `drplay-theme-changed`) |
| 2 | `drplay_language` | `en` / `vi` | live (`i18n.changeLanguage`) |
| 3 | `drplay_watch_bar_audio` | `true`/`false` | live |
| 4 | `drplay_watch_bar_video` | `true`/`false` | live |
| 5 | `drplay_watch_bar_recent_files` | `true`/`false` | live |
| 6 | `drplay_watch_bar_recently_added` | `true`/`false` | live |
| 7 | `drplay_watch_bar_my_drive` | `true`/`false` | live |
| 8 | `drplay_watch_bar_liked` | `true`/`false` | live |
| 9 | `drplay_resume_from_last_position` | `true`/`false` | live |
| 10 | `drplay_metadata_fetch_enabled` | `true`/`false` | live |
| 11 | `drplay_minimize_to_tray` | `true`/`false` | **deferred** (đọc lúc startup) |
| 12 | `drplay_sort_option` | chuỗi opaque | **deferred** |
| 13 | `drplay_skip_actions_v1` | JSON map `category → off/ask/auto` | **deferred** (chỉ preference; segment đi Drive) |
| 14 | `drplay_shortcut_overrides_v1` | JSON bảng phím | **deferred** |

- **deferred** = ghi vào storage, chỉ có hiệu lực ở lần mở app sau (owning module
  đọc một lần lúc startup). Ghi giữa phiên mà báo "đã áp dụng" sẽ là nói sai
  (`syncSettings.ts:408-424`, `541-595`).
- Giá trị được ghi/đọc **RAW** (không `JSON.parse` rồi serialize lại) để byte
  trên máy kia y hệt máy này (`syncSettings.ts:443-464`).
- **`drplay_shortcut_overrides_v1` là key account-scoped**: module phím tắt ghi
  `<base>::<email>` khi đã đăng nhập (`player/commands/shortcuts/storage.ts:63-67`).
  Cách xử lý trong sync:
  - **Tên key trong document** luôn là base `drplay_shortcut_overrides_v1` (không
    mang email — email là PII và key phải giống nhau trên mọi máy);
  - **đọc**: thử `<base>::<email hiện tại>` trước, fallback về base (slot legacy);
  - **ghi**: nếu có email thật (khác `DEFAULT_USER_EMAIL`) thì ghi vào
    `<base>::<email>`, ngược lại ghi base (`storageKeyFor`, `syncSettings.ts:436-441`);
  - đây là key **duy nhất** trong `ACCOUNT_SCOPED_KEYS` (`syncSettings.ts:404-406`),
    có test riêng (`syncSettings.test.ts:274`).

### 8.2 TOKEN (5) — không bao giờ rời máy

| Key | Vì sao |
|---|---|
| `drplay_access_token` | OAuth access token Google |
| `drplay_refresh_token` | refresh token (fallback localStorage khi keyring lỗi) |
| `drplay_token_time` | mốc cấp token — metadata credential, lộ mốc phiên |
| `drplay_refresh_token_newer` | marker "bản localStorage mới hơn keyring" — lộ trạng thái credential |
| `uploadSessions.sessionUri` | **không phải localStorage key** mà là cột IndexedDB `uploadSessions.sessionUri` = URI upload resumable có chữ ký (quyền ghi Drive cho 1 file). Được liệt kê cùng nhóm token để collector tương lai quét IndexedDB phải bỏ qua. |

Test: `buildSettingsDoc` không phát ra bất kỳ key nào trong 5 key trên, và
marker value của chúng không xuất hiện trong payload (`syncSettings.test.ts:293`).

### 8.3 MACHINE (36) — trạng thái của máy này

**(a) 24 key đo được** (`sync-measurement.md` §4.2):

`drplay_current_user_email`, `drplay_root_folder`, `drplay_root_folders`,
`drplay_root_folders_updated_at`, `drplay_current_folder_id`,
`drplay_current_folder_name`, `drplay_folder_history`, `drplay_nav_state`,
`drplay_sidebar_open`, `drplay_download_path`, `drplay_upload_streams`,
`drplay_upload_chunk_mib`, `drplay_last_session`, `drplay_queue`,
`drplay_playmode`, `drplay_home_visit`, `drplay.downloadFab.position`,
`drplay_chapter_scope_v1`, `__drplay_metadata_lru`, `drplay_chapters_scan_v1`,
`upload_folder_map`, `startPageToken`, `fullSyncCheckpoint`, `fullSyncChain`.

**(b) 5 key cấu hình của chính feature này**:
`drplay_sync_enabled`, `drplay_sync_mode`, `drplay_sync_category_settings`,
`drplay_sync_category_history`, `drplay_sync_category_collections`.

> Vì sao công tắc sync cũng là MACHINE: đồng bộ công tắc sang máy khác thì hai
> máy ghi đè công tắc của nhau ("laptop tắt sync" sẽ tắt cả desktop) và một máy
> đang tắt có thể tự bật lại từ cloud (`syncSettings.ts:74-80`).

**(c) 7 key bookkeeping** (`SYNC_STATE_KEYS`, `syncState.ts:108-114`):
`drplay_sync_settings_meta`, `drplay_sync_settings_snapshot`, `drplay_sync_dirty`,
`drplay_sync_status`, `drplay_sync_etag_settings`,
`drplay_sync_etag_history_watch`, `drplay_sync_etag_history_collections`.

> Vì sao bookkeeping là MACHINE: sync cờ "không có gì dirty" của máy này sang
> máy kia sẽ khiến máy kia **mất** thay đổi đang chờ của nó (`syncState.ts:6-16`).

Tổng: 24 + 5 + 7 = **36**, có test khẳng định đúng phép cộng này
(`syncSettings.test.ts:211-234`).

### 8.4 SKIP (4) — key chết/legacy

| Key | Vì sao không sync |
|---|---|
| `drplay_skip_mode_v1` | legacy, chỉ đọc 1 lần để migrate rồi không ghi lại |
| `drplay_skip_categories_v1` | cùng lý do |
| `drplay_show_date_recent_files` | không có production writer |
| `drplay_buffer_seconds` | chỉ còn là mẫu trong test migration DB |

Sync key chết = mang rác sang máy sạch.

---

## 9. Kích thước payload

Số đo đầy đủ + cách đo: **`docs/sync-measurement.md`** (deterministic, script
`scripts/measure-sync.mjs`, seed cố định).

| Thành phần | Số đo | Nguồn |
|---|---:|---|
| `settings-v1.json` | **1 682 B ≈ 1.6 KB** | §2/§3 (`settings-v1.json`, 25 setting giả định) |
| doc watch (`recentTracks` + `playCounts` + `folderVisits`) | **1 134 440 B ≈ 1.08 MB** | §3 |
| doc collections **không cover** | **3 689 932 B ≈ 3.52 MB** | §3 |
| doc collections **có cover** | **4 304 917 B ≈ 4.11 MB** | §3 |
| `coverImage` (delta) | **614 985 B ≈ 600.6 KB** cho 15/50 playlist ⇒ **≈ 40 KB/playlist** | §2/§5 |

Đây là **upper bound**: dữ liệu sinh đúng bằng cap (1000 recent / 1000 playCounts
/ 1000 folderVisits / 300 favorites / 50×200 track playlist) và
`recentTracks`/`playCounts` sinh id khác nhau, trong khi thực tế hai bảng phần
lớn trùng track.

### 9.1 Quyết định: bỏ `coverImage` khỏi payload

- `PlaylistDocRow` **không có** field `coverImage` (`syncDocs.ts:204-213`), và
  `parseCollectionsDoc` **bỏ** key này nếu document remote có
  (`syncDocs.ts:541-551`; test `syncDocs.test.ts:433`).
- `collectCollectionsDoc` không đưa cover vào document (`syncRows.ts:212-259`;
  test `syncRows.test.ts:60`).
- `applyCollectionsMerge` là read-modify-write: khi ghi đè playlist bằng bản
  remote, nó **giữ** `coverImage` đang có trên máy này — nếu `put(remoteRow)` mù
  thì ảnh bìa của máy này bị xoá, mất dữ liệu người dùng đã chọn
  (`syncRows.ts:264-276`, `311-315`; test `syncRows.test.ts:118`,
  `engine.test.ts:733`).

**Hệ quả**: ảnh bìa **không** đi qua thiết bị khác. Máy mới sẽ có playlist đúng
tên/track/pinned nhưng không có ảnh bìa. Muốn sync ảnh phải có object R2 riêng
(`covers/<sha256>.jpg`) — chưa làm.

### 9.2 Lệch giữa tài liệu đo và code (đã kiểm)

- Phép đo giả định **25 setting**, nhưng allowlist thật chỉ có **14**
  (`SYNCABLE_SETTING_KEYS`). Vì vậy `settings-v1.json` thật sẽ **nhỏ hơn** 1 682 B;
  con số 1.6 KB là upper bound theo giả định của slice 0, không phải số thật.
- `favorites`/`playlists` **không có cap** trong code (đã kiểm ở slice 0). 300/50
  là giả định của phép đo. Vì vậy doc collections **có thể vượt 5 MB** ⇒ Worker
  trả **413** và part đó fail mãi cho tới khi người dùng bớt dữ liệu (mục 11).

---

## 10. Việc Aholler phải tự làm (deploy)

Checklist, làm đúng thứ tự:

1. **Tạo bucket R2 private** (Cloudflare Dashboard → R2 → Create bucket). Giữ
   private: **không** bật public access, **không** bật `r2.dev`, **không** tạo
   presigned URL.
2. **Sửa `sync-worker/wrangler.toml`**: `bucket_name` = tên bucket thật; điền
   `ALLOWED_ORIGINS` nếu app chạy ở origin khác 4 origin webview mặc định (phẩy
   phân tách). Giữ nguyên `binding = "SYNC_BUCKET"` (code Worker đọc
   `env.SYNC_BUCKET`).
3. **Deploy**: `npx.cmd wrangler@4 login` rồi `npx.cmd wrangler@4 deploy` (chạy
   trong `sync-worker/`). Ghi lại URL in ra.
4. **Điền URL vào app**: thay hằng rỗng trong `src/utils/sync/syncClient.ts`
   (`export const SYNC_WORKER_URL = "";`) bằng URL vừa deploy. Chưa điền thì mọi
   call trả `not-configured` và **không request nào được gửi**.
5. **Thay origin placeholder trong CSP**: `src-tauri/tauri.conf.json` đang chứa
   `https://sync-worker-placeholder.workers.dev` trong `connect-src` của **cả**
   `csp` và `devCsp`. Thay **placeholder đó** bằng origin Worker thật; **không**
   thêm origin lạ nào khác vào CSP.
6. **Rebuild** app (`npm.cmd run tauri build`, hoặc `npm run tauri dev` khi thử).
7. **Bật công tắc** "Đồng bộ cài đặt và lịch sử" trong Settings (đăng nhập Google
   trước).
8. **Kiểm tra R2**: phải có đúng **3 object** dưới `users/<hash>/`:
   `settings-v1.json`, `history-watch-v1.json`, `history-collections-v1.json`.
9. **Kiểm tra header CORS**: response của `GET /v1/settings` phải có
   `access-control-expose-headers: ETag` (và `access-control-allow-origin`). Thiếu
   ⇒ app không đọc được `ETag` ⇒ CAS vô hiệu (ghi đè mù).
10. **Kiểm tra preflight** trước khi tin là đã xong: request thật của app có gửi
    kèm header `Cache-Control: no-cache`, mà `Access-Control-Allow-Headers` hiện
    chỉ khai báo `Authorization,Content-Type,If-Match,If-None-Match`
    (`sync-worker/src/http.ts:30-31`). Nếu webview chặn vì header này, phải thêm
    `Cache-Control` vào danh sách allow-header của Worker (hoặc bỏ header đó khỏi
    client) rồi deploy lại. Xem mục 11.

---

## 11. Giới hạn đã biết

1. **`playCounts` lấy max**: hai máy cùng nghe 1 track (mỗi máy +1) có thể hội tụ
   về max chứ không phải tổng ⇒ **mất lượt đếm lẻ**. Đây là chủ ý: fold đơn điệu
   thì hội tụ được, cộng dồn thì không (không có CRDT counter).
2. **PUT nguyên document, không patch từng field**: mọi thay đổi là một lần ghi
   cả document. Vì vậy mỗi lần nghe phải ghi lại 1.08 MB (doc watch) và một lần
   sửa playlist ghi lại tới 3.52 MB.
3. **Chưa mã hóa đầu-cuối**: R2 giữ plaintext JSON, Worker đọc được plaintext.
4. **Chưa đếm theo từng máy**: không có "máy A nghe 3, máy B nghe 5" — chỉ có một
   con số max.
5. **Lần sync đầu: cloud thắng** với key đã có trên cloud. Máy mới không có stamp
   nào ⇒ local stamp = `EPOCH_ISO` = `1970-01-01T00:00:00.000Z` ⇒ mọi stamp thật
   trên cloud đều mới hơn. Đây là chủ ý: cài lại app không được ghi đè preference
   thật của tài khoản bằng default.
6. **`coverImage` không sync** (mục 9.1): ảnh bìa playlist không sang máy khác.
7. **Tombstone chỉ sinh khi sync bật**: xóa trước khi bật sync không lan sang máy
   khác (mục 5.1).
8. **Keepalive là best-effort**: doc > 60 000 chars không được đẩy lúc đóng app
   (giữ dirty cho lần sau); `pagehide`/`beforeunload` cũng không được browser bảo
   đảm (desktop WebView2 có thể báo một trong hai, hoặc không báo).
9. **Doc > 5 MB ⇒ 413**: `playlists` hiện **không có cap**; một tài khoản nhiều
   playlist lớn sẽ fail mãi ở part collections cho tới khi bớt dữ liệu.
10. **Chưa rate-limit** ở Worker; **chưa kiểm `aud`/`azp`** của token.
11. **"Xóa dữ liệu trên mây" tắt công tắc sau khi xóa**: nếu để công tắc bật, cycle
    kế tiếp sẽ upload lại toàn bộ và biến thao tác xóa thành no-op. Đây là cùng
    ngữ nghĩa với "Reset sync" của Chrome. Local data **không** bị đụng.
12. **Preflight khác biệt giữa client và Worker (cần xác nhận khi deploy)**: app
    gửi header `Cache-Control: no-cache` (để không đọc cache cũ che mất bản ghi
    của máy kia — `syncClient.ts:311`, `384`, `516`), nhưng
    `PREFLIGHT_ALLOW_HEADERS` của Worker chưa khai báo `Cache-Control`
    (`sync-worker/src/http.ts:30-31`). `Cache-Control` **không** phải
    CORS-safelisted request header, nên preflight có thể bị từ chối. Chưa quan sát
    được trên môi trường thật (URL hiện vẫn rỗng), nên đây là **việc phải kiểm
    ngay khi deploy** — không phải điều đã được chứng minh là chạy tốt.

---

## 12. Lệnh chạy test của feature

```powershell
# App: toàn bộ test của feature (sync utils, 2 hook, Settings UI, các module
# sở hữu dữ liệu được sync, và App shell)
npx.cmd vitest run src/utils/sync src/hooks/useAccountSync.test.ts src/hooks/useAccountSyncState.test.ts src/ui/Settings src/utils/favorites.test.ts src/utils/playlists.test.ts src/utils/history.test.ts src/hooks/useTheme.test.ts src/db/db.test.ts src/App.test.tsx

# Worker: test/typecheck chạy offline, không cần Cloudflare account
npx.cmd vitest run --config sync-worker/vitest.config.ts

# Kiểu + lint của phần đụng tới
npx.cmd tsc --noEmit
npx.cmd eslint src/utils/sync src/hooks src/ui/Settings src/utils/favorites.ts src/utils/playlists.ts src/utils/history.ts
```

Kết quả lần chạy gần nhất: xem §12.1.

### 12.1 Kết quả (dán từ log)

```
npx.cmd vitest run src/utils/sync src/hooks/useAccountSync.test.ts \
  src/hooks/useAccountSyncState.test.ts src/ui/Settings \
  src/utils/favorites.test.ts src/utils/playlists.test.ts src/utils/history.test.ts \
  src/hooks/useTheme.test.ts src/db/db.test.ts src/App.test.tsx
  → Test Files  33 passed (33)
  → Tests       698 passed (698)

npx.cmd vitest run --config sync-worker/vitest.config.ts
  → Test Files  4 passed (4)
  → Tests       89 passed (89)

npx.cmd tsc --noEmit
  → không output, exit 0

npx.cmd eslint src/utils/sync src/hooks src/ui/Settings \
  src/utils/favorites.ts src/utils/playlists.ts src/utils/history.ts
  → không output, exit 0
```

