# Multi-source library — Slice 2 (Telegram channels: list, add root, scan/index, browse)

Trạng thái cập nhật sau mỗi vòng review.

## Quyết định đã chốt

- Chỉ kênh/nhóm đã join (dialogs); không nhập link công khai. Picker lọc peer là Channel/Chat, bỏ User/bot.
- `RootFolder` thêm `telegramPeerId?: string` (định danh peer backend trả về, dạng chuỗi để không mất độ chính xác số 64-bit). `name` của root = alias app-local; tên kênh gốc không đổi.
- Backend Rust thêm 2 command:
  - `telegram_list_joined_chats() -> TelegramChat[]`
  - `telegram_fetch_audio_page(peer_id, offset_id?, min_id?) -> TelegramAudioPage { tracks, nextOffsetId }`
  Mỗi trang dùng `messages.search` + `inputMessagesFilterMusic`, limit 100, phân trang `offset_id`; incremental dùng `min_id` = message id lớn nhất đã index. Metadata lấy từ document attributes (title, performer, duration, file name, size) — không tải file.
- Flood-wait: backend trả `flood_wait` + `retryAfterSecs`; frontend hiển thị đếm ngược, chờ đủ rồi retry đúng trang đó, không retry storm.
- Cache metadata cục bộ theo account: Dexie v17 thêm bảng track Telegram (khóa `[accountId+peerId+messageId]`) + bảng trạng thái scan (cursor `nextOffsetId`, `highestMessageId`, trạng thái). Track identity = (peerId, messageId).
- Scan do frontend điều phối từng trang: throttle giữa các trang, lưu cursor sau mỗi trang (resume sau gián đoạn), tạm dừng khi user đang browse/play nội dung Drive (player đang phát, playback intent, drive listing loading) rồi tiếp tục.
- Mở Telegram root: đọc danh sách track từ index cục bộ (không scan lại toàn bộ), tự động incremental rescan từ `highestMessageId`. UI có thanh trạng thái/progress scan.
- Telegram root read-only: ẩn toàn bộ hành động ghi (upload, new folder, move, delete, rename, pin/copy-link nếu chỉ có nghĩa Drive) và disable/ẩn play/download vì chưa có stream path (slice 3). Không fake playback.
- Thêm Telegram root dùng type card flow slice 1; card unavailable khi chưa đăng nhập Telegram.

## Task slices

| Task | Nội dung | Trạng thái |
|---|---|---|
| A | Rust backend: list joined channels/chats + fetch audio page (music filter, offset_id/min_id, metadata attributes, flood-wait) + fake client tests | approved — 43 telegram tests pass, tsc OK |
| B | Frontend data: service wrapper + Dexie v17 index/scan state + scanner (throttle/pause/resume/flood-wait/incremental) + RootFolder.telegramPeerId + telegram permissions read-only | approved — 109 scoped tests pass, tsc OK |
| C | UI add root: Telegram channel picker (alias) + RootFolderSetupFlow wiring + i18n en/vi + tests | approved — 66 scoped tests pass, tsc OK |
| D | UI browse: Telegram root lists local index, scan progress header, incremental on open, hide write actions, play disabled/absent + i18n + tests | approved — 397+118+234 scoped tests pass, tsc OK |
| E | Verify/review cuối (scoped tests + tsc + báo cáo) | approved — QA bắt 2 blocker (B1 gate Telegram-only, B2 isLoadingTracks kẹt khi token null), fix `add26fc`, QA re-verify APPROVE |

## Ghi chú triển khai / bẫy

- Chưa xác minh mạng Telegram thật (không có credentials owner): backend + frontend verify bằng fake/mock client tests.
- Stream/download Telegram thuộc slice 3; play trong Telegram root phải disabled/absent, không tạo streamUrl giả.
- Backend dùng `SenderPool::with_configuration` + `NoRetries` để flood-wait nổi lên ngay thay vì grammers tự ngủ/retry; áp dụng chung cho mọi command Telegram (login cũng nhận `flood_wait` ngay).
- `peerId` = `PeerId::bot_api_dialog_id()` dạng chuỗi thập phân; access hash channel được grammers cache vào `session.json` khi list dialogs; `fetch_audio_page` resolve lại từ session (peer chưa từng list/chưa cache → `server_error`). Archived dialogs (folder 1) chưa list.
- `RootFolder.id` của Telegram root = `telegram-<peerId>`; `telegramPeerId` là peer thô. Scanner dedupe theo `[accountId+peerId+messageId]`; incremental chỉ nâng `highestMessageId` sau khi xong pass để gián đoạn không bỏ sót tin mới.
- Telegram root read-only đi qua `resolveFolderPermissions` → `isTelegramContext` + caps false; `UploadDropZone` check thêm root đích; `MoreMenu` trả null cho item telegram; play bị chặn ở SongCard/VirtualizedSongList/MainContent; metadata Drive fetch tắt cho item telegram.
- B1 fix: `FolderSelectionGate` không còn ẩn theo `driveEnabled`; Telegram-only/active-Telegram mở được `RootFolderSetupFlow` (Google/Shared card chỉ enable khi `googleConnected && !isTelegramAccountId(activeAccountId) && token !== ""`); shell lock theo `!appRootFolder || showFolderSelection`.
- B2 fix: `useDriveOnDemandFetch` xử lý virtual-root/Telegram account/Telegram root **trước** guard `!token` để clear `isLoadingTracks=false` kể cả khi `token=null`.
- Tồn đọng nhỏ: startup fallback/resume trong `navigationHistory.ts` vẫn trả `MY_DRIVE_TAB` cho single-root khi không có nav snapshot hợp lệ → header single Telegram root có thể hiện "My Drive" sau reload cho tới khi mở lại/đổi tên; để follow-up/slice 3.
