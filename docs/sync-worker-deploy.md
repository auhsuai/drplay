# Deploy sync Worker (R2 + Cloudflare Worker) — việc của chủ app

> Feature: **Sync cài đặt + lịch sử qua R2 + Worker**.
> Tài liệu này chỉ hướng dẫn deploy. **Không bước nào yêu cầu ghi secret/token
> vào repo.** Worker dùng R2 binding — không cần API token, không cần access
> key, không cần `r2.dev`.
>
> Code Worker: `sync-worker/` (test + typecheck chạy được offline).

Kiến trúc: `App → Worker → R2`. Bucket **private**, app **không bao giờ** cầm
key R2. Worker xác thực Google access token, tự dựng key
`users/<sha256(sub)>/…`, nên mỗi user chỉ chạm đúng prefix của mình.

---

## 1. Tạo bucket R2 (private)

1. Vào Cloudflare Dashboard → **R2** → **Create bucket**.
2. Tên gợi ý: `drplay-sync` (dùng tên khác cũng được — sửa lại ở bước 2).
3. **Giữ private**: KHÔNG bật public access, KHÔNG bật `r2.dev` subdomain,
   KHÔNG tạo presigned URL. App chỉ đi qua Worker.

Kiểm tra: bucket settings phải KHÔNG có mục public URL nào đang bật.

---

## 2. Sửa `sync-worker/wrangler.toml`

Mở `sync-worker/wrangler.toml`:

```toml
[[r2_buckets]]
binding = "SYNC_BUCKET"
bucket_name = "drplay-sync"   # ← đổi thành tên bucket thật của bạn

[vars]
ALLOWED_ORIGINS = ""          # ← tuỳ chọn, xem bước 5
```

- `binding` phải giữ đúng `SYNC_BUCKET` (code Worker đọc `env.SYNC_BUCKET`).
- `compatibility_date` đang là `2026-12-13`; đã kiểm chứng bằng
  `wrangler deploy --dry-run` với wrangler 4.173.1. Chỉ tăng ngày này khi bạn
  thật sự muốn đổi runtime behavior.
- **Không thêm** token/secret/API key vào file này.

---

## 3. Deploy Worker

Chạy trên máy bạn (PowerShell, trong thư mục `sync-worker/`):

```powershell
npx.cmd wrangler@4 login
npx.cmd wrangler@4 deploy
```

- `login` mở browser để bạn đăng nhập Cloudflare (một lần).
- `deploy` in ra URL dạng `https://drplay-sync.<subdomain>.workers.dev`.
  **Ghi lại URL này** — bước sau cần.
- Không cần tạo API token. Quyền ghi R2 là của Worker thông qua binding.

Nếu muốn thử trước khi deploy thật:

```powershell
npx.cmd wrangler@4 deploy --dry-run --outdir .wrangler-dry-run
```

(dry-run không upload gì; xoá `.wrangler-dry-run` sau khi xem.)

---

## 4. Điền URL vào app

Hằng số nằm trong `src/utils/sync/syncClient.ts`:

```ts
export const SYNC_WORKER_URL = "";
```

Hiện nó là **chuỗi rỗng** (chưa deploy). Điền URL ở bước 3 vào đó:

```ts
const SYNC_WORKER_URL = "https://drplay-sync.<subdomain>.workers.dev";
```

Chừng nào còn rỗng thì mọi call trả `not-configured` và **không request nào được
gửi** (Settings sẽ hiện "Chưa cấu hình máy chủ đồng bộ").

Không commit token/secret gì thêm — chỉ URL công khai này.

---

## 5. CSP của app + allowlist CORS của Worker

Worker chỉ chấp nhận các `Origin` nằm trong `ALLOWED_ORIGINS`. Mặc định khi
biến rỗng là 4 origin webview:

```
http://tauri.localhost, https://tauri.localhost, tauri://localhost, http://localhost:1420
```

- Nếu app của bạn chạy ở origin khác (đổi `devUrl`/`frontendDist`, custom
  scheme…), thêm origin đó vào `ALLOWED_ORIGINS` trong `wrangler.toml`
  (phân tách bằng dấu phẩy) rồi `deploy` lại.
- **CSP**: `src-tauri/tauri.conf.json` **đang** chứa một origin Worker
  placeholder — `https://sync-worker-placeholder.workers.dev` — trong
  `connect-src` của **cả** `csp` (production) và `devCsp` (dev). Việc bạn phải
  làm là **THAY** placeholder đó bằng origin Worker thật vừa deploy (bước 3), ở
  **cả hai** chỗ:

  ```jsonc
  // "csp" và "devCsp", trong connect-src:
  //   trước: ... https://sync-worker-placeholder.workers.dev ...
  //   sau:   ... https://drplay-sync.<subdomain>.workers.dev ...
  ```

  Không thêm origin lạ nào khác vào CSP. Nếu quên bước này, app sẽ chặn request
  ngay ở tầng CSP (DevTools báo lỗi `Refused to connect`), dù URL trong code đã
  đúng.

