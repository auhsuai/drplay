# Plan — Đăng nhập Telegram (MTProto, grammers) + hai nguồn nối thêm + root theo account

Cập nhật: 2026-12-20. Trạng thái từng slice cập nhật sau mỗi vòng review.

## Quyết định nền

- **Grammers**: pin `grammers-client = "=0.12.0"`, `grammers-session = { version = "=0.12.0", default-features = false, features = ["serde"] }`. Lý do: 0.12.0 là bản ổn định mới nhất (2026-11-08); 0.7 (2024) đã cũ và API khác. Luồng chuẩn MTProto dùng raw TL (`auth.sendCode`, `auth.resendCode`, `auth.signIn`, `account.getPassword`) qua `client.invoke` để lấy đủ `sentCode.type/length/timeout/next_type` và phân biệt `PHONE_CODE_INVALID` / `PHONE_CODE_EXPIRED`; SRP dùng `PasswordToken::new` + `client.check_password`; profile dùng `get_me`, avatar dùng `iter_profile_photos`/`iter_download`.
- **QR**: hoãn. Grammers 0.12 không có API QR ổn định; raw TL `exportLoginToken` cần xử lý update `updateLoginToken`, `importLoginToken` khi migrate DC, 2FA sau quét — ghi rõ trong report, không làm nửa vời.
- **Phiên MTProto**: file JSON atomic `<app_data_dir>/telegram/session.json` (tự implement `grammers_session::Session` + serialize `SessionData`), ACL owner-only best-effort trên Windows, không dùng sqlite/libsql. Profile cache `<app_data_dir>/telegram/profile.json` + avatar `<app_data_dir>/telegram/avatar.bin`. Không log phone/code/password/hash/session/api_hash.
- **Bí mật build**: `src-tauri/build.rs` đọc env `DRPLAY_TELEGRAM_API_ID`, `DRPLAY_TELEGRAM_API_HASH` hoặc file ngoài repo `src-tauri/telegram_credentials.json` (gitignored); sinh file trong `OUT_DIR` với hash XOR mask (không plaintext); thiếu config → `configured=false`, build OK, feature ẩn/vô hiệu hoá, command trả `not_configured`. Không dùng `include_str!` bắt buộc file tồn tại.
- **Account id**: Google = email Google (tương thích dữ liệu cũ); Telegram = `telegram:<userId>`. Phiên app giữ `primary` (tài khoản đăng nhập đầu tiên — tên/ảnh hiển thị) và `activeAccountId` (tài khoản thư viện/root đang dùng, mặc định primary, đổi được trong Cài đặt khi cả hai nguồn đã kết nối).
- **Root/dữ liệu thư viện theo account**: mọi khóa root/nav/sort/metadata/owner key của DB dùng hậu tố `::<accountId>` hoặc chính account id; Google giữ giá trị email nên dữ liệu cũ tương thích. Telegram-only có root slot riêng rỗng, không mở Drive picker.
- **Hai nguồn**: `isLoggedIn = googleConnected || telegramConnected`; ngắt từng nguồn chỉ xoá nguồn đó; Sidebar logout = đăng xuất tất cả; LoginGate chỉ hiện khi không còn nguồn nào.
- **Settings**: thêm group `account` đầu tiên (trên `library`), hiển thị trạng thái Google + Telegram, nút kết nối/ngắt từng nguồn, nút chọn thư viện active khi cả hai kết nối.

## Hợp đồng command Tauri

- `telegram_status() -> TelegramStatus { available, connected, profile }`
- `telegram_request_code(phone) -> TelegramCodeRequestResult { flowId, codeType, codeLength, timeoutSecs, nextCodeType, emailPattern }`
- `telegram_resend_code(flowId) -> TelegramCodeRequestResult`
- `telegram_sign_in(flowId, code) -> { status: "connected", profile } | { status: "password_required", hint }`
- `telegram_check_password(flowId, password) -> { status: "connected", profile }`
- `telegram_cancel_login(flowId) -> void`
- `telegram_refresh_profile() -> TelegramStatus`
- `telegram_logout() -> TelegramStatus` (auth.logOut server best-effort + xoá session/profile/avatar local)

