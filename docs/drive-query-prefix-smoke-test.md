# Smoke test: Drive `name contains` (prefix/tokenization) — probe thủ công

> Trạng thái: **probe khám phá**, KHÔNG phải regression test. Slice 3B chỉ tạo
> file + tài liệu; **chưa chạy với token thật**.

## 1. Mục đích

Mọi clause lọc thư viện trong `src/utils/audioQuery.ts` đều dựa trên giả định
rằng Drive hiểu `name contains '<chuỗi>'` theo cách "khớp phần tên" chứ không
phải "khớp chính xác". Giả định đó quyết định:

- `name contains '.mp3'` có bắt được `bai hat.mp3` (có khoảng trắng) không;
- `contains` có phân biệt hoa/thường (`SONG.MP3`) không;
- tên "gần giống" (`my.mp3.bak`, `baihat.mp3`) có bị kéo vào kết quả không —
  nếu CÓ thì classifier local (`isPlayableMediaFile` / `hasAudioExtension`)
  phải là hàng rào cuối;
- 3 chain full-sync (`getMediaListChains`) và query folder
  (`getFolderMediaQuery`) có được Drive chấp nhận (HTTP 200) không.

Probe này KHÔNG assert hành vi prefix. Nó chỉ:

1. gửi đúng query production (hoặc đúng literal đang cần khám phá) tới Drive;
2. `console.table` ra: case, status, số file khớp, tên file khớp;
3. assert **duy nhất** `HTTP 200` (Drive chấp nhận cú pháp query).

Kết quả đọc bằng mắt → quyết định có phải đổi query hay không (xem §5).

## 2. Lấy access token từ phiên app đã đăng nhập

Token là credential: **không** dán vào issue, PR, commit, screenshot hay chat.

Cách lấy (một lần, trên máy của bạn):

1. Mở app DrPlay bản dev, đăng nhập Google bình thường.
2. DevTools → **Application** → **Local Storage** → origin của app →
   key `drplay_access_token` (xem `ACCESS_TOKEN_KEY` trong
   `src/utils/storageKeys.ts`).
3. Copy giá trị đó vào **biến môi trường của shell hiện tại** (xem §3) — không
   ghi ra file trong repo.

Lưu ý: access token của Google sống ~1 giờ. Nếu probe trả `401`, lấy token mới
rồi chạy lại.

## 3. Cách chạy

Chỉ chạy trên máy local, không chạy trong CI (file tự skip khi thiếu env):

```powershell
$env:DRPLAY_PROBE_ACCESS_TOKEN = "<dán token ở đây>"
# Tuỳ chọn: id của một folder thật để chạy case folder (bỏ trống thì case đó bị skip)
$env:DRPLAY_PROBE_FOLDER_ID = "<drive folder id>"

cmd /c "node_modules\.bin\vitest.cmd run src/utils/driveQuery.probe.test.ts"
```

Dọn dấu vết sau khi chạy:

```powershell
Remove-Item Env:\DRPLAY_PROBE_ACCESS_TOKEN
Remove-Item Env:\DRPLAY_PROBE_FOLDER_ID
```

Cảnh báo: gõ token trực tiếp vào shell sẽ nằm trong **shell history**
(`Get-History`, `ConsoleHost_history.txt`). Nếu máy dùng chung, hãy:

- dùng `Read-Host -AsSecureString` + chuyển sang plaintext trong biến tạm, hoặc
- xoá history sau khi chạy (`Clear-History`, xoá
  `%APPDATA%\Microsoft\Windows\PowerShell\PSReadLine\ConsoleHost_history.txt`),