Lưu ý: KHÔNG dùng `*` cho `Access-Control-Allow-Origin` (Worker cố tình không
hỗ trợ wildcard vì response chứa dữ liệu riêng của từng user).

---

## 6. Rebuild app và test tay

```powershell
npm.cmd run tauri build
```

Test tay:

1. Đăng nhập Google trong app.
2. Bật công tắc **"Đồng bộ cài đặt và lịch sử"** trong Settings (nhóm Đồng bộ).
3. Bấm nút **"Đồng bộ ngay"** (nếu đang ở chế độ Thủ công thì đây là đường duy
   nhất; ở chế độ Tự động app cũng vừa chạy một cycle lúc bật công tắc).
4. Kiểm tra bucket R2: phải thấy **3 object** dưới `users/<hash>/`:
   - `settings-v1.json`
   - `history-watch-v1.json`
   - `history-collections-v1.json`
5. Sửa một setting → đợi sync → tải lại object trên R2, thấy nội dung mới.
6. Tắt app, mở lại (hoặc máy khác) → dữ liệu được kéo về đúng.
7. Thử "xoá dữ liệu đồng bộ" (gọi `DELETE /v1/all`) → cả 3 object biến mất,
   object của user khác (nếu có) còn nguyên. Công tắc Đồng bộ **tự tắt** sau khi
   xoá thành công (cố ý: nếu để bật, cycle sau sẽ upload lại).
8. Kiểm tra CORS/ETag trong DevTools → Network: mở request `GET /v1/settings`,
   response **phải** có header `access-control-expose-headers: ETag` (cùng với
   `access-control-allow-origin`). Thiếu header này thì app Tauri không đọc
   được `ETag` → cơ chế chống ghi đè (`If-Match`/`If-None-Match`) vô hiệu. Có
   thể kiểm trực tiếp bằng response của request thật trong tab Network (mục
   "Response Headers"), không cần tự gọi `fetch` (tự gọi phải tự gắn
   `Authorization`, tức là phải có token trong console — không nên làm).
9. Kiểm tra preflight: request thật của app gửi kèm `Cache-Control: no-cache`
   (và `Authorization`, `If-Match`/`If-None-Match`) — **không** header nào
   trong số đó là CORS-safelisted. Nếu DevTools báo lỗi CORS/preflight, mở
   response của request `OPTIONS` và kiểm `access-control-allow-headers` **phải
   có đủ 5 header**: `Authorization`, `Content-Type`, `If-Match`,
   `If-None-Match`, `Cache-Control` (`sync-worker/src/http.ts`,
   `PREFLIGHT_ALLOW_HEADERS`). Thiếu một header = browser chặn request =
   toàn bộ sync chết; sửa Worker rồi `deploy` lại.

Nếu bước 4 không thấy object: xem log Worker (`npx.cmd wrangler@4 tail`) —
Worker chỉ log mã lỗi + route, không log token/email/hash.

---

## 7. Không cần secret nào trong repo

- Worker → R2: qua binding `SYNC_BUCKET` (quyền của Worker, không phải của app).
- App → Worker: chỉ gửi Google access token của user trong header
  `Authorization: Bearer …`.
- Vì vậy: **không** có file `.env`, **không** có `wrangler secret`, **không**
  có API token/access key trong repo, trong `wrangler.toml`, trong log hay
  trong tài liệu này.

---

## 8. Cảnh báo bảo mật (việc tương lai, KHÔNG làm ở slice này)

Hiện Google access token của user là thứ **duy nhất** bảo vệ dữ liệu: ai có
token hợp lệ của user đó thì đọc/ghi được đúng prefix của user đó.

Nếu sau này muốn chặt hơn, có thể kiểm tra thêm `aud`/`azp` theo client id
của app (chỉ chấp nhận token do chính app của bạn phát hành). Đây là việc
tương lai — **không** triển khai ở slice 1, và cần biết client id trước.

Rủi ro đã biết khác:

- Token hết hạn → Worker trả `401`; verifier Google lỗi/timeout → `503`
  (client phải phân biệt hai ca này để không xoá token của user).
- `DELETE /v1/all` không có cờ xác nhận phía Worker: app đã hỏi user trước khi
  gọi. Ai có token hợp lệ vẫn xoá được dữ liệu của chính họ (đúng thiết kế).
- Worker chưa giới hạn tần suất (rate limit) — chấp nhận được ở quy mô cá nhân.
- Response CORS chỉ expose `ETag` (`Access-Control-Expose-Headers: ETag`). Nếu
  sau này client cần đọc thêm header response nào khác, phải thêm tên header
  đó vào `EXPOSED_RESPONSE_HEADERS` trong `sync-worker/src/http.ts` — không
  expose thì JS trong webview đọc được `null` dù header có trên dây.
