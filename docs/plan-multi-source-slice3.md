# Multi-source library — Slice 3 (Telegram stream/download scheduler + unified library)

Trạng thái: approved (local commits, chưa push).

## Commits

| Commit | Nội dung |
|---|---|
| `e746ddb3` | Slice-1 residual: `X-Goog-Drive-Resource-Keys` cho shared download/stream (SW, mpv proxy, file_download, Track.resourceKey) + tests |
| `97d6672b` | Scheduler core Rust: budgets free/Premium, reservation, buffer freeze/release, seek preemption, flood/premium-wait, appConfig queue limits, AIMD, circuit breaker, plan 4KiB/1MiB + fake-client tests |
| `501bcc10` | Sparse cache 128KiB + bitmap bền, CDN AES-256-CTR + SHA-256 verify trước cache, file_ref single-flight refresh |
| `c5836415` | Grammers transport thật + transfer service/worker + download engine + Tauri commands + fake integration tests |
| `8db83183` | Stream proxy route `/stream/{capability}/tg/{peer_id}/{message_id}` HTTP Range streaming + test qua proxy thật |
| `30342ebf` | Frontend player/seek/prefetch/buffer Telegram + download flow luôn hỏi nơi lưu (folder picker) + i18n |
| `189b18d3` | Unified search (own Drive + shared + Telegram index), mixed playlists/history/queue identity, Telegram root bật play/download/playlist giữ ẩn write actions |
| `9d1a23c3` | QA fixes Rust: premium limit notice event, bulk 512KiB, pause/cancel hủy bulk chunks, media_only caps trung thực, migrate playback DC |
| `d12d2f5c` | QA fixes frontend: nghe `telegram_premium_limit_notice`, clear playback khi ended, thống nhất shared identity, playlist UI identity-aware |

## Quyết định / bẫy

- grammers 0.12 `SenderPool::update_config` lọc bỏ `media_only`/`tcpo_only`; scheduler vẫn parse/chọn media_only runtime từ `help.getConfig` của đúng account, nhưng transport thật báo `supports_media_only=false` → dùng regular caps thấp hơn (free 2 conn/1MiB, premium 4/8MiB). Không hardcode IP, không xoay account/api_id.
- `upload.getFile` plan: offset/limit chia hết 4KiB, limit chia hết 1MiB, không vắt qua mốc 1MiB; stream 128KiB; bulk gom 4 chunk 128KiB thành request 512KiB (partial group fallback 128KiB để không refetch chunk đã cache).
- Sparse cache canonical 128KiB chunk, bitmap lưu cạnh data; stream và download dùng chung cache; resume sau restart chỉ fetch chunk thiếu.
- CDN redirect: decrypt AES-256-CTR trước, SHA-256 plaintext so với `upload.getCdnFileHashes` (master DC) trước khi cache; `upload.getCdnFile` gửi CDN DC.
- Telegram track identity: `telegram:${peerId}:${messageId}`; Drive/shared dùng raw Drive file id. Queue/playlist/history/playlist UI đều dùng `trackIdentityKey`.
- Stream proxy Telegram: `GET /stream/{capability}/tg/{peerId}/{messageId}[?ext=]`, 200/206/416, far seek gọi `scheduler.far_seek`; Drive route + resourceKey giữ nguyên.
- Download Telegram luôn mở folder picker (`@tauri-apps/plugin-dialog` open directory), không fallback Downloads; pause/cancel hủy các bulk chunk thuộc download đó, không đụng stream/prefetch.
- Event `telegram_premium_limit_notice` payload `{ retryAfterSecs, periodSecs }`, backend coalesce theo `upload_premium_speedup_notify_period`, frontend toast một lần/chu kỳ bằng `showInfoToast`.
- Telegram root: `canDownload=true`, write caps false; bật play/single download/queue/playlist; ẩn upload/new folder/move/delete/rename/copy-link/locate; bulk selection Telegram chưa hỗ trợ (ẩn, hook lọc an toàn).
- Search: worker index thêm `telegramTracks` theo accountId + root scope; một spinner, một list, không source label; Telegram-only account không cần Google token.

## Chưa kiểm chứng / rủi ro còn lại

- Không có credentials owner → chưa test mạng Telegram thật (`upload.getFile`, CDN redirect, FLOOD_PREMIUM_WAIT, FILE_MIGRATE, help.getConfig/help.getAppConfig, `invoke_in_dc`); tất cả verify bằng fake/mock client tests + compile. Không bịa tốc độ.
- Media-only DC chưa route thật do grammers 0.12 (đã document, dùng regular caps thấp hơn).
- Playwright/Tauri UI thật chưa chạy; UI verify bằng jsdom/component tests.
- Chapters của link-shared Drive vẫn chưa gắn resourceKey (residual slice 1, ngoài acceptance download/stream).
- Sync giữ mixed-source tracks (Telegram cho phép `streamUrl` rỗng khi `source==="telegram"`).