- và **revoke** token đó nếu nghi ngờ lộ (đăng xuất app/đổi mật khẩu hoặc
  revoke tại https://myaccount.google.com/permissions).

Không có token → file test **skip sạch** (`describe.skipIf`), `vitest run` bình
thường không gọi mạng.

## 4. Bảng case

| # | Query gửi Drive | Dữ liệu cần có | Câu hỏi cần trả lời |
|---|---|---|---|
| 1 | `name contains 'bai hat.mp3'` | file `bai hat.mp3` (audio/mpeg) | `contains` có khớp tên có khoảng trắng? |
| 2 | `name contains 'bai hat.mp3'` | file `bai hat.mp3` (application/octet-stream, bản app upload) | mimeType có ảnh hưởng kết quả không (kỳ vọng: không) |
| 3 | `name contains 'baihat.mp3'` | file `bai hat.mp3` | Drive có bỏ khoảng trắng khi tokenize? (kỳ vọng: **không** khớp) |
| 4 | `name contains 'SONG.MP3'` | file `SONG.MP3` (audio/mpeg) | `contains` có phân biệt hoa/thường? (kỳ vọng: không phân biệt) |
| 5 | `name contains 'my.mp3.bak'` | file `my.mp3.bak` | false-positive: file có xuất hiện không (classifier local phải chặn dù xuất hiện) |
| 6a | `getMediaListChains()` (folders / audio / video) | thư viện đã có dữ liệu | 3 query full-sync có được chấp nhận? bao nhiêu file mỗi chain? |
| 6b | `getMediaQuery()` | thư viện đã có dữ liệu | query thư viện (audio ∪ video ∪ folder) chạy được? |
| 6c | `getFolderMediaQuery(FOLDER_ID)` | `DRPLAY_PROBE_FOLDER_ID` | query folder có chạy được? (thiếu env → skip) |

Ghi chú đọc kết quả:

- Case 1 = 0 kết quả trong khi file tồn tại → `contains` khớp theo cụm từ
  nguyên văn (có tính khoảng trắng) → chuỗi `'.mp3'` vẫn an toàn vì nó là hậu tố
  liền mạch, nhưng tên có dấu tiếng Việt/space cần được kiểm lại ở case 3.
- Case 5 xuất hiện trong kết quả là **bình thường**: `contains '.mp3'` cũng sẽ
  khớp `my.mp3.bak`; hàng rào là classifier local (`hasAudioExtension` dùng
  `endsWith`). Chỉ khi classifier bị bỏ qua mới thành bug.
- Case 6 status 200 nhưng 0 file: kiểm tra token có đúng account/thư viện không
  trước khi kết luận query sai.

## 5. Cây quyết định khi smoke test FAIL

"Fail" ở đây nghĩa là: (a) Drive trả **status ≠ 200** cho query production,
hoặc (b) kết quả cho thấy `contains` khớp theo cách làm query production bỏ sót
file thật (ví dụ tên có space/dấu mà clause extension không bắt được), hoặc
(c) kết quả rỗng bất thường so với thư viện thực tế.

```
Smoke test fail?
├─ Status 400/403/429 trên query production (6a/6b/6c)
│  ├─ 400 → cú pháp query sai/không được hỗ trợ:
│  │        → thu hẹp query về dạng đơn giản nhất còn đúng nghĩa
│  │          (`mimeType contains 'audio/' or mimeType contains 'video/'`)
│  │        → bù lại phần thiếu bằng nhánh fallback `application/octet-stream`
│  │          (liệt kê rộng rồi phân loại client bằng tên file).
│  ├─ 403/429 → KHÔNG phải lỗi query (permission/quota):
│  │        → kiểm tra scope `drive.readonly` + chờ quota rồi chạy lại.
│  └─ 401 → token hết hạn/ sai account → lấy token mới, chạy lại.
│
└─ Status 200 nhưng kết quả thiếu file thật
   ├─ Nghi tokenization/khoảng trắng/dấu tiếng Việt
   │  (case 1/3 cho thấy `bai hat.mp3` không khớp dù file tồn tại)
   │  → Đổi query production sang:
   │      A) `mimeType contains 'audio/' or mimeType contains 'video/'`
   │         + nhánh `mimeType = 'application/octet-stream'` (upload của app),
   │      B) rồi PHÂN LOẠI ở client (name/extension + mime) như hiện nay —
   │         query chỉ còn nhiệm vụ "liệt kê rộng, không bỏ sót".
   │  → Cái giá: nhiều row hơn (mọi file audio/video mime, kể cả container
   │     chưa hỗ trợ) nhưng classifier local đã sẵn sàng chặn chúng.
   └─ Nghi `contains` không đáng tin cho tên phức tạp
      → Phương án B: liệt kê TOÀN BỘ file non-folder
        (`mimeType != '<folder mime>'`) rồi phân loại client.
        Đơn giản nhất, tốn page nhất; chỉ chọn khi A vẫn bỏ sót.
```

Nguyên tắc: **KHÔNG đổi query trong slice 3B.** Mọi thay đổi query phải là một
task riêng, có test cho classifier + đo lại thư viện sau khi sync.

## 6. Ghi chú kỹ thuật

- Test gọi `fetch` trực tiếp (không import module worker) để kết quả phản ánh
  đúng cú pháp query, không bị ảnh hưởng bởi retry/timeout của worker.
- `fields=files(id,name,mimeType)` + `pageSize=100` để output ngắn, dễ đọc.
- Không in `Authorization` header, không in token. Chỉ in q (không chứa secret)
  + tên file.
