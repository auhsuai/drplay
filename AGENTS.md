# AGENTS.md — Luật thường trực cho agent trong repo drplay

File này là luật bắt buộc cho mọi agent thực thi code trong repo này.
Đọc trước khi làm bất cứ thay đổi nào.

## 1. Dự án

DrPlay là app Windows viết bằng Tauri 2 + React 19 + TypeScript + Rust,
chạy trên WebView2 và phát video bằng mpv. App resolve URL HTTPS từ Google
Drive, Telegram và các web link khác để phát trực tiếp. App không kiểm soát
source video, encoding hay CDN của upstream — đừng cố "sửa" phía upstream,
chỉ xử lý những gì app nhận được.

## 2. Lệnh kiểm chứng

- Toàn bộ test: `npm test`
- Lint: `npm run lint`
- Build (tsc + vite): `npm run build`
- Một file test đơn lẻ: `npx vitest run <đường-dẫn-file.test.ts>` (VD:
  `npx vitest run src/workers/workerError.test.ts`)

Trước mỗi commit: chạy test liên quan tới slice và `npm run lint`.
Báo cáo phải ghi rõ đã chạy lệnh nào và kết quả ra sao — không được nói
"đã test" chung chung.

## 3. Branch và CI

- KHÔNG commit thẳng lên `main`: mỗi lần push `main` CI sẽ build MSI.
- Luôn làm trên branch riêng theo scope (VD `feat/...`, `fix/...`,
  `chore/...`), push từng slice lên branch đó.
- Chỉ khi xong scope và người dùng đã duyệt mới hợp vào `main`.

## 4. Vai trò

Agent là người thực thi theo file kế hoạch scope/slice đã chốt.
Không tự thiết kế lại, không đổi các quyết định đã chốt.
Nếu kế hoạch sai, thiếu thông tin, hoặc mâu thuẫn với code thật:
DỪNG LẠI và báo cho người dùng, không tự đoán rồi làm tiếp.

## 5. UI/UX

Ưu tiên thiết kế, component và pattern đã có trong repo; không tự chế thêm
component/style mới nếu đã có thứ tương đương. Nếu thiết kế cần dùng chưa
có trong repo → hỏi người dùng và chờ duyệt trước khi làm.

## 6. Phạm vi sửa

Chỉ sửa đúng khu vực slice được giao. Thấy chỗ khác chưa đẹp, chưa tối ưu
hay có bug lạ cũng không tự sửa kèm — ghi lại và báo người dùng.

## 7. Báo cáo bắt buộc sau mỗi slice

Mỗi slice hoàn thành phải báo cáo đủ các mục sau:

- Commit hash
- Branch đang làm
- Test đã chạy và kết quả (lệnh cụ thể + pass/fail)
- Danh sách file đã đổi
- Điểm kế hoạch sai, thiếu hoặc chưa chắc (nếu có)

Thiếu commit hash coi như slice chưa xong.

## 8. Bảo mật

Không ghi secret, token, mật khẩu, API key hay thông tin đăng nhập vào
code, commit, file cấu hình hay báo cáo — dù là giá trị thật hay ví dụ.