Lỗi: `{ code, retryAfterSecs?, hint? }`; code ∈ `not_configured, invalid_phone, invalid_code, code_expired, password_invalid, flood_wait, network, sign_up_required, restart_required, server_error, io_error`. Không trả `phone_code_hash`/token/2FA token xuống frontend.

`TelegramProfile { id, firstName, lastName, fullName, username, avatarDataUrl }`.

## Slice

| Slice | Nội dung | Trạng thái |
|---|---|---|
| 1 | Rust backend Telegram + build config/obfuscation + session ACL + tests fake client | approved — `de7dc73` |
| 2 | Frontend service + TelegramLoginDialog (phone/code/2FA/resend/flood/errors) + link dưới nút Google + i18n + tests | approved — `02fd311` |
| 3A | Auth 2 nguồn (primary/active), profile/avatar cache + refresh, connect/disconnect/logout all, guards Telegram-only | approved — `34ccae7` |
| 3B | Settings Account section (mục đầu tiên), connect/disconnect/switch active, i18n + tests | approved — `eda1979` |
| 4A | Root/nav/sort keys theo account id + legacy migration + chuyển active account | approved — `95b4092` |
| 4B | Library data/owner (DB rows, metadata, upload, playlists, player, audio editor) theo activeAccountId + gate sync | approved — `d15dc51` |
| 5 | Verify ảnh login light/dark + đo màu hover, grep secret, báo cáo | approved — screenshots `docs/screenshot-login-telegram-{light,dark}.png` |

## Kết quả verify ảnh (Playwright + Chromium headless, stub Tauri status)

- Google button: 384×48, y=448; Telegram link: 14px, y=512 (dưới nút Google, không đổi layout khác).
- Chữ thường: `rgb(255, 255, 255)` + `text-decoration-line: underline`; thêm text-shadow tối giản để đọc được trên card sáng.
- Hover: `rgb(66, 133, 244)` = `#4285f4` = token `--color-brand-primary`.
- Ảnh: `docs/screenshot-login-telegram-light.png` (en) và `docs/screenshot-login-telegram-dark.png` (vi).

## Cấu trúc khóa theo account (tóm tắt)

- Account id: Google = email; Telegram = `telegram:<profile.id>`; sentinel `"default"` giữ key legacy bare.
- Root/nav/sort: `drplay_root_folder::<id>`, `drplay_root_folders::<id>`, `drplay_root_folders_updated_at::<id>`, `drplay_current_folder_id::<id>`, `drplay_current_folder_name::<id>`, `drplay_folder_history::<id>`, `drplay_sort_option::<id>`, Dexie `syncState` `drplay_nav_state::<id>`.
- Dữ liệu thư viện: owner cột `userEmail` = active account id (không đổi schema); metadata key `metadata_<accountId>_<fileId>`; player persistence `drplay_last_session|queue|playmode::<accountId>`; upload folder map owner = active account id; audio editor dashboard/workspace prefix theo account id.
- Legacy global keys chỉ migrate một lần cho Google email thật rồi xoá legacy; Telegram không đọc legacy Google.
- Sync Google/R2/pro: gate off khi active là Telegram (trừ profile sync Google); pro-sync owner vẫn là Google email.

## Behavior contract tổng

- Google flow hiện tại không đổi; nút Google to giữ nguyên; chỉ thêm dòng chữ nhỏ trắng gạch chân dưới nút Google (hover `brand-primary`), ẩn khi Telegram không khả dụng.
- Kênh nhận mã hiển thị đúng theo `sentCode.type`; resend chỉ bật theo `timeout` server / khi mã hết hạn; flood-wait hiện đếm ngược theo `retryAfterSecs`.
- 2FA: hiển thị `hint` nếu có; sai mật khẩu báo lỗi, cho nhập lại.
- Tên/ảnh theo primary; nguồn nối thêm không ghi đè; ảnh lỗi fallback chữ cái đầu; lỗi tải ảnh không chặn đăng nhập.
- Đổi active account → root/nav/library data đổi theo account id, không trộn.
- Không log/để lộ phone, code, password, phone_code_hash, api_hash, session bytes.
