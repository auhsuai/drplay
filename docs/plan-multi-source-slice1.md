# Multi-source library — Slice 1 (source model + root folder UI + shared Drive add)

Trạng thái cập nhật sau mỗi vòng review.

## Quyết định đã chốt

- `RootFolder` thêm `source: "google" | "telegram" | "shared"` (thiếu ⇒ `google` để tương thích dữ liệu cũ) và `resourceKey?` (chỉ lưu khi Drive trả về; giữ cùng nguồn). Giữ nguyên account-scoped keys hiện có (`drplay_root_folders::<accountId>`...).
- `capabilities` lấy từ Drive (`files.get`/`files.list` fields `capabilities(canDownload,canEdit,canAddChildren,canDelete)`), không đoán. Shared root mặc định read-only: cờ ghi chỉ bật khi capability === true.
- Root list giữ nguyên cơ chế hiện tại; chỉ thêm type picker 3 card (Google / Telegram / Shared with me) kiểu song card, card unavailable khi chưa đăng nhập dịch vụ.
- Shared add: link field validate bằng mechanism của audio-editor (`folderInput`/`folderResolver`: parse id, files.get, folder/not trashed, resolved name, debounce 500ms, phân biệt network/permission với not-exist, lưu resourceKey); path mode dùng shared-with-me list `files.list q=sharedWithMe=true and mimeType='application/vnd.google-apps.folder' and trashed=false`, phân trang đủ `nextPageToken`.
- Root folder view: 3 icon lọc ở đáy (Google / Telegram / Shared with me), luôn hiện, chỉ lọc hiển thị (mặc định tất cả; bấm icon lọc theo nguồn, bấm lại bỏ lọc).
- Capability gating chỉ áp cho shared root: ẩn nút ghi khi thiếu quyền (không disable kèm lỗi); `canDownload` quyết định play/download.
- Login screen không có bất kỳ UI shared nào.
- Telegram browsing/streaming: ngoài phạm vi; chỉ trạng thái type card.

## Task slic es

| Task | Nội dung | Trạng thái |
|---|---|---|
| 1 | Source model + persistence + shared Drive service/capabilities layer | approved — `1cb2400` |
| 2 | Root folder view: bottom filter bar, source-aware root rows, capability gating | approved — `9c92f75` |
| 3 | Root setup UI: type cards + shared add dialog (link + path) + i18n | approved — `8f63234` |
| 4 | Verify/review cuối (scoped tests + tsc) | approved — 21 files / 557 tests pass, tsc OK |

## Ghi chú triển khai / bẫy

- `resourceKey` gửi bằng header `X-Goog-Drive-Resource-Keys` (`fileId/resourceKey`), không phải query param; link Drive có `?resourcekey=` được `parseFolderInput` bóc sẵn. Các helper download/stream cho item shared link-shared chưa gắn header này (follow-up nếu gặp 403 khi phát/tải).
- Capability shared mặc định deny: chỉ bật khi Drive trả `true`; root lấy từ `RootFolder.capabilities`, folder con lấy từ row Dexie `[userEmail+id]` (worker fullSync/deltaSync chưa map capabilities nên các row đó vẫn default read-only — an toàn).
- RootFolderSetupFlow: Telegram card khi đã đăng nhập là no-op (browsing slice sau); SharedFolderDialog dùng shell NewFolderModal + `listSharedWithMeFolders`/`resolveFolderInput`, không PATCH tên Drive.
- LoginScreen không đụng tới, không có UI shared.
- `npx.ps1` bị PowerShell chặn trên máy này — dùng `npx.cmd`.
