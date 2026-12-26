# i18n copy audit proposal — Ticket 35

- **Date**: 2026-12-22
- **Ticket**: 35 — i18n copy audit proposal
- **Scope**: all leaf strings in `src/locales/en/translation.json` and `src/locales/vi/translation.json` (the single `translation` namespace loaded by `src/i18n.ts`, including tray labels `tray.*` rendered natively via `set_tray_labels`). Read-only audit and proposal; no i18n source, code, config or test was modified.
- **Snapshot**: 1,052 leaf keys in each locale (EN and VI key sets identical; 0 missing keys on either side). During this audit, a parallel session modified both locale files in the working tree (+91 `filters.*` keys each); those keys are included read-only in this snapshot and flagged under remaining risks.
- **Graph-first method**: `codebase-memory-mcp` project `D-drplay` (generation `2026-12-22T08:33:55Z`, status ready) was queried 15 times before/alongside source reads: 1 `list_projects`, 1 `index_status`, 1 `check_index_coverage` (5 paths: `no_recorded_issue`, `metadata_match`, best-effort caveat), 1 `get_architecture`, 4 `search_graph`, 1 `query_graph`, 6 `search_code`. Fallback source reads: 13 distinct repo files via read tool, 1 grep (Rust tray/menu literals) and 1 glob (`src/locales/**/*`). No other EN+VI locale catalog exists: `src/i18n.ts` imports only these two JSON files, `i18next.config.js` declares `locales: ["en", "vi"]` and writes to the same files, tray labels come from `tray.show`/`tray.quit` in these files (Rust defaults in `src-tauri/src/tray.rs` are fallback text only), native context-menu labels are supplied by the frontend payload (`src-tauri/src/context_menu/model.rs`), and `index.html`/`src-tauri/tauri.conf.json` contain only the static product title `DrPlay`.
- **Table conventions**: cells show values in inline code; a literal pipe is escaped as `\|` and a real newline would be written as `<br>` (no current string contains a pipe, newline, tab or backtick). The validator decodes cells and compares them with the raw JSON values, not with the escaped Markdown. Keys use dotted flatten paths; plural variants (`_one`/`_other`) are separate rows. `keep` (or `keep — …`) means both revised cells equal the originals; every changed row has a non-`keep` reason.
- **Priority split**: the first section uses a deterministic heuristic covering errors/warnings/notices/toasts, status/loading/empty/result/helper messages, `_desc`/`_hint`/`_note` text, validation messages, and dialog/prompt strings (including their buttons); the second section holds labels, buttons outside dialogs, menu items, headings, placeholders, columns and filter examples. Every key appears exactly once across both sections.

## Copy criteria applied

- **Clear, concise, useful; sentence case**: normalize Title Case labels to sentence case, front-load keywords, use a fixed term per action, cut filler (`Please`, `Vui lòng`, `nhé`) in routine commands; keep `Couldn't`/`can't` contractions consistent with the app's warm, conversational voice.
- **Errors and confirmations**: say what happened and what to do next, name the user or neutral system subject, avoid blame, avoid anthropomorphic wording, avoid generic titles such as `Error` when a specific status is available, keep destructive consequences and recovery paths explicit.
- **No AI-slop**: no inflated significance, promotional puffery, stock AI vocabulary (`delve`, `tapestry`, `robust`, `seamless`, `enhance`, `showcase`…), rule-of-three flourishes, negative parallelism, tacked-on `-ing` commentary, vague generic claims, excessive bold/labels or em-dash formulas. No new claim, feature, cause or solution was invented; already-clear copy is marked `keep`.
- **Vietnamese**: natural, concise, professional, consistent with existing app terms (`Tệp`, `thư mục`, `danh sách phát`, `Tải xuống`, `Đã thích`, `Xóa`, `Hủy`, `khóa`, `Drive của tôi`, `Trang chủ`, `thông tin media`); same meaning as the EN revised text; proper names and necessary technical terms kept; no machine-literal phrasing.
- **Placeholders**: `{{…}}`, `{…}`, `%s`/`%d`, `$t(…)`, HTML/Markdown tags and real newlines must remain identical per locale (EN revised vs EN original, VI revised vs VI original). No key was renamed.

## Research sources (verified 2026-12-22 via `parallel-search` MCP)

- **Wikipedia — "Wikipedia:Signs of AI writing"** (fetched): <https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing>. Applied signs include: "AI-generated text displays consistent patterns in syntax, word choice, and sentence construction that human writing does not display to nearly the same degree"; "High density of 'AI vocabulary' words" (watch list includes `delve`, `emphasizing`, `enhance`, `fostering`); "AI chatbots tend to insert superficial analysis of information … often done by attaching a present participle ('-ing') phrase at the end of sentences"; plus negative parallelism, rule of three, overuse of em dashes, and title case instead of sentence case (also described in the search excerpt from <https://en.wikipedia.org/wiki/Signs_of_AI_writing>: "undue emphasis on symbolism and importance, frequent use of the rule of three, and the use of negative parallelism").
- **Microsoft Learn — "Writing style – Windows apps"** (fetched): <https://learn.microsoft.com/en-us/windows/apps/design/style/writing-style>. Quotes: "don't blame the user for any problems"; "Be ready to lend a hand by telling the user what went wrong to the best of your ability, by telling them what will happen next, and by providing a realistic solution they can accomplish"; "Be crisp and clear by eliminating extraneous information"; "Use periods to end full sentences in tooltips, error messages, and dialogs. Don't end text for buttons, radio buttons, labels, or checkboxes with a period"; "Capitalize the start of every string of text in your app".
- **Apple Human Interface Guidelines — "Alerts"** (fetched): <https://developer.apple.com/design/human-interface-guidelines/alerts>. Quotes: "In all alert copy, be direct, and use a neutral, approachable tone"; "Write a title that clearly and succinctly describes the situation … Avoid writing a title that doesn't convey useful information — like 'Error' or 'Error 329347 occurred'"; "Include informative text only if it adds value … keep it as short as possible".
- **Apple Human Interface Guidelines — "Writing"** (search excerpt): <https://developer.apple.com/design/human-interface-guidelines/writing>. Quotes: "Be clear. Choose words that are easily understood and convey the right thing. Check each word to be sure it needs to be there. If you can use fewer words, do so"; "Write clear error messages … avoid blame, and be clear about what someone can do to fix it."
- **Google for Developers — "Writing Helpful Error Messages" / "Set the right tone"** (search excerpts): <https://developers.google.com/tech-writing/error-messages> and <https://developers.google.com/tech-writing/error-messages/set-tone>. Quotes: "The ultimate goal of a good error message is to concisely answer two questions: 'What went wrong?' and 'How does the user fix it?'"; "While maintaining positivity, avoid the words 'sorry' or 'please'"; example: "Not recommended: You didn't enter a name. Recommended: Enter a name."
- **context7**: N/A — does not apply: this is a copy-only audit, no library/API code is written or changed.

## Summary counts

- **total**: 1052
- **changed**: 196
- **kept**: 856
- **notifications & messages (priority)**: total 510 / changed 153 / kept 357
- **other UI strings**: total 542 / changed 43 / kept 499
- **language split of changed keys**: EN changed 118, VI changed 157 (EN only 39, VI only 78, both 79)

## Notifications & messages (priority)

| key | EN original | EN revised | VI original | VI revised | reason (short) |
|---|---|---|---|---|---|
| `login.description` | `Connect Google Drive to play music from your library.` | `Connect Google Drive to play music from your library.` | `Kết nối Google Drive để nghe nhạc từ thư viện của bạn.` | `Kết nối Google Drive để nghe nhạc từ thư viện của bạn.` | keep |
| `login.error_question` | `Having trouble?` | `Having trouble?` | `Bạn đang gặp sự cố?` | `Bạn đang gặp sự cố?` | keep |
| `login.cancelled_by_user` | `Connection cancelled.` | `Connection cancelled.` | `Bạn đã hủy kết nối.` | `Bạn đã hủy kết nối.` | keep |
| `login.cancelled` | `Sign-in cancelled.` | `Sign-in cancelled.` | `Đã hủy đăng nhập.` | `Đã hủy đăng nhập.` | keep |
| `login.timeout_error` | `Sign-in timed out. Please try again.` | `Sign-in timed out. Try again.` | `Đăng nhập quá thời gian chờ. Vui lòng thử lại.` | `Đăng nhập quá thời gian chờ. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `login.failed` | `Couldn't sign in. Please try again.` | `Couldn't sign in. Try again.` | `Không thể đăng nhập. Vui lòng thử lại.` | `Không thể đăng nhập. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `telegram.subtitle` | `Enter your phone number to receive a login code in Telegram.` | `Enter your phone number to receive a login code in Telegram.` | `Nhập số điện thoại để nhận mã đăng nhập trong Telegram.` | `Nhập số điện thoại để nhận mã đăng nhập trong Telegram.` | keep |
| `telegram.code_length_hint` | `Enter the {{length}}-digit code.` | `Enter the {{length}}-digit code.` | `Nhập mã gồm {{length}} chữ số.` | `Nhập mã gồm {{length}} chữ số.` | keep |
| `telegram.code_sent.app` | `We sent a login code to your Telegram app.` | `We sent a login code to your Telegram app.` | `Chúng tôi đã gửi mã đăng nhập đến ứng dụng Telegram của bạn.` | `Đã gửi mã đăng nhập đến ứng dụng Telegram của bạn.` | drop redundant 'Chúng tôi' |
| `telegram.code_sent.sms` | `We sent a login code by SMS.` | `We sent a login code by SMS.` | `Chúng tôi đã gửi mã đăng nhập qua SMS.` | `Đã gửi mã đăng nhập qua SMS.` | drop redundant 'Chúng tôi' |
| `telegram.code_sent.call` | `Telegram will call you with the login code.` | `Telegram will call you with the login code.` | `Telegram sẽ gọi điện cho bạn để đọc mã đăng nhập.` | `Telegram sẽ gọi điện cho bạn để đọc mã đăng nhập.` | keep |
| `telegram.code_sent.email` | `We sent a login code to your email.` | `We sent a login code to your email.` | `Chúng tôi đã gửi mã đăng nhập đến email của bạn.` | `Đã gửi mã đăng nhập đến email của bạn.` | drop redundant 'Chúng tôi' |
| `telegram.code_sent.email_pattern` | `We sent a login code to {{pattern}}.` | `We sent a login code to {{pattern}}.` | `Chúng tôi đã gửi mã đăng nhập đến {{pattern}}.` | `Đã gửi mã đăng nhập đến {{pattern}}.` | drop redundant 'Chúng tôi' |
| `telegram.code_sent.unknown` | `Open your Telegram app to find the login code.` | `Open your Telegram app to find the login code.` | `Mở ứng dụng Telegram để xem mã đăng nhập.` | `Mở ứng dụng Telegram để xem mã đăng nhập.` | keep |
| `telegram.two_factor_subtitle` | `Your account is protected with a password. Enter it to finish signing in.` | `Your account is protected with a password. Enter it to finish signing in.` | `Tài khoản của bạn được bảo vệ bằng mật khẩu. Nhập mật khẩu để hoàn tất đăng nhập.` | `Tài khoản của bạn được bảo vệ bằng mật khẩu. Nhập mật khẩu để hoàn tất đăng nhập.` | keep |
| `telegram.hint_label` | `Hint` | `Hint` | `Gợi ý` | `Gợi ý` | keep |
| `telegram.premium_limit_notice` | `Telegram is limiting download speed for free accounts. Playback continues; downloads resume after {{seconds}}s (limit period {{period}}s).` | `Telegram is limiting download speed for free accounts. Playback continues; downloads resume after {{seconds}}s (limit period {{period}}s).` | `Telegram đang giới hạn tốc độ tải xuống cho tài khoản miễn phí. Phát nhạc vẫn tiếp tục; tải xuống sẽ tiếp tục sau {{seconds}} giây (chu kỳ giới hạn {{period}} giây).` | `Telegram đang giới hạn tốc độ tải xuống cho tài khoản miễn phí. Phát nhạc vẫn tiếp tục; tải xuống sẽ tiếp tục sau {{seconds}} giây (chu kỳ giới hạn {{period}} giây).` | keep |
| `telegram.errors.invalid_phone` | `Enter a valid phone number with country code.` | `Enter a valid phone number with country code.` | `Nhập số điện thoại hợp lệ kèm mã quốc gia.` | `Nhập số điện thoại hợp lệ kèm mã quốc gia.` | keep |
| `telegram.errors.invalid_code` | `That code is incorrect. Check it and try again.` | `That code is incorrect. Check it and try again.` | `Mã không đúng. Kiểm tra lại và thử lại.` | `Mã không đúng. Kiểm tra lại và thử lại.` | keep |
| `telegram.errors.code_expired` | `This code has expired. Request a new one.` | `This code has expired. Request a new one.` | `Mã đã hết hạn. Hãy yêu cầu mã mới.` | `Mã đã hết hạn. Hãy yêu cầu mã mới.` | keep |
| `telegram.errors.password_invalid` | `That password is incorrect. Try again.` | `That password is incorrect. Try again.` | `Mật khẩu không đúng. Thử lại.` | `Mật khẩu không đúng. Thử lại.` | keep |
| `telegram.errors.flood_wait` | `Too many attempts. Try again in {{seconds}}s.` | `Too many attempts. Try again in {{seconds}}s.` | `Thử quá nhiều lần. Hãy thử lại sau {{seconds}} giây.` | `Thử quá nhiều lần. Hãy thử lại sau {{seconds}} giây.` | keep |
| `telegram.errors.network` | `Couldn't reach Telegram. Check your connection and try again.` | `Couldn't reach Telegram. Check your connection and try again.` | `Không thể kết nối Telegram. Kiểm tra mạng và thử lại.` | `Không thể kết nối Telegram. Kiểm tra mạng và thử lại.` | keep |
| `telegram.errors.sign_up_required` | `This number needs to be signed up in the official Telegram app first.` | `Sign up this number in the official Telegram app first.` | `Số này cần được đăng ký trong ứng dụng Telegram chính thức trước.` | `Hãy đăng ký số này trong ứng dụng Telegram chính thức trước.` | direct instruction; drop awkward passive; direct imperative |
| `telegram.errors.restart_required` | `The sign-in session expired. Enter your phone number again.` | `The sign-in session expired. Enter your phone number again.` | `Phiên đăng nhập đã hết hạn. Nhập lại số điện thoại.` | `Phiên đăng nhập đã hết hạn. Nhập lại số điện thoại.` | keep |
| `telegram.errors.server_error` | `Telegram returned an unexpected error. Please try again.` | `Telegram returned an unexpected error. Try again.` | `Telegram trả về lỗi không mong muốn. Vui lòng thử lại.` | `Telegram trả về lỗi không mong muốn. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `telegram.errors.not_configured` | `Telegram credentials are not configured in this build.` | `This build isn't configured for Telegram sign-in.` | `Thông tin đăng nhập Telegram chưa được cấu hình trong bản dựng này.` | `Bản dựng này chưa cấu hình đăng nhập Telegram.` | plain user-facing wording |
| `telegram.errors.io_error` | `Couldn't save Telegram data on this device. Please try again.` | `Couldn't save Telegram data on this device. Try again.` | `Không thể lưu dữ liệu Telegram trên thiết bị. Vui lòng thử lại.` | `Không thể lưu dữ liệu Telegram trên thiết bị. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `telegram.errors.generic` | `Something went wrong. Please try again.` | `Something went wrong. Try again.` | `Đã xảy ra lỗi. Vui lòng thử lại.` | `Đã xảy ra lỗi. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `sidebar.create_playlist_error` | `Couldn't create the playlist. Please try again.` | `Couldn't create the playlist. Try again.` | `Không tạo được danh sách phát. Thử lại nhé.` | `Không tạo được danh sách phát. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `folder_selection.no_matching_folders` | `No matching folders found.` | `No matching folders found.` | `Không tìm thấy thư mục phù hợp.` | `Không tìm thấy thư mục phù hợp.` | keep |
| `folder_selection.searching_deeper` | `Searching subfolders…` | `Searching subfolders…` | `Đang tìm trong các thư mục con…` | `Đang tìm trong các thư mục con…` | keep |
| `folder_selection.search_error` | `Couldn't search folders. Please try again.` | `Couldn't search folders. Try again.` | `Không tìm được thư mục. Thử lại nhé.` | `Không tìm kiếm được thư mục. Thử lại.` | UX: drop 'please' from routine retry command; distinguish search failure from 'not found' |
| `folder_selection.folders_error` | `Couldn't load the folders. Please try again.` | `Couldn't load the folders. Try again.` | `Không tải được danh sách thư mục. Thử lại nhé.` | `Không tải được danh sách thư mục. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `folder_selection.back_error` | `Couldn't go back. Please try again.` | `Couldn't go back. Try again.` | `Không quay lại được. Thử lại nhé.` | `Không quay lại được. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `folder_selection.multi_root_question` | `Use more than one root folder?` | `Use more than one root folder?` | `Bạn muốn dùng nhiều thư mục gốc?` | `Bạn muốn dùng nhiều thư mục gốc?` | keep |
| `folder_selection.remove_root_title` | `Stop using this root folder?` | `Stop using this root folder?` | `Bỏ dùng thư mục gốc này?` | `Bỏ dùng thư mục gốc này?` | keep |
| `folder_selection.remove_root_body` | `DrPlay will no longer use this folder as a root. Nothing in Google Drive will be deleted.` | `DrPlay will no longer use this folder as a root. Nothing in Google Drive will be deleted.` | `DrPlay sẽ không còn dùng thư mục này làm thư mục gốc. Tệp và thư mục trên Google Drive vẫn được giữ nguyên.` | `DrPlay sẽ không còn dùng thư mục này làm thư mục gốc. Tệp và thư mục trên Google Drive vẫn được giữ nguyên.` | keep |
| `folder_selection.roots_duplicate` | `A folder has been selected more than once. Choose a different folder for each root.` | `A folder has been selected more than once. Choose a different folder for each root.` | `Bạn đã chọn trùng thư mục. Hãy chọn một thư mục khác cho mỗi mục.` | `Một thư mục đã được chọn nhiều lần. Hãy chọn thư mục khác cho mỗi thư mục gốc.` | natural phrasing; clarify 'mỗi mục' |
| `folder_selection.confirm_roots_title` | `Use these folders as your roots?` | `Use these folders as your roots?` | `Dùng những thư mục này làm thư mục gốc?` | `Dùng những thư mục này làm thư mục gốc?` | keep |
| `folder_selection.confirm_roots_body` | `{{totalCount}} folders will become root locations in DrPlay.` | `{{totalCount}} folders will become root locations in DrPlay.` | `{{totalCount}} thư mục đã chọn sẽ trở thành vị trí gốc trong DrPlay.` | `{{totalCount}} thư mục sẽ trở thành vị trí gốc trong DrPlay.` | remove added 'đã chọn'; match EN |
| `folder_selection.confirm_roots_body_one` | `{{totalCount}} folder will become a root location in DrPlay.` | `{{totalCount}} folder will become a root location in DrPlay.` | `{{totalCount}} thư mục đã chọn sẽ trở thành vị trí gốc trong DrPlay.` | `{{totalCount}} thư mục sẽ trở thành vị trí gốc trong DrPlay.` | remove added 'đã chọn'; match EN |
| `folder_selection.confirm_roots_body_other` | `{{totalCount}} folders will become root locations in DrPlay.` | `{{totalCount}} folders will become root locations in DrPlay.` | `{{totalCount}} thư mục đã chọn sẽ trở thành vị trí gốc trong DrPlay.` | `{{totalCount}} thư mục sẽ trở thành vị trí gốc trong DrPlay.` | remove added 'đã chọn'; match EN |
| `folder_selection.confirm_root_title` | `Use this folder as your root?` | `Use this folder as your root?` | `Dùng thư mục này làm thư mục gốc?` | `Dùng thư mục này làm thư mục gốc?` | keep |
| `folder_selection.confirm_root_body` | `This folder will become a root location in DrPlay.` | `This folder will become a root location in DrPlay.` | `Thư mục này sẽ trở thành vị trí gốc trong DrPlay.` | `Thư mục này sẽ trở thành vị trí gốc trong DrPlay.` | keep |
| `folder_selection.roots_commit_failed` | `Couldn't save your root folders. Please try again.` | `Couldn't save your root folders. Try again.` | `Không lưu được danh sách thư mục gốc. Thử lại nhé.` | `Không lưu được danh sách thư mục gốc. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `folder_selection.config_unavailable_body` | `Couldn't load your root folders from Google Drive. Check your connection and try again.` | `Couldn't load your root folders from Google Drive. Check your connection and try again.` | `Không tải được danh sách thư mục gốc từ Google Drive. Kiểm tra kết nối rồi thử lại nhé.` | `Không tải được danh sách thư mục gốc từ Google Drive. Kiểm tra kết nối rồi thử lại.` | VI: drop colloquial 'nhé' |
| `shared_folder.link_valid` | `Folder found` | `Folder found` | `Đã tìm thấy thư mục` | `Đã tìm thấy thư mục` | keep |
| `shared_folder.path_loading` | `Loading…` | `Loading…` | `Đang tải…` | `Đang tải…` | keep |
| `shared_folder.path_empty` | `No shared folders` | `No shared folders` | `Không có thư mục được chia sẻ` | `Không có thư mục được chia sẻ` | keep |
| `shared_folder.no_results` | `No matching folders.` | `No matching folders.` | `Không tìm thấy thư mục phù hợp.` | `Không tìm thấy thư mục phù hợp.` | keep |
| `telegram_channel.subtitle` | `Choose a joined channel or group.` | `Choose a joined channel or group.` | `Chọn một kênh hoặc nhóm đã tham gia.` | `Chọn một kênh hoặc nhóm đã tham gia.` | keep |
| `telegram_channel.loading` | `Loading channels…` | `Loading channels…` | `Đang tải kênh…` | `Đang tải kênh…` | keep |
| `telegram_channel.empty` | `No joined channels or groups` | `No joined channels or groups` | `Chưa tham gia kênh hoặc nhóm nào` | `Chưa tham gia kênh hoặc nhóm nào` | keep |
| `telegram_channel.no_results` | `No matching channels or groups.` | `No matching channels or groups.` | `Không tìm thấy kênh hoặc nhóm phù hợp.` | `Không tìm thấy kênh hoặc nhóm phù hợp.` | keep |
| `telegram_root.scanning` | `Indexing… {{indexed}} tracks` | `Indexing… {{indexed}} tracks` | `Đang quét… {{indexed}} bài hát` | `Đang quét… {{indexed}} bài hát` | keep |
| `telegram_root.waiting` | `Telegram rate limit — waiting {{seconds}}s` | `Telegram rate limit. Waiting {{seconds}}s.` | `Telegram giới hạn tốc độ — chờ {{seconds}} giây` | `Telegram giới hạn tốc độ. Đang chờ {{seconds}} giây.` | replace em dash with sentence break |
| `telegram_root.paused` | `Scan paused while playing` | `Scan paused while playing` | `Tạm dừng quét khi đang phát` | `Tạm dừng quét khi đang phát` | keep |
| `telegram_root.up_to_date` | `Up to date` | `Up to date` | `Đã cập nhật` | `Đã cập nhật` | keep |
| `telegram_root.error` | `Couldn't scan this channel.` | `Couldn't scan this channel.` | `Không quét được kênh này.` | `Không quét được kênh này.` | keep |
| `telegram_root.empty` | `No audio in this channel yet.` | `No audio in this channel yet.` | `Kênh này chưa có bài hát nào.` | `Kênh này chưa có bài hát nào.` | keep |
| `home.load_error` | `Couldn't load Home. Please try again.` | `Couldn't load Home. Try again.` | `Không tải được Trang chính. Vui lòng thử lại.` | `Không tải được Trang chủ. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler; VI: term consistency (Trang chủ) |
| `home.empty_title` | `Your library is empty` | `Your library is empty` | `Thư viện trống` | `Thư viện trống` | keep |
| `home.empty_subtitle` | `Add files to your Drive roots, or browse My Drive to get started.` | `Add files to your Drive roots, or browse My Drive to get started.` | `Thêm tệp vào thư mục gốc trên Drive, hoặc mở My Drive để bắt đầu.` | `Thêm tệp vào thư mục gốc trên Drive, hoặc mở Drive của tôi để bắt đầu.` | unify term 'Drive của tôi' |
| `drive.no_folders` | `This folder is empty.` | `This folder is empty.` | `Thư mục này chưa có thư mục con nào.` | `Thư mục này chưa có thư mục con nào.` | keep |
| `drive.no_audio` | `No playable files in this folder.` | `No playable files in this folder.` | `Thư mục này chưa có tệp nào có thể phát.` | `Thư mục này chưa có tệp nào có thể phát.` | keep |
| `drive.no_search_results` | `No matching items found.` | `No matching items found.` | `Không tìm thấy mục phù hợp.` | `Không tìm thấy mục phù hợp.` | keep |
| `drive.searching` | `Searching…` | `Searching…` | `Đang tìm…` | `Đang tìm…` | keep |
| `drive.listing_error` | `Couldn't load this folder. Please try again.` | `Couldn't load this folder. Try again.` | `Không tải được thư mục này. Vui lòng thử lại.` | `Không tải được thư mục này. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `drive.results_truncated` | `Showing the first {{shown}} of {{total}} matching results.` | `Showing the first {{shown}} of {{total}} matching results.` | `Chỉ hiển thị {{shown}} trong tổng số {{total}} kết quả phù hợp.` | `Chỉ hiển thị {{shown}} trong tổng số {{total}} kết quả phù hợp.` | keep |
| `drive.results_truncated_one` | `Showing the first {{shown}} of {{total}} matching result.` | `Showing the first {{shown}} of {{total}} matching result.` | `Chỉ hiển thị {{shown}} trong tổng số {{total}} kết quả phù hợp.` | `Chỉ hiển thị {{shown}} trong tổng số {{total}} kết quả phù hợp.` | keep |
| `drive.results_truncated_other` | `Showing the first {{shown}} of {{total}} matching results.` | `Showing the first {{shown}} of {{total}} matching results.` | `Chỉ hiển thị {{shown}} trong tổng số {{total}} kết quả phù hợp.` | `Chỉ hiển thị {{shown}} trong tổng số {{total}} kết quả phù hợp.` | keep |
| `drive.create_folder_error` | `Couldn't create the folder. Please try again.` | `Couldn't create the folder. Try again.` | `Không tạo được thư mục. Thử lại nhé.` | `Không tạo được thư mục. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `drive.move_item_desc` | `Choose a destination for` | `Choose a destination for` | `Chọn nơi chuyển đến cho` | `Chọn nơi chuyển đến cho` | keep |
| `drive.delete_error` | `Couldn't move this item to Trash. Please try again.` | `Couldn't move this item to Trash. Try again.` | `Không chuyển được mục này vào Thùng rác. Thử lại nhé.` | `Không chuyển được mục này vào Thùng rác. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `drive.move_error` | `Couldn't move this item. Please try again.` | `Couldn't move this item. Try again.` | `Không di chuyển được mục này. Thử lại nhé.` | `Không di chuyển được mục này. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `drive.selection_expired` | `Your selection has changed. Nothing was deleted or moved.` | `Your selection has changed. Nothing was deleted or moved.` | `Danh sách đã chọn không còn cập nhật. Không có mục nào bị xóa hoặc di chuyển.` | `Lựa chọn của bạn đã thay đổi. Không có mục nào bị xóa hoặc di chuyển.` | natural phrasing; current 'không còn cập nhật' is unclear |
| `drive.confirm_delete` | `Move to Trash?` | `Move to Trash?` | `Chuyển vào Thùng rác?` | `Chuyển vào Thùng rác?` | keep |
| `drive.bulk_delete_title` | `Move the selected items to Trash?` | `Move the selected items to Trash?` | `Chuyển các mục đã chọn vào Thùng rác?` | `Chuyển các mục đã chọn vào Thùng rác?` | keep |
| `drive.bulk_delete_desc` | `{{count}} selected items will be moved to Google Drive Trash.` | `{{count}} selected items will be moved to Google Drive Trash.` | `{{count}} mục sẽ được chuyển vào Thùng rác của Google Drive.` | `{{count}} mục sẽ được chuyển vào Thùng rác của Google Drive.` | keep |
| `drive.bulk_delete_desc_one` | `{{count}} selected item will be moved to Google Drive Trash.` | `{{count}} selected item will be moved to Google Drive Trash.` | `{{count}} mục sẽ được chuyển vào Thùng rác của Google Drive.` | `{{count}} mục sẽ được chuyển vào Thùng rác của Google Drive.` | keep |
| `drive.bulk_delete_desc_other` | `{{count}} selected items will be moved to Google Drive Trash.` | `{{count}} selected items will be moved to Google Drive Trash.` | `{{count}} mục sẽ được chuyển vào Thùng rác của Google Drive.` | `{{count}} mục sẽ được chuyển vào Thùng rác của Google Drive.` | keep |
| `drive.folder_name_invalid` | `The folder name contains characters that aren't allowed.` | `The folder name contains characters that aren't allowed.` | `Tên thư mục có ký tự không hợp lệ.` | `Tên thư mục có ký tự không hợp lệ.` | keep |
| `drive.service_unavailable` | `This service is unavailable` | `This service is unavailable` | `Dịch vụ này không khả dụng` | `Dịch vụ này không khả dụng` | keep |
| `drive.needs_login` | `Needs login` | `Sign in required` | `Cần đăng nhập` | `Cần đăng nhập` | clearer action than 'Needs login' |
| `liked_songs.empty_title` | `No liked items yet` | `No liked items yet` | `Bạn chưa thích mục nào` | `Bạn chưa thích mục nào` | keep |
| `liked_songs.empty_subtitle` | `Tap the heart on an item to save it here.` | `Tap the heart on an item to save it here.` | `Chạm vào biểu tượng trái tim ở một mục để lưu vào đây.` | `Chạm vào biểu tượng trái tim ở một mục để lưu vào đây.` | keep |
| `liked_songs.add_failed` | `Couldn't add this item to Liked. Please try again.` | `Couldn't add this item to Liked. Try again.` | `Không thêm được mục này vào Đã thích. Thử lại nhé.` | `Không thêm được mục này vào Đã thích. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `liked_songs.remove_failed` | `Couldn't remove this item from Liked. Please try again.` | `Couldn't remove this item from Liked. Try again.` | `Không bỏ được mục này khỏi Đã thích. Thử lại nhé.` | `Không bỏ được mục này khỏi Đã thích. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `playlist.delete_error` | `Couldn't delete the playlist. Please try again.` | `Couldn't delete the playlist. Try again.` | `Không xóa được danh sách phát. Thử lại nhé.` | `Không xóa được danh sách phát. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `playlist.add_track_error` | `Couldn't add this item to the playlist. Please try again.` | `Couldn't add this item to the playlist. Try again.` | `Không thêm được mục này vào danh sách phát. Thử lại nhé.` | `Không thêm được mục này vào danh sách phát. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `playlist.remove_track_error` | `Couldn't remove this item from the playlist. Please try again.` | `Couldn't remove this item from the playlist. Try again.` | `Không bỏ được mục này khỏi danh sách phát. Thử lại nhé.` | `Không bỏ được mục này khỏi danh sách phát. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `playlist.update_error` | `Couldn't update the playlist. Please try again.` | `Couldn't update the playlist. Try again.` | `Không cập nhật được danh sách phát. Thử lại nhé.` | `Không cập nhật được danh sách phát. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `playlist.empty_state_title` | `This playlist is empty` | `This playlist is empty` | `Danh sách phát chưa có bài nào` | `Danh sách phát chưa có bài nào` | keep |
| `playlist.empty_state_subtitle` | `Items you add will show up here.` | `Items you add will show up here.` | `Những mục bạn thêm sẽ xuất hiện ở đây.` | `Những mục bạn thêm sẽ xuất hiện ở đây.` | keep |
| `playlist.arrange_hint` | `Drag the selected items to where you want them.` | `Drag the selected items to where you want them.` | `Kéo các mục đã chọn đến vị trí bạn muốn.` | `Kéo các mục đã chọn đến vị trí bạn muốn.` | keep |
| `playlist.cover_save_error` | `Couldn't save the cover. Please try again.` | `Couldn't save the cover. Try again.` | `Không lưu được ảnh bìa. Thử lại nhé.` | `Không lưu được ảnh bìa. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `playlist.remove_error` | `Couldn't remove this item from the playlist. Try again.` | `Couldn't remove this item from the playlist. Try again.` | `Không bỏ được mục này khỏi danh sách phát. Thử lại.` | `Không bỏ được mục này khỏi danh sách phát. Thử lại.` | keep |
| `playlist.load_error` | `Couldn't load playlist. Try again.` | `Couldn't load playlist. Try again.` | `Không tải được danh sách phát. Thử lại.` | `Không tải được danh sách phát. Thử lại.` | keep |
| `playlist.cover_invalid_type` | `Choose an image file.` | `Choose an image file.` | `Hãy chọn một tệp ảnh.` | `Hãy chọn một tệp ảnh.` | keep |
| `playlist.cover_too_large` | `The image must be 5 MB or smaller.` | `The image must be 5 MB or smaller.` | `Ảnh phải có dung lượng từ 5 MB trở xuống.` | `Ảnh phải có dung lượng từ 5 MB trở xuống.` | keep |
| `playlist.cover_read_error` | `Couldn't open the selected image. Please try again.` | `Couldn't open the selected image. Try again.` | `Không mở được ảnh đã chọn. Thử lại nhé.` | `Không mở được ảnh đã chọn. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `confirm_delete_playlist` | `Delete this playlist? Only the playlist will be removed; your music files will stay in Google Drive.` | `Delete this playlist? Your music files stay in Google Drive.` | `Xóa danh sách phát này? Chỉ danh sách phát bị xóa, các tệp nhạc trên Google Drive vẫn còn nguyên.` | `Xóa danh sách phát này? Các tệp nhạc trên Google Drive vẫn còn nguyên.` | concise; keep reassurance; match shorter EN |
| `pin_failed` | `Couldn't pin this item. Please try again.` | `Couldn't pin this item. Try again.` | `Không ghim được mục này. Thử lại nhé.` | `Không ghim được mục này. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `unpin_failed` | `Couldn't unpin this item. Please try again.` | `Couldn't unpin this item. Try again.` | `Không bỏ ghim được mục này. Thử lại nhé.` | `Không bỏ ghim được mục này. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `player.network_interrupted` | `Connection lost. Trying again…` | `Connection lost. Trying again…` | `Mất kết nối. Đang thử kết nối lại…` | `Mất kết nối. Đang thử kết nối lại…` | keep |
| `player.engine_closed` | `The player stopped unexpectedly. Trying again…` | `The player stopped unexpectedly. Trying again…` | `Trình phát vừa dừng bất ngờ. Đang thử khởi động lại…` | `Trình phát vừa dừng bất ngờ. Đang thử khởi động lại…` | keep |
| `player.format_error` | `This audio format isn't supported. Skipping to the next track.` | `This audio format isn't supported. Skipping to the next track.` | `Định dạng âm thanh này không được hỗ trợ. Đang chuyển sang bài tiếp theo.` | `Định dạng âm thanh này không được hỗ trợ. Đang chuyển sang bài tiếp theo.` | keep |
| `player.stream_unplayable` | `This file can't be streamed normally. Press Play again to try anyway.` | `This file can't be streamed normally. Press Play again to try anyway.` | `Không thể phát trực tuyến tệp này theo cách thông thường. Nhấn Phát lần nữa để thử tiếp.` | `Không thể phát trực tuyến tệp này theo cách thông thường. Nhấn Phát lần nữa để thử tiếp.` | keep |
| `player.advance_stopped` | `Google Drive is busy or temporarily restricting access, so automatic playback has paused. Try again in a few minutes.` | `Google Drive is busy or temporarily restricting access, so automatic playback has paused. Try again in a few minutes.` | `Google Drive đang bận hoặc tạm thời hạn chế truy cập nên tính năng tự chuyển bài đã tạm dừng. Thử lại sau ít phút nhé.` | `Google Drive đang bận hoặc tạm thời hạn chế truy cập nên tính năng tự chuyển bài đã tạm dừng. Thử lại sau ít phút.` | VI: drop colloquial 'nhé' |
| `player.exception_toast` | `Something went wrong during playback. Check the error log in Settings.` | `Something went wrong during playback. Check the error log in Settings.` | `Đã xảy ra lỗi khi phát. Bạn có thể xem chi tiết trong Nhật ký lỗi ở phần Cài đặt.` | `Đã xảy ra lỗi khi phát. Xem Nhật ký lỗi trong Cài đặt.` | direct instruction; drop filler |
| `player.playback_failed` | `Couldn't start playback. Try another file.` | `Couldn't start playback. Try another file.` | `Không phát được tệp này. Thử phát tệp khác nhé.` | `Không phát được tệp này. Thử phát tệp khác.` | VI: drop colloquial 'nhé' |
| `player.reload_failed` | `The player couldn't stop, so the app wasn't reloaded. Please try again.` | `The player couldn't stop, so the app wasn't reloaded. Try again.` | `Trình phát chưa dừng được nên DrPlay không thể tải lại. Thử lại nhé.` | `Trình phát chưa dừng được nên DrPlay không thể tải lại. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `player.audio_device_lost` | `Audio device disconnected. Switching back to the default device.` | `Audio device disconnected. Switching back to the default device.` | `Thiết bị âm thanh đã ngắt kết nối. Đang chuyển về thiết bị mặc định.` | `Thiết bị âm thanh đã ngắt kết nối. Đang chuyển về thiết bị mặc định.` | keep |
| `player.pip.enter_error` | `Couldn't open Picture-in-Picture. Please try again.` | `Couldn't open Picture-in-Picture. Try again.` | `Không mở được cửa sổ Hình trong hình. Thử lại nhé.` | `Không mở được cửa sổ Hình trong hình. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `player.pip.legacy_unavailable` | `Picture-in-Picture isn't available with the legacy playback engine.` | `Picture-in-Picture isn't available with the legacy playback engine.` | `Hình trong hình không khả dụng với engine phát lại cũ.` | `Hình trong hình không khả dụng với trình phát cũ.` | unify term 'trình phát' (drop 'engine') |
| `player.pip.no_video` | `Picture-in-Picture is only available for videos.` | `Picture-in-Picture is only available for videos.` | `Chế độ Hình trong hình chỉ dùng được với video.` | `Chế độ Hình trong hình chỉ dùng được với video.` | keep |
| `player.pip.playback_error` | `This video couldn't be played. Return to the player and try again.` | `This video couldn't be played. Return to the player and try again.` | `Không phát được video này. Quay lại trình phát để thử lại nhé.` | `Không phát được video này. Quay lại trình phát để thử lại.` | VI: drop colloquial 'nhé' |
| `player.pip.playing_in_pip` | `Playing in Picture-in-Picture` | `Playing in Picture-in-Picture` | `Đang phát trong cửa sổ Hình trong hình` | `Đang phát trong cửa sổ Hình trong hình` | keep |
| `player.pip.return_error` | `Couldn't return the video to the player. Please try again.` | `Couldn't return the video to the player. Try again.` | `Không đưa video về trình phát được. Thử lại nhé.` | `Không đưa video về trình phát được. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `player.pip.video_ended` | `Video ended` | `Video ended` | `Video đã kết thúc` | `Video đã kết thúc` | keep |
| `player.command.snapshot_saved` | `Screenshot saved` | `Screenshot saved` | `Đã lưu ảnh chụp` | `Đã lưu ảnh chụp màn hình` | match 'snapshot' label |
| `player.command.ab_loop_a_set` | `A–B loop: point A set` | `A–B loop: point A set` | `Lặp đoạn A–B: đã đặt điểm A` | `Lặp đoạn A–B: đã đặt điểm A` | keep |
| `player.command.ab_loop_b_set` | `A–B loop: point B set` | `A–B loop: point B set` | `Lặp đoạn A–B: đã đặt điểm B` | `Lặp đoạn A–B: đã đặt điểm B` | keep |
| `player.command.ab_loop_cleared` | `A-B loop cleared` | `A–B loop cleared` | `Đã xóa lặp A-B` | `Đã xóa lặp A–B` | unify A–B dash style |
| `player.skip_segment.skipped` | `Skipped {{category}}.` | `Skipped {{category}}.` | `Đã bỏ qua {{category}}.` | `Đã bỏ qua {{category}}.` | keep |
| `player.skip_segment.chapter_wins` | `The file's own chapters are more accurate than your saved {{category}} range, so that range was not used.` | `The file's own chapters are more accurate than your saved {{category}} range, so that range was not used.` | `Chương có sẵn trong tệp chính xác hơn đoạn {{category}} bạn đã lưu, nên đoạn đó không được dùng.` | `Chương có sẵn trong tệp chính xác hơn đoạn {{category}} bạn đã lưu, nên đoạn đó không được dùng.` | keep |
| `player.menu.add_subtitle_success` | `Subtitle file added.` | `Subtitle file added.` | `Đã thêm tệp phụ đề.` | `Đã thêm tệp phụ đề.` | keep |
| `player.media_info.loading` | `Loading…` | `Loading…` | `Đang tải…` | `Đang tải…` | keep |
| `queue.empty` | `Your queue is empty.` | `Your queue is empty.` | `Hàng đợi đang trống.` | `Hàng đợi đang trống.` | keep |
| `queue.no_results` | `No matching items.` | `No matching items.` | `Không tìm thấy mục nào phù hợp.` | `Không tìm thấy mục nào phù hợp.` | keep |
| `queue.current_cannot_remove` | `The track that's playing can't be removed.` | `The track that's playing can't be removed.` | `Không thể bỏ mục đang phát khỏi hàng đợi.` | `Không thể bỏ mục đang phát khỏi hàng đợi.` | keep |
| `queue.added_toast_one` | `Added {{count}} item to the queue` | `Added {{count}} item to the queue` | `Đã thêm {{count}} mục vào hàng đợi.` | `Đã thêm {{count}} mục vào hàng đợi.` | keep |
| `queue.added_toast_other` | `Added {{count}} items to the queue` | `Added {{count}} items to the queue` | `Đã thêm {{count}} mục vào hàng đợi.` | `Đã thêm {{count}} mục vào hàng đợi.` | keep |
| `queue.add_empty` | `No playable files found in this folder.` | `No playable files found in this folder.` | `Không tìm thấy tệp nào có thể phát trong thư mục này.` | `Không tìm thấy tệp nào có thể phát trong thư mục này.` | keep |
| `queue.add_failed` | `Couldn't add items to the queue. Please try again.` | `Couldn't add items to the queue. Try again.` | `Không thêm được vào hàng đợi. Thử lại nhé.` | `Không thêm được vào hàng đợi. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `queue.add_truncated` | `The queue can hold up to {{count}} items. Items beyond that limit weren't added.` | `The queue can hold up to {{count}} items. Items beyond that limit weren't added.` | `Hàng đợi chứa tối đa {{count}} mục. Những mục vượt quá giới hạn này sẽ không được thêm.` | `Hàng đợi chứa tối đa {{count}} mục. Những mục vượt quá giới hạn này sẽ không được thêm.` | keep |
| `queue.add_truncated_one` | `The queue can hold up to {{count}} items. Items beyond that limit weren't added.` | `The queue can hold up to {{count}} items. Items beyond that limit weren't added.` | `Hàng đợi chứa tối đa {{count}} mục. Những mục vượt quá giới hạn này sẽ không được thêm.` | `Hàng đợi chứa tối đa {{count}} mục. Những mục vượt quá giới hạn này sẽ không được thêm.` | keep |
| `queue.add_truncated_other` | `The queue can hold up to {{count}} items. Items beyond that limit weren't added.` | `The queue can hold up to {{count}} items. Items beyond that limit weren't added.` | `Hàng đợi chứa tối đa {{count}} mục. Những mục vượt quá giới hạn này sẽ không được thêm.` | `Hàng đợi chứa tối đa {{count}} mục. Những mục vượt quá giới hạn này sẽ không được thêm.` | keep |
| `menu.add_to_playlist_error` | `Couldn't add the item to the playlist. Please try again.` | `Couldn't add the item to the playlist. Try again.` | `Không thêm được mục này vào danh sách phát. Thử lại nhé.` | `Không thêm được mục này vào danh sách phát. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `menu.no_playlists` | `No playlists yet` | `No playlists yet` | `Chưa có danh sách phát nào` | `Chưa có danh sách phát nào` | keep |
| `menu.no_playlist_results` | `No matching playlists.` | `No matching playlists.` | `Không tìm thấy danh sách phát phù hợp.` | `Không tìm thấy danh sách phát phù hợp.` | keep |
| `menu.copy_link_done` | `Copied` | `Copied` | `Đã sao chép` | `Đã sao chép` | keep |
| `menu.copy_link_error` | `Couldn't copy the link.` | `Couldn't copy the link.` | `Không sao chép được liên kết.` | `Không sao chép được liên kết.` | keep |
| `menu.copy_to_desc` | `Choose a destination for` | `Choose a destination for` | `Chọn nơi sao chép đến cho` | `Chọn nơi sao chép đến cho` | keep |
| `menu.copy_failed` | `Couldn't copy the file. Please try again.` | `Couldn't copy the file. Try again.` | `Không sao chép được tệp. Hãy thử lại.` | `Không sao chép được tệp. Thử lại.` | UX: drop 'please' from routine retry command; consistent retry wording |
| `menu.downloading` | `Downloading…` | `Downloading…` | `Đang tải…` | `Đang tải…` | keep |
| `menu.confirm_download` | `Download` | `Download` | `Tải xuống` | `Tải xuống` | keep |
| `menu.saved_at` | `Saved to:` | `Saved to:` | `Đã lưu tại:` | `Đã lưu tại:` | keep |
| `menu.download_failed` | `Couldn't download the file.` | `Couldn't download the file.` | `Không tải được tệp.` | `Không tải được tệp.` | keep |
| `menu.download_failed_network` | `Couldn't download the file. Check your connection and try again.` | `Couldn't download the file. Check your connection and try again.` | `Không tải được tệp. Kiểm tra kết nối mạng rồi thử lại.` | `Không tải được tệp. Kiểm tra kết nối mạng rồi thử lại.` | keep |
| `menu.download_failed_timeout` | `The download stalled and timed out. Try again to resume it.` | `The download timed out. Try again to resume.` | `Quá trình tải bị dừng quá lâu và đã hết thời gian chờ. Thử lại để tiếp tục tải.` | `Quá trình tải đã hết thời gian chờ. Thử lại để tiếp tục.` | tighten; drop redundant 'stalled and'; tighten; drop redundant 'bị dừng quá lâu' |
| `menu.download_failed_not_found` | `This file is no longer available on Google Drive.` | `This file is no longer available on Google Drive.` | `Tệp này không còn trên Google Drive.` | `Tệp này không còn trên Google Drive.` | keep |
| `menu.download_failed_forbidden` | `You don't have permission to download this file.` | `You don't have permission to download this file.` | `Bạn không có quyền tải tệp này.` | `Bạn không có quyền tải tệp này.` | keep |
| `menu.download_failed_rate_limited` | `Google Drive is busy right now. Try again in a moment.` | `Google Drive is busy right now. Try again in a moment.` | `Google Drive đang bận. Thử lại sau một lúc.` | `Google Drive đang bận. Thử lại sau một lúc.` | keep |
| `menu.download_failed_token` | `Couldn't refresh your Google sign-in. Please sign in again.` | `Couldn't refresh your Google sign-in. Sign in again.` | `Không làm mới được phiên đăng nhập Google. Hãy đăng nhập lại.` | `Không làm mới được phiên đăng nhập Google. Hãy đăng nhập lại.` | UX: drop 'please' from routine sign-in command |
| `menu.download_failed_no_space` | `Not enough free space to save this file.` | `Not enough free space to save this file.` | `Không đủ dung lượng trống để lưu tệp này.` | `Không đủ dung lượng trống để lưu tệp này.` | keep |
| `menu.download_failed_checksum` | `The downloaded file doesn't match the one on Google Drive. Try again.` | `The downloaded file doesn't match the one on Google Drive. Try again.` | `Tệp tải về không khớp với tệp trên Google Drive. Thử lại nhé.` | `Tệp tải về không khớp với tệp trên Google Drive. Thử lại.` | VI: drop colloquial 'nhé' |
| `menu.download_failed_size` | `The download finished but the file size doesn't match. Try again.` | `The download finished but the file size doesn't match. Try again.` | `Tệp tải về xong nhưng kích thước không khớp. Thử lại nhé.` | `Tệp tải về xong nhưng kích thước không khớp. Thử lại.` | VI: drop colloquial 'nhé' |
| `menu.download_failed_save` | `The file downloaded but couldn't be saved. Check the destination folder and try again.` | `The file downloaded but couldn't be saved. Check the destination folder and try again.` | `Tệp đã tải về nhưng không lưu được. Kiểm tra thư mục đích rồi thử lại.` | `Tệp đã tải về nhưng không lưu được. Kiểm tra thư mục đích rồi thử lại.` | keep |
| `menu.download_failed_exists` | `A file with this name already exists in the destination folder.` | `A file with this name already exists in the destination folder.` | `Đã có một tệp cùng tên trong thư mục đích.` | `Đã có một tệp cùng tên trong thư mục đích.` | keep |
| `menu.download_failed_telegram_limited` | `Telegram is limiting downloads right now. Try again in a moment.` | `Telegram is limiting downloads right now. Try again in a moment.` | `Telegram đang giới hạn tải xuống. Hãy thử lại sau ít phút.` | `Telegram đang giới hạn tải xuống. Hãy thử lại sau ít phút.` | keep |
| `menu.download_failed_telegram_not_found` | `This file is no longer available in Telegram.` | `This file is no longer available in Telegram.` | `Tệp này không còn trong Telegram.` | `Tệp này không còn trong Telegram.` | keep |
| `menu.download_failed_telegram_unavailable` | `Telegram isn't connected. Connect it in Settings and try again.` | `Telegram isn't connected. Connect it in Settings and try again.` | `Telegram chưa được kết nối. Hãy kết nối trong Cài đặt và thử lại.` | `Telegram chưa được kết nối. Hãy kết nối trong Cài đặt và thử lại.` | keep |
| `menu.download_failed_telegram_failed` | `Couldn't transfer this file from Telegram. Please try again.` | `Couldn't transfer this file from Telegram. Try again.` | `Không thể truyền tệp này từ Telegram. Hãy thử lại.` | `Không thể truyền tệp này từ Telegram. Thử lại.` | UX: drop 'please' from routine retry command; consistent retry wording |
| `menu.download_paused` | `Paused` | `Paused` | `Đã tạm dừng` | `Tạm dừng` | match status label in upload.status.paused |
| `menu.download_verifying` | `Verifying…` | `Verifying…` | `Đang kiểm tra…` | `Đang kiểm tra…` | keep |
| `menu.bulk_download_progress` | `Downloading {{completed}} of {{total}} files…` | `Downloading {{completed}} of {{total}} files…` | `Đang tải {{completed}} trên {{total}} tệp…` | `Đang tải {{completed}} trên {{total}} tệp…` | keep |
| `menu.bulk_download_progress_one` | `Downloading {{completed}} of {{total}} file…` | `Downloading {{completed}} of {{total}} file…` | `Đang tải {{completed}} trên {{total}} tệp…` | `Đang tải {{completed}} trên {{total}} tệp…` | keep |
| `menu.bulk_download_progress_other` | `Downloading {{completed}} of {{total}} files…` | `Downloading {{completed}} of {{total}} files…` | `Đang tải {{completed}} trên {{total}} tệp…` | `Đang tải {{completed}} trên {{total}} tệp…` | keep |
| `menu.bulk_download_done` | `Downloaded {{completed}} of {{total}} files to {{dir}}.` | `Downloaded {{completed}} of {{total}} files to {{dir}}.` | `Đã tải {{completed}} trên {{total}} tệp về {{dir}}.` | `Đã tải {{completed}} trên {{total}} tệp về {{dir}}.` | keep |
| `menu.bulk_download_done_one` | `Downloaded {{completed}} of {{total}} file to {{dir}}.` | `Downloaded {{completed}} of {{total}} file to {{dir}}.` | `Đã tải {{completed}} trên {{total}} tệp về {{dir}}.` | `Đã tải {{completed}} trên {{total}} tệp về {{dir}}.` | keep |
| `menu.bulk_download_done_other` | `Downloaded {{completed}} of {{total}} files to {{dir}}.` | `Downloaded {{completed}} of {{total}} files to {{dir}}.` | `Đã tải {{completed}} trên {{total}} tệp về {{dir}}.` | `Đã tải {{completed}} trên {{total}} tệp về {{dir}}.` | keep |
| `menu.bulk_download_done_partial` | `Downloaded {{completed}} of {{total}} files ({{failed}} failed, {{skipped}} skipped).` | `Downloaded {{completed}} of {{total}} files ({{failed}} failed, {{skipped}} skipped).` | `Đã tải {{completed}} trên {{total}} tệp ({{failed}} lỗi, {{skipped}} bỏ qua).` | `Đã tải {{completed}} trên {{total}} tệp ({{failed}} lỗi, {{skipped}} bỏ qua).` | keep |
| `menu.bulk_download_done_partial_one` | `Downloaded {{completed}} of {{total}} file ({{failed}} failed, {{skipped}} skipped).` | `Downloaded {{completed}} of {{total}} file ({{failed}} failed, {{skipped}} skipped).` | `Đã tải {{completed}} trên {{total}} tệp ({{failed}} lỗi, {{skipped}} bỏ qua).` | `Đã tải {{completed}} trên {{total}} tệp ({{failed}} lỗi, {{skipped}} bỏ qua).` | keep |
| `menu.bulk_download_done_partial_other` | `Downloaded {{completed}} of {{total}} files ({{failed}} failed, {{skipped}} skipped).` | `Downloaded {{completed}} of {{total}} files ({{failed}} failed, {{skipped}} skipped).` | `Đã tải {{completed}} trên {{total}} tệp ({{failed}} lỗi, {{skipped}} bỏ qua).` | `Đã tải {{completed}} trên {{total}} tệp ({{failed}} lỗi, {{skipped}} bỏ qua).` | keep |
| `menu.bulk_download_cancelled` | `Download cancelled.` | `Download cancelled.` | `Đã hủy tải xuống.` | `Đã hủy tải xuống.` | keep |
| `menu.bulk_download_scan_failed` | `Couldn't read the selected items. Please try again.` | `Couldn't read the selected items. Try again.` | `Không đọc được các mục đã chọn. Thử lại nhé.` | `Không đọc được các mục đã chọn. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `menu.bulk_download_empty` | `Nothing in the selection can be downloaded.` | `Nothing in the selection can be downloaded.` | `Không có mục nào trong lựa chọn tải được.` | `Không có mục nào trong lựa chọn tải được.` | keep |
| `menu.download_panel_scanning` | `Reading the selection…` | `Reading the selection…` | `Đang đọc lựa chọn…` | `Đang đọc lựa chọn…` | keep |
| `menu.download_panel_empty` | `No files selected to download.` | `No files selected to download.` | `Chưa chọn tệp nào để tải.` | `Chưa chọn tệp nào để tải.` | keep |
| `menu.download_panel_truncated` | `The list stopped at the scan limit — some files are not shown.` | `The list stopped at the scan limit, so some files aren't shown.` | `Danh sách dừng ở giới hạn quét — một số tệp không được hiển thị.` | `Danh sách dừng ở giới hạn quét nên một số tệp không được hiển thị.` | replace em dash with plain sentence |
| `menu.download_panel_skipped_one` | `{{count}} item can't be downloaded and will be skipped.` | `{{count}} item can't be downloaded and will be skipped.` | `{{count}} mục không tải được và sẽ bị bỏ qua.` | `{{count}} mục không tải được và sẽ bị bỏ qua.` | keep |
| `menu.download_panel_skipped_other` | `{{count}} items can't be downloaded and will be skipped.` | `{{count}} items can't be downloaded and will be skipped.` | `{{count}} mục không tải được và sẽ bị bỏ qua.` | `{{count}} mục không tải được và sẽ bị bỏ qua.` | keep |
| `menu.saving` | `Saving…` | `Saving…` | `Đang lưu…` | `Đang lưu…` | keep |
| `settings.account.description` | `Sign-in sources connected to this device and which library is active.` | `Sign-in sources connected to this device and which library is active.` | `Các nguồn đăng nhập đã kết nối trên thiết bị này và thư viện đang dùng.` | `Các nguồn đăng nhập đã kết nối trên thiết bị này và thư viện đang dùng.` | keep |
| `settings.account.status_not_connected` | `Not connected` | `Not connected` | `Chưa kết nối` | `Chưa kết nối` | keep |
| `settings.account.connecting` | `Connecting…` | `Connecting…` | `Đang kết nối…` | `Đang kết nối…` | keep |
| `settings.account.google_connected` | `Google account connected.` | `Google account connected.` | `Đã kết nối tài khoản Google.` | `Đã kết nối tài khoản Google.` | keep |
| `settings.account.telegram_connected` | `Telegram account connected.` | `Telegram account connected.` | `Đã kết nối tài khoản Telegram.` | `Đã kết nối tài khoản Telegram.` | keep |
| `settings.account.disconnect_google_failed` | `Couldn't disconnect Google. Please try again.` | `Couldn't disconnect Google. Try again.` | `Không ngắt được Google. Vui lòng thử lại.` | `Không ngắt được Google. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `settings.account.disconnect_telegram_failed` | `Couldn't disconnect Telegram. Please try again.` | `Couldn't disconnect Telegram. Try again.` | `Không ngắt được Telegram. Vui lòng thử lại.` | `Không ngắt được Telegram. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `settings.account.switch_account_failed` | `Couldn't switch the active library. Please try again.` | `Couldn't switch the active library. Try again.` | `Không đổi được thư viện đang dùng. Vui lòng thử lại.` | `Không đổi được thư viện đang dùng. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop 'Vui lòng' filler |
| `settings.music_library_desc` | `Where your music lives and whether song details are fetched.` | `Where your music is stored and whether song details are fetched.` | `Nơi lưu nhạc và việc lấy thông tin bài hát.` | `Nơi lưu nhạc và việc lấy thông tin bài hát.` | plain wording; 'lives' is vague |
| `settings.config_sync_unsaved` | `Saved on this device, but not synced to Google Drive.` | `Saved on this device, but not synced to Google Drive.` | `Đã lưu trên thiết bị này nhưng chưa đồng bộ lên Google Drive.` | `Đã lưu trên thiết bị này nhưng chưa đồng bộ lên Google Drive.` | keep |
| `settings.playback_desc` | `Resume behaviour and skip-segment options.` | `Resume behaviour and skip-segment options.` | `Cách phát tiếp và tùy chọn bỏ qua đoạn.` | `Cách phát tiếp và tùy chọn bỏ qua đoạn.` | keep |
| `settings.song_card_desc` | `Where the watched-progress bar appears on song cards.` | `Where the watched-progress bar appears on song cards.` | `Vị trí hiện vạch tiến độ đã xem trên thẻ bài hát.` | `Vị trí hiện vạch tiến độ đã xem trên thẻ bài hát.` | keep |
| `settings.appearance_desc` | `Language, theme and window behaviour.` | `Language, theme and window behaviour.` | `Ngôn ngữ, giao diện và hành vi cửa sổ.` | `Ngôn ngữ, giao diện và hành vi cửa sổ.` | keep |
| `settings.shortcuts_desc` | `Review and rebind keyboard shortcuts.` | `Review and rebind keyboard shortcuts.` | `Xem và đổi phím tắt.` | `Xem và đổi phím tắt.` | keep |
| `settings.data_storage_desc` | `Trash and local cache management.` | `Trash and local cache management.` | `Quản lý Thùng rác và bộ nhớ đệm cục bộ.` | `Quản lý Thùng rác và bộ nhớ đệm cục bộ.` | keep |
| `settings.clear_cache_success` | `App data cleared.` | `App data cleared.` | `Đã xóa dữ liệu ứng dụng.` | `Đã xóa dữ liệu ứng dụng.` | keep |
| `settings.clear_cache_error` | `Couldn't clear app data. Please try again.` | `Couldn't clear app data. Try again.` | `Không xóa được dữ liệu ứng dụng. Thử lại nhé.` | `Không xóa được dữ liệu ứng dụng. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.select_folder_error` | `Couldn't choose that folder. Please try again.` | `Couldn't choose that folder. Try again.` | `Không chọn được thư mục này. Thử lại nhé.` | `Không chọn được thư mục này. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.trash_empty` | `Trash is empty.` | `Trash is empty.` | `Thùng rác đang trống.` | `Thùng rác đang trống.` | keep |
| `settings.trash_warning` | `Items in Trash are permanently deleted after 30 days.` | `Items in Trash are permanently deleted after 30 days.` | `Các mục trong Thùng rác sẽ tự động bị xóa vĩnh viễn sau 30 ngày.` | `Các mục trong Thùng rác sẽ tự động bị xóa vĩnh viễn sau 30 ngày.` | keep |
| `settings.trash_date_approximate` | `Approximate date. Exact deletion times aren't available for items deleted before this feature was added.` | `Approximate date. Exact deletion times aren't available for items deleted before this feature was added.` | `Ngày hiển thị chỉ mang tính ước lượng. Các mục bị xóa trước khi có tính năng này không lưu thời điểm xóa chính xác.` | `Ngày hiển thị chỉ mang tính ước lượng. Các mục bị xóa trước khi có tính năng này không lưu thời điểm xóa chính xác.` | keep |
| `settings.trash_delete_confirm` | `Permanently delete this item? You won't be able to restore it.` | `Permanently delete this item? You won't be able to restore it.` | `Xóa vĩnh viễn mục này? Bạn sẽ không thể khôi phục lại.` | `Xóa vĩnh viễn mục này? Bạn sẽ không thể khôi phục lại.` | keep |
| `settings.trash_delete_error` | `Couldn't permanently delete this item. Please try again.` | `Couldn't permanently delete this item. Try again.` | `Không xóa vĩnh viễn được mục này. Thử lại nhé.` | `Không xóa vĩnh viễn được mục này. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.empty_trash` | `Empty Trash` | `Empty Trash` | `Dọn sạch Thùng rác` | `Dọn sạch Thùng rác` | keep |
| `settings.confirm_empty_trash` | `Permanently delete everything in Trash? You won't be able to restore these items.` | `Permanently delete everything in Trash? You won't be able to restore these items.` | `Xóa vĩnh viễn tất cả mục trong Thùng rác? Bạn sẽ không thể khôi phục những mục này.` | `Xóa vĩnh viễn tất cả mục trong Thùng rác? Bạn sẽ không thể khôi phục những mục này.` | keep |
| `settings.confirm_clear_logs` | `Clear all error logs? This can't be undone.` | `Clear all error logs? This can't be undone.` | `Xóa toàn bộ nhật ký lỗi? Bạn sẽ không thể khôi phục lại.` | `Xóa toàn bộ nhật ký lỗi? Bạn sẽ không thể khôi phục lại.` | keep |
| `settings.confirm_bulk_delete` | `Permanently delete the selected items? You won't be able to restore them.` | `Permanently delete the selected items? You won't be able to restore them.` | `Xóa vĩnh viễn các mục đã chọn? Bạn sẽ không thể khôi phục lại.` | `Xóa vĩnh viễn các mục đã chọn? Bạn sẽ không thể khôi phục lại.` | keep |
| `settings.empty_trash_success` | `Trash emptied.` | `Trash emptied.` | `Đã dọn sạch Thùng rác.` | `Đã dọn sạch Thùng rác.` | keep |
| `settings.empty_trash_error` | `Couldn't empty Trash. Please try again.` | `Couldn't empty Trash. Try again.` | `Không dọn sạch được Thùng rác. Thử lại nhé.` | `Không dọn sạch được Thùng rác. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.restore_error` | `Couldn't restore this file. Please try again.` | `Couldn't restore this file. Try again.` | `Không khôi phục được tệp này. Thử lại nhé.` | `Không khôi phục được tệp này. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.empty_trash_error_count` | `Couldn't delete {{count}} items. The rest were deleted.` | `Couldn't delete {{count}} items. The rest were deleted.` | `Không xóa được {{count}} mục. Các mục còn lại đã được xóa.` | `Không xóa được {{count}} mục. Các mục còn lại đã được xóa.` | keep |
| `settings.empty_trash_error_count_one` | `Couldn't delete {{count}} item. The rest were deleted.` | `Couldn't delete {{count}} item. The rest were deleted.` | `Không xóa được {{count}} mục. Các mục còn lại đã được xóa.` | `Không xóa được {{count}} mục. Các mục còn lại đã được xóa.` | keep |
| `settings.empty_trash_error_count_other` | `Couldn't delete {{count}} items. The rest were deleted.` | `Couldn't delete {{count}} items. The rest were deleted.` | `Không xóa được {{count}} mục. Các mục còn lại đã được xóa.` | `Không xóa được {{count}} mục. Các mục còn lại đã được xóa.` | keep |
| `settings.bulk_restore_error_count` | `Couldn't restore {{count}} items. The rest were restored.` | `Couldn't restore {{count}} items. The rest were restored.` | `Không khôi phục được {{count}} mục. Các mục còn lại đã được khôi phục.` | `Không khôi phục được {{count}} mục. Các mục còn lại đã được khôi phục.` | keep |
| `settings.bulk_restore_error_count_one` | `Couldn't restore {{count}} item. The rest were restored.` | `Couldn't restore {{count}} item. The rest were restored.` | `Không khôi phục được {{count}} mục. Các mục còn lại đã được khôi phục.` | `Không khôi phục được {{count}} mục. Các mục còn lại đã được khôi phục.` | keep |
| `settings.bulk_restore_error_count_other` | `Couldn't restore {{count}} items. The rest were restored.` | `Couldn't restore {{count}} items. The rest were restored.` | `Không khôi phục được {{count}} mục. Các mục còn lại đã được khôi phục.` | `Không khôi phục được {{count}} mục. Các mục còn lại đã được khôi phục.` | keep |
| `settings.bulk_delete_error_count` | `Couldn't permanently delete {{count}} items. The rest were deleted.` | `Couldn't permanently delete {{count}} items. The rest were deleted.` | `Không xóa vĩnh viễn được {{count}} mục. Các mục còn lại đã được xóa.` | `Không xóa vĩnh viễn được {{count}} mục. Các mục còn lại đã được xóa.` | keep |
| `settings.bulk_delete_error_count_one` | `Couldn't permanently delete {{count}} item. The rest were deleted.` | `Couldn't permanently delete {{count}} item. The rest were deleted.` | `Không xóa vĩnh viễn được {{count}} mục. Các mục còn lại đã được xóa.` | `Không xóa vĩnh viễn được {{count}} mục. Các mục còn lại đã được xóa.` | keep |
| `settings.bulk_delete_error_count_other` | `Couldn't permanently delete {{count}} items. The rest were deleted.` | `Couldn't permanently delete {{count}} items. The rest were deleted.` | `Không xóa vĩnh viễn được {{count}} mục. Các mục còn lại đã được xóa.` | `Không xóa vĩnh viễn được {{count}} mục. Các mục còn lại đã được xóa.` | keep |
| `settings.uploads_desc` | `Where downloads land and how uploads are processed.` | `Where downloads are saved and how uploads are processed.` | `Nơi lưu tệp tải xuống và cách xử lý tải lên.` | `Nơi lưu tệp tải xuống và cách xử lý tải lên.` | plain wording; 'land' is vague |
| `settings.upload_streams_hint` | `How many files may upload at the same time.` | `How many files may upload at the same time.` | `Số tệp được tải lên đồng thời.` | `Số tệp được tải lên đồng thời.` | keep |
| `settings.upload_chunk_size_hint` | `Larger chunks are faster on a stable connection, but use more memory.` | `Larger chunks are faster on a stable connection, but use more memory.` | `Phần lớn hơn sẽ nhanh hơn khi mạng ổn định nhưng tốn nhiều bộ nhớ hơn.` | `Phần lớn hơn sẽ nhanh hơn khi mạng ổn định nhưng tốn nhiều bộ nhớ hơn.` | keep |
| `settings.upload_ram_hint` | `Every upload holds one chunk in memory, so more simultaneous uploads need more memory.` | `Every upload holds one chunk in memory, so more simultaneous uploads need more memory.` | `Mỗi lượt tải giữ một phần dữ liệu trong bộ nhớ, nên càng nhiều lượt tải cùng lúc càng tốn bộ nhớ.` | `Mỗi lượt tải giữ một phần dữ liệu trong bộ nhớ, nên càng nhiều lượt tải cùng lúc càng tốn bộ nhớ.` | keep |
| `settings.open_link_error` | `Couldn't open the link. Please try again.` | `Couldn't open the link. Try again.` | `Không mở được liên kết. Thử lại nhé.` | `Không mở được liên kết. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.error_log_desc` | `Recent errors from this app.` | `Recent errors from this app.` | `Các lỗi gần đây của ứng dụng.` | `Các lỗi gần đây của ứng dụng.` | keep |
| `settings.error_log_copied` | `Copied` | `Copied` | `Đã sao chép` | `Đã sao chép` | keep |
| `settings.error_log_empty` | `No errors have been recorded.` | `No errors have been recorded.` | `Chưa có lỗi nào được ghi lại.` | `Chưa có lỗi nào được ghi lại.` | keep |
| `settings.error_log_copy_error` | `Couldn't copy to the clipboard. Please try again.` | `Couldn't copy to the clipboard. Try again.` | `Không sao chép được vào bộ nhớ tạm. Thử lại nhé.` | `Không sao chép được vào bộ nhớ tạm. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.error_log_clear_error` | `Couldn't clear the error log. Please try again.` | `Couldn't clear the error log. Try again.` | `Không xóa được nhật ký lỗi. Thử lại nhé.` | `Không xóa được nhật ký lỗi. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.error_log_count` | `{{count}} errors` | `{{count}} errors` | `{{count}} lỗi` | `{{count}} lỗi` | keep |
| `settings.error_log_count_one` | `{{count}} error` | `{{count}} error` | `{{count}} lỗi` | `{{count}} lỗi` | keep |
| `settings.error_log_count_other` | `{{count}} errors` | `{{count}} errors` | `{{count}} lỗi` | `{{count}} lỗi` | keep |
| `settings.trash_load_error` | `Couldn't load Trash. Please try again.` | `Couldn't load Trash. Try again.` | `Không tải được Thùng rác. Thử lại nhé.` | `Không tải được Thùng rác. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.playback_engine_desc` | `Fallback components used when the built-in player is unavailable.` | `Fallback components used when the built-in player is unavailable.` | `Thành phần dự phòng khi trình phát tích hợp không khả dụng.` | `Thành phần dự phòng khi trình phát tích hợp không khả dụng.` | keep |
| `settings.about_desc` | `Contact links for the project.` | `Contact links for the project.` | `Liên kết liên hệ của dự án.` | `Liên kết liên hệ của dự án.` | keep |
| `settings.sync_desc` | `Keep settings and history together across your devices.` | `Keep settings and history in sync across your devices.` | `Giữ cài đặt và lịch sử đồng nhất giữa các thiết bị.` | `Đồng bộ cài đặt và lịch sử giữa các thiết bị.` | specific verb; drop vague 'together'; concise; match EN |
| `settings.sync_off_note` | `Sync is off: data on this device stays exactly as it is — nothing is uploaded or downloaded.` | `Sync is off. Data on this device stays as it is; nothing is uploaded or downloaded.` | `Tắt đồng bộ: dữ liệu trên máy này vẫn giữ nguyên, không tải lên hay tải xuống.` | `Đồng bộ đang tắt. Dữ liệu trên máy này vẫn giữ nguyên; không có dữ liệu nào được tải lên hay tải xuống.` | replace em dash with plain sentence; plain sentences; match EN |
| `settings.sync_mode_auto_note` | `Pulls when the app opens and pushes after each change.` | `Pulls when the app opens and pushes after each change.` | `Tự kéo về khi mở app và tự đẩy lên sau mỗi thay đổi.` | `Tự động tải về khi mở ứng dụng và tải lên sau mỗi thay đổi.` | unify 'ứng dụng'; natural sync verbs |
| `settings.sync_mode_manual_note` | `Nothing moves until you press a button.` | `Nothing is uploaded or downloaded until you press a button.` | `Không tự đẩy hay kéo gì cả; chỉ chạy khi bạn bấm nút.` | `Không có dữ liệu nào được tải lên hay tải xuống cho đến khi bạn bấm nút.` | plain behavior statement; 'Nothing moves' is vague; natural phrasing; match EN |
| `settings.sync_status_never` | `Never synced` | `Never synced` | `Chưa đồng bộ lần nào` | `Chưa đồng bộ lần nào` | keep |
| `settings.sync_status_running` | `Syncing…` | `Syncing…` | `Đang đồng bộ…` | `Đang đồng bộ…` | keep |
| `settings.sync_status_ok` | `Synced` | `Synced` | `Đã đồng bộ xong` | `Đã đồng bộ` | drop redundant 'xong' |
| `settings.sync_status_offline` | `Network error — will retry when online` | `Network error. Will retry when online.` | `Lỗi mạng — sẽ thử lại khi có mạng` | `Lỗi mạng. Sẽ thử lại khi có mạng.` | replace em dash with sentence break |
| `settings.sync_status_not_configured` | `Sync server is not configured` | `Sync server isn't configured.` | `Chưa cấu hình máy chủ đồng bộ` | `Chưa cấu hình máy chủ đồng bộ` | contraction consistency |
| `settings.sync_status_unauthorized` | `Sign-in expired — sign in again` | `Sign-in expired. Sign in again.` | `Phiên đăng nhập đã hết hạn — hãy đăng nhập lại` | `Phiên đăng nhập đã hết hạn. Đăng nhập lại.` | replace em dash; actionable; sentence break; concise |
| `settings.sync_status_error` | `Sync failed — will retry` | `Sync failed. Will retry.` | `Đồng bộ lỗi — sẽ thử lại` | `Đồng bộ thất bại. Sẽ thử lại.` | replace em dash with sentence break; replace em dash; consistent status term |
| `settings.sync_status_conflict` | `Conflicting writes — will retry` | `Conflicting writes. Will retry.` | `Xung đột dữ liệu — sẽ thử lại` | `Xung đột dữ liệu. Sẽ thử lại.` | replace em dash with sentence break |
| `settings.sync_status_last` | `Last sync: {{time}}` | `Last sync: {{time}}` | `Lần cuối: {{time}}` | `Đồng bộ lần cuối: {{time}}` | clearer than 'Lần cuối' |
| `settings.sync_wipe_title` | `Delete cloud sync data?` | `Delete cloud sync data?` | `Xóa dữ liệu đồng bộ trên mây?` | `Xóa dữ liệu đồng bộ trên mây?` | keep |
| `settings.sync_wipe_body` | `Only the copy on the sync server is deleted. Data on this device is kept. Sync turns off afterwards — turn it back on when you want to upload again.` | `Only the copy on the sync server is deleted. Data on this device is kept. Sync turns off afterwards; turn it back on when you want to upload again.` | `Chỉ bản sao trên máy chủ đồng bộ bị xóa. Dữ liệu trên máy này được giữ nguyên. Sau đó đồng bộ sẽ tắt — bật lại khi bạn muốn tải lên lần nữa.` | `Chỉ bản sao trên máy chủ đồng bộ bị xóa. Dữ liệu trên máy này được giữ nguyên. Sau đó đồng bộ sẽ tắt. Bật lại khi bạn muốn tải lên lần nữa.` | replace em dash; split run-on |
| `settings.sync_wipe_confirm` | `Delete cloud data` | `Delete cloud data` | `Xóa dữ liệu trên mây` | `Xóa dữ liệu trên mây` | keep |
| `settings.sync_wipe_failed` | `Could not delete cloud data` | `Couldn't delete cloud data.` | `Không xóa được dữ liệu trên mây` | `Không xóa được dữ liệu trên mây` | contraction + sentence punctuation |
| `settings.sync_export_note` | `Settings, watch history & positions, favorites & playlists.` | `Settings, watch history & positions, favorites & playlists.` | `Cài đặt, lịch sử xem & vị trí, yêu thích & playlist.` | `Cài đặt, lịch sử xem & vị trí, đã thích & danh sách phát.` | unify 'Đã thích' + translate 'playlist' |
| `settings.sync_export_failed` | `Could not save the file.` | `Couldn't save the file.` | `Không lưu được tệp.` | `Không lưu được tệp.` | contraction consistency |
| `settings.sync_export_done` | `Exported {{settings}} settings, {{watch}} watch rows and {{collections}} favorites/playlists.` | `Exported {{settings}} settings, {{watch}} history entries and {{collections}} favorites/playlists.` | `Đã xuất {{settings}} cài đặt, {{watch}} dòng lịch sử xem và {{collections}} mục yêu thích/playlist.` | `Đã xuất {{settings}} cài đặt, {{watch}} dòng lịch sử xem và {{collections}} mục đã thích/danh sách phát.` | user-facing term 'history entries' instead of 'watch rows'; unify terms; match EN |
| `settings.sync_import_note` | `Merges settings, watch history & positions, favorites & playlists from a DrPlay export file.` | `Merges settings, watch history & positions, favorites & playlists from a DrPlay export file.` | `Gộp cài đặt, lịch sử xem & vị trí, yêu thích & playlist từ tệp xuất của DrPlay.` | `Gộp cài đặt, lịch sử xem & vị trí, đã thích & danh sách phát từ tệp xuất của DrPlay.` | unify 'Đã thích' + translate 'playlist' |
| `settings.sync_import_title` | `Import from this file?` | `Import from this file?` | `Nhập từ tệp này?` | `Nhập từ tệp này?` | keep |
| `settings.sync_import_preview_body` | `Settings: {{settings}}. Watch history: {{watch}}. Favorites & playlists: {{collections}}. {{unchanged}} already match this device and {{skipped}} will be skipped.` | `Settings: {{settings}}. Watch history: {{watch}}. Favorites & playlists: {{collections}}. {{unchanged}} already match this device and {{skipped}} will be skipped.` | `Cài đặt: {{settings}}. Lịch sử xem: {{watch}}. Yêu thích & playlist: {{collections}}. {{unchanged}} mục đã giống máy này và {{skipped}} mục sẽ bị bỏ qua.` | `Cài đặt: {{settings}}. Lịch sử xem: {{watch}}. Đã thích & danh sách phát: {{collections}}. {{unchanged}} mục đã giống máy này và {{skipped}} mục sẽ bị bỏ qua.` | unify 'Đã thích' + translate 'playlist' |
| `settings.sync_import_confirm` | `Import` | `Import` | `Nhập` | `Nhập` | keep |
| `settings.sync_import_done` | `Imported {{settings}} settings, {{watch}} watch rows and {{collections}} favorites/playlists. Skipped {{skipped}}.` | `Imported {{settings}} settings, {{watch}} history entries and {{collections}} favorites/playlists. Skipped {{skipped}}.` | `Đã nhập {{settings}} cài đặt, {{watch}} dòng lịch sử xem và {{collections}} mục yêu thích/playlist. Bỏ qua {{skipped}}.` | `Đã nhập {{settings}} cài đặt, {{watch}} dòng lịch sử xem và {{collections}} mục đã thích/danh sách phát. Bỏ qua {{skipped}}.` | user-facing term 'history entries' instead of 'watch rows'; unify terms; match EN |
| `settings.sync_import_failed` | `That file is not a DrPlay export.` | `That file isn't a DrPlay export.` | `Tệp này không phải bản xuất của DrPlay.` | `Tệp này không phải bản xuất của DrPlay.` | contraction consistency |
| `settings.sync_import_read_failed` | `Could not read that file.` | `Couldn't read that file.` | `Không đọc được tệp.` | `Không đọc được tệp.` | contraction consistency |
| `settings.playback_components.stage_checking` | `Checking the fallback engine…` | `Checking the fallback engine…` | `Đang kiểm tra trình phát dự phòng…` | `Đang kiểm tra trình phát dự phòng…` | keep |
| `settings.playback_components.stage_downloading` | `Downloading the fallback engine…` | `Downloading the fallback engine…` | `Đang tải trình phát dự phòng…` | `Đang tải trình phát dự phòng…` | keep |
| `settings.playback_components.stage_verifying` | `Verifying the download…` | `Verifying the download…` | `Đang kiểm tra tệp tải xuống…` | `Đang kiểm tra tệp tải xuống…` | keep |
| `settings.playback_components.stage_extracting` | `Extracting the fallback engine…` | `Extracting the fallback engine…` | `Đang giải nén trình phát dự phòng…` | `Đang giải nén trình phát dự phòng…` | keep |
| `settings.playback_components.stage_publishing` | `Finishing installation…` | `Finishing installation…` | `Đang hoàn tất cài đặt…` | `Đang hoàn tất cài đặt…` | keep |
| `settings.playback_components.status_in_use` | `Fallback engine in use` | `Fallback engine in use` | `Đang dùng trình phát dự phòng` | `Đang dùng trình phát dự phòng` | keep |
| `settings.playback_components.status_available_but_not_in_use` | `Using libmpv · fallback ready` | `Using libmpv · fallback ready` | `Đang dùng libmpv · đã có trình phát dự phòng` | `Đang dùng libmpv · đã có trình phát dự phòng` | keep |
| `settings.playback_components.status_unavailable` | `No playback engine available` | `No playback engine available` | `Không có trình phát khả dụng` | `Không có trình phát khả dụng` | keep |
| `settings.playback_components.state_invalid` | `Unavailable · {{reason}}` | `Unavailable · {{reason}}` | `Không khả dụng · {{reason}}` | `Không khả dụng · {{reason}}` | keep |
| `settings.playback_components.unavailable_libmpv_failed_no_sidecar` | `libmpv couldn't start, and no fallback engine is installed.` | `libmpv couldn't start, and no fallback engine is installed.` | `libmpv không khởi động được và máy chưa có trình phát dự phòng.` | `libmpv không khởi động được và máy chưa có trình phát dự phòng.` | keep |
| `settings.playback_components.unavailable_sidecar_requested_but_missing` | `The fallback engine was selected, but its file couldn't be found.` | `The fallback engine was selected, but its file couldn't be found.` | `Bạn đã chọn trình phát dự phòng nhưng DrPlay không tìm thấy tệp cần thiết.` | `Đã chọn trình phát dự phòng nhưng không tìm thấy tệp.` | concise; drop added subject |
| `settings.playback_components.success_toast` | `Fallback engine installed.` | `Fallback engine installed.` | `Đã cài trình phát dự phòng.` | `Đã cài trình phát dự phòng.` | keep |
| `settings.playback_components.error_toast` | `Couldn't install the fallback engine. Please try again.` | `Couldn't install the fallback engine. Try again.` | `Không cài được trình phát dự phòng. Thử lại nhé.` | `Không cài được trình phát dự phòng. Thử lại.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.playback_components.error_generic` | `Couldn't install the fallback engine. Please try again. If it still fails, check the error log in Settings.` | `Couldn't install the fallback engine. Try again. If it still fails, check the error log in Settings.` | `Không cài được trình phát dự phòng. Thử lại; nếu vẫn gặp lỗi, hãy xem Nhật ký lỗi trong Cài đặt.` | `Không cài được trình phát dự phòng. Thử lại; nếu vẫn gặp lỗi, hãy xem Nhật ký lỗi trong Cài đặt.` | UX: drop 'please' from routine retry command |
| `settings.playback_components.error_already_in_progress` | `The installation is already running. Try again when it finishes.` | `The installation is already running. Try again when it finishes.` | `Trình phát dự phòng đang được cài đặt. Thử lại khi quá trình này hoàn tất nhé.` | `Trình phát dự phòng đang được cài đặt. Thử lại khi quá trình này hoàn tất.` | VI: drop colloquial 'nhé' |
| `settings.playback_components.error_asset_missing` | `This fallback build is no longer available. Update DrPlay to install it. You can keep using libmpv in the meantime.` | `This fallback build is no longer available. Update DrPlay to install it. You can keep using libmpv in the meantime.` | `Bản trình phát dự phòng này không còn được phát hành. Hãy cập nhật DrPlay để cài đặt; trong lúc đó, bạn vẫn có thể dùng libmpv.` | `Bản trình phát dự phòng này không còn khả dụng. Cập nhật DrPlay để cài đặt. Trong lúc đó, bạn vẫn có thể dùng libmpv.` | clean sentence flow |
| `settings.playback_components.error_checksum_mismatch` | `The downloaded file failed its integrity check and was discarded. Download it again.` | `The downloaded file failed its integrity check and was discarded. Download it again.` | `Tệp tải xuống không vượt qua bước kiểm tra toàn vẹn nên đã bị loại bỏ. Hãy tải lại.` | `Tệp tải xuống không vượt qua bước kiểm tra toàn vẹn nên đã bị loại bỏ. Hãy tải lại.` | keep |
| `settings.playback_components.error_size_mismatch` | `The download is incomplete or has changed. Please download it again.` | `The download is incomplete or has changed. Download it again.` | `Tệp tải xuống không đầy đủ hoặc đã bị thay đổi. Hãy tải lại.` | `Tệp tải xuống không đầy đủ hoặc đã bị thay đổi. Hãy tải lại.` | UX: drop 'please' from routine command |
| `settings.playback_components.error_network` | `Couldn't connect to the download server. Check your connection and try again.` | `Couldn't connect to the download server. Check your connection and try again.` | `Không kết nối được với máy chủ tải xuống. Kiểm tra mạng rồi thử lại nhé.` | `Không kết nối được với máy chủ tải xuống. Kiểm tra mạng rồi thử lại.` | VI: drop colloquial 'nhé' |
| `settings.playback_components.error_http_status` | `The download server rejected the request. Please try again in a moment.` | `The download server rejected the request. Try again in a moment.` | `Máy chủ tải xuống không chấp nhận yêu cầu. Thử lại sau ít phút nhé.` | `Máy chủ tải xuống không chấp nhận yêu cầu. Thử lại sau ít phút.` | UX: drop 'please' from routine retry command; VI: drop colloquial 'nhé' |
| `settings.playback_components.error_entry_missing` | `The downloaded archive doesn't contain the engine file. Download it again.` | `The downloaded archive doesn't contain the engine file. Download it again.` | `Tệp nén tải xuống không chứa trình phát cần thiết. Hãy tải lại.` | `Tệp nén tải xuống không chứa trình phát cần thiết. Hãy tải lại.` | keep |
| `settings.playback_components.error_unsafe_entry` | `The downloaded archive contains an unsafe file path, so it was rejected. Download it again.` | `The downloaded archive contains an unsafe file path, so it was rejected. Download it again.` | `Tệp nén chứa đường dẫn không an toàn nên DrPlay đã từ chối. Hãy tải lại.` | `Tệp nén chứa đường dẫn không an toàn nên DrPlay đã từ chối. Hãy tải lại.` | keep |
| `settings.playback_components.error_exe_too_small` | `The extracted engine file is too small to use. Download it again.` | `The extracted engine file is too small to use. Download it again.` | `Tệp trình phát sau khi giải nén quá nhỏ để sử dụng. Hãy tải lại.` | `Tệp trình phát sau khi giải nén quá nhỏ để sử dụng. Hãy tải lại.` | keep |
| `settings.playback_components.error_exe_too_large` | `The extracted engine file is unusually large, so it was rejected. Download it again.` | `The extracted engine file is unusually large, so it was rejected. Download it again.` | `Tệp trình phát sau khi giải nén có kích thước bất thường nên đã bị từ chối. Hãy tải lại.` | `Tệp trình phát sau khi giải nén có kích thước bất thường nên đã bị từ chối. Hãy tải lại.` | keep |
| `settings.playback_components.error_version_unreadable` | `The extracted file isn't a valid Windows executable. Download it again.` | `The extracted file isn't a valid Windows executable. Download it again.` | `Tệp sau khi giải nén không phải chương trình Windows hợp lệ. Hãy tải lại.` | `Tệp sau khi giải nén không phải chương trình Windows hợp lệ. Hãy tải lại.` | keep |
| `settings.playback_components.error_publish_failed` | `The engine passed verification but couldn't be installed. Close DrPlay and try again.` | `The engine passed verification but couldn't be installed. Close DrPlay and try again.` | `Trình phát đã được kiểm tra nhưng không thể cài vào vị trí cần thiết. Đóng DrPlay rồi thử lại nhé.` | `Trình phát đã được kiểm tra nhưng không thể cài vào vị trí cần thiết. Đóng DrPlay rồi thử lại.` | VI: drop colloquial 'nhé' |
| `settings.playback_components.error_archive_unreadable` | `Couldn't open the downloaded archive. Download it again.` | `Couldn't open the downloaded archive. Download it again.` | `Không mở được tệp nén đã tải xuống. Hãy tải lại.` | `Không mở được tệp nén đã tải xuống. Hãy tải lại.` | keep |
| `settings.playback_components.error_path_unavailable` | `DrPlay can't access its application data folder, so the fallback engine can't be installed on this device.` | `DrPlay can't access its application data folder, so the fallback engine can't be installed on this device.` | `DrPlay không truy cập được thư mục dữ liệu ứng dụng nên không thể cài trình phát dự phòng trên thiết bị này.` | `DrPlay không truy cập được thư mục dữ liệu ứng dụng nên không thể cài trình phát dự phòng trên thiết bị này.` | keep |
| `settings.playback_components.error_unsupported_platform` | `The fallback engine is available only on 64-bit Windows.` | `The fallback engine is available only on 64-bit Windows.` | `Trình phát dự phòng chỉ hỗ trợ Windows 64-bit.` | `Trình phát dự phòng chỉ hỗ trợ Windows 64-bit.` | keep |
| `settings.playback_components.status_not_installed` | `Not installed · optional` | `Not installed · optional` | `Chưa cài · tùy chọn` | `Chưa cài · tùy chọn` | keep |
| `settings.playback_components.status_installed` | `Installed` | `Installed` | `Đã cài` | `Đã cài` | keep |
| `error.title` | `Something went wrong` | `Something went wrong` | `Đã xảy ra lỗi` | `Đã xảy ra lỗi` | keep |
| `error.description` | `DrPlay ran into an unexpected problem. Reload the app to continue.` | `DrPlay ran into an unexpected problem. Reload the app to continue.` | `DrPlay vừa gặp sự cố ngoài dự kiến. Tải lại ứng dụng để tiếp tục.` | `DrPlay vừa gặp sự cố ngoài dự kiến. Tải lại ứng dụng để tiếp tục.` | keep |
| `error.reload` | `Reload` | `Reload` | `Tải lại` | `Tải lại` | keep |
| `loading` | `Loading…` | `Loading…` | `Đang tải…` | `Đang tải…` | keep |
| `recent.empty_title` | `Nothing played yet` | `Nothing played yet` | `Chưa nghe gì cả` | `Chưa nghe gì cả` | keep |
| `recent.empty_subtitle` | `Tracks you play will show up here.` | `Tracks you play will show up here.` | `Các bài bạn nghe sẽ hiện ở đây.` | `Các bài bạn nghe sẽ hiện ở đây.` | keep |
| `skip_segments.settings.mode_hint_auto` | `Segments are skipped the moment playback enters them.` | `Segments are skipped the moment playback enters them.` | `Đoạn được bỏ qua ngay khi phát tới.` | `Đoạn được bỏ qua ngay khi phát tới.` | keep |
| `skip_segments.settings.mode_hint_manual` | `A prompt appears; press Enter or click it to skip.` | `A prompt appears; press Enter or click it to skip.` | `Hiện nút nhắc; bấm Enter hoặc bấm nút để bỏ qua.` | `Lời nhắc sẽ hiện ra; nhấn Enter hoặc bấm vào đó để bỏ qua.` | 'nút nhắc' is unnatural for prompt |
| `skip_segments.settings.categories_hint` | `Turning a category off keeps its markers on the seek bar.` | `Turning a category off keeps its markers on the seek bar.` | `Tắt một loại vẫn giữ vạch màu trên thanh tua.` | `Tắt một loại vẫn giữ các vạch đánh dấu trên thanh tua.` | drop added 'màu' not in source |
| `skip_segments.chapter_scan.no_folders` | `Pick a library folder first.` | `Pick a library folder first.` | `Hãy chọn thư mục thư viện trước.` | `Hãy chọn thư mục thư viện trước.` | keep |
| `skip_segments.chapter_scan.scanning` | `Scanning...` | `Scanning…` | `Đang quét...` | `Đang quét…` | unify ellipsis character |
| `skip_segments.chapter_scan.result_reused_one` | `{{count}} already scanned` | `{{count}} already scanned` | `{{count}} đã quét trước đó` | `{{count}} đã quét trước đó` | keep |
| `skip_segments.chapter_scan.result_reused_other` | `{{count}} already scanned` | `{{count}} already scanned` | `{{count}} đã quét trước đó` | `{{count}} đã quét trước đó` | keep |
| `skip_segments.chapter_scan.result_fetched_one` | `{{count}} new` | `{{count}} new` | `{{count}} tệp mới` | `{{count}} tệp mới` | keep |
| `skip_segments.chapter_scan.result_fetched_other` | `{{count}} new` | `{{count}} new` | `{{count}} tệp mới` | `{{count}} tệp mới` | keep |
| `skip_segments.chapter_scan.result_changed_one` | `{{count}} changed` | `{{count}} changed` | `{{count}} tệp đã đổi` | `{{count}} tệp đã đổi` | keep |
| `skip_segments.chapter_scan.result_changed_other` | `{{count}} changed` | `{{count}} changed` | `{{count}} tệp đã đổi` | `{{count}} tệp đã đổi` | keep |
| `skip_segments.chapter_scan.result_removed_one` | `{{count}} removed` | `{{count}} removed` | `{{count}} tệp đã xoá` | `{{count}} tệp đã xóa` | VI: spelling consistency (xóa) |
| `skip_segments.chapter_scan.result_removed_other` | `{{count}} removed` | `{{count}} removed` | `{{count}} tệp đã xoá` | `{{count}} tệp đã xóa` | VI: spelling consistency (xóa) |
| `skip_segments.chapter_scan.result_failed_one` | `{{count}} failed` | `{{count}} failed` | `{{count}} tệp lỗi` | `{{count}} tệp lỗi` | keep |
| `skip_segments.chapter_scan.result_failed_other` | `{{count}} failed` | `{{count}} failed` | `{{count}} tệp lỗi` | `{{count}} tệp lỗi` | keep |
| `skip_segments.chapter_scan.result_empty` | `Nothing to scan in this folder.` | `Nothing to scan in this folder.` | `Thư mục này không có gì để quét.` | `Thư mục này không có gì để quét.` | keep |
| `skip_segments.chapter_scan.cancelled` | `Stopped` | `Stopped` | `Đã dừng` | `Đã dừng` | keep |
| `skip_segments.chapter_scan.list_failed` | `Couldn't list that folder. Try again.` | `Couldn't list that folder. Try again.` | `Không đọc được thư mục này. Thử lại nhé.` | `Không đọc được thư mục này. Thử lại.` | VI: drop colloquial 'nhé' |
| `skip_segments.chapter_scan.error_no_account` | `Sign in again to scan chapters.` | `Sign in again to scan chapters.` | `Đăng nhập lại để quét chương.` | `Đăng nhập lại để quét chương.` | keep |
| `skip_segments.chapter_scan.error_no_token` | `Your session expired. Sign in again to scan.` | `Your session expired. Sign in again to scan.` | `Phiên đăng nhập đã hết hạn. Đăng nhập lại để quét.` | `Phiên đăng nhập đã hết hạn. Đăng nhập lại để quét.` | keep |
| `skip_segments.chapter_scan.error_unknown` | `The scan couldn't finish. Try again.` | `The scan couldn't finish. Try again.` | `Không quét xong được. Thử lại nhé.` | `Không quét xong được. Thử lại.` | VI: drop colloquial 'nhé' |
| `skip_segments.prompt.key` | `Enter` | `Enter` | `Enter` | `Enter` | keep |
| `skip_segments.prompt.dismiss` | `Dismiss` | `Dismiss` | `Bỏ qua thông báo` | `Bỏ qua thông báo` | keep |
| `skip_segments.prompt.skip` | `Skip this segment` | `Skip this segment` | `Bỏ qua đoạn này` | `Bỏ qua đoạn này` | keep |
| `skip_segments.prompt.fallback` | `Skip segment` | `Skip segment` | `Bỏ qua đoạn` | `Bỏ qua đoạn` | keep |
| `skip_segments.dialog.title` | `Skip segments` | `Skip segments` | `Đoạn bỏ qua` | `Đoạn bỏ qua` | keep |
| `skip_segments.dialog.scope_file` | `Applies to {{name}}` | `Applies to {{name}}` | `Áp dụng cho {{name}}` | `Áp dụng cho {{name}}` | keep |
| `skip_segments.dialog.scope_folder` | `Applies to {{name}} and its subfolders` | `Applies to {{name}} and its subfolders` | `Áp dụng cho {{name}} và thư mục con` | `Áp dụng cho {{name}} và thư mục con` | keep |
| `skip_segments.dialog.empty` | `No segments yet.` | `No segments yet.` | `Chưa có đoạn nào.` | `Chưa có đoạn nào.` | keep |
| `skip_segments.dialog.add` | `Add segment` | `Add segment` | `Thêm đoạn` | `Thêm đoạn` | keep |
| `skip_segments.dialog.edit` | `Edit segment` | `Edit segment` | `Sửa đoạn` | `Sửa đoạn` | keep |
| `skip_segments.dialog.start` | `Start` | `Start` | `Bắt đầu` | `Bắt đầu` | keep |
| `skip_segments.dialog.end` | `End` | `End` | `Kết thúc` | `Kết thúc` | keep |
| `skip_segments.dialog.category` | `Category` | `Category` | `Loại` | `Loại` | keep |
| `skip_segments.dialog.label` | `Label (optional)` | `Label (optional)` | `Nhãn (không bắt buộc)` | `Nhãn (không bắt buộc)` | keep |
| `skip_segments.dialog.use_current` | `Use current position` | `Use current position` | `Lấy mốc hiện tại` | `Lấy mốc hiện tại` | keep |
| `skip_segments.dialog.save` | `Save` | `Save` | `Lưu` | `Lưu` | keep |
| `skip_segments.dialog.cancel` | `Cancel` | `Cancel` | `Huỷ` | `Hủy` | VI: spelling consistency (Hủy) |
| `skip_segments.dialog.delete_title` | `Delete this segment?` | `Delete this segment?` | `Xoá đoạn này?` | `Xóa đoạn này?` | spelling consistency (Xóa) |
| `skip_segments.dialog.delete_body` | `It will be removed on every device.` | `It will be removed on every device.` | `Đoạn này sẽ bị xoá trên mọi thiết bị.` | `Đoạn này sẽ bị xóa trên mọi thiết bị.` | spelling consistency (xóa) |
| `skip_segments.dialog.saved` | `Segment saved.` | `Segment saved.` | `Đã lưu đoạn.` | `Đã lưu đoạn.` | keep |
| `skip_segments.dialog.enabled` | `Enabled` | `Enabled` | `Bật` | `Bật` | keep |
| `skip_segments.dialog.suppressed_by_chapter` | `File chapters used` | `File chapters used` | `Dùng chương của tệp` | `Dùng chương của tệp` | keep |
| `skip_segments.error.invalid_time` | `Enter a time like 1:23.` | `Enter a time like 1:23.` | `Nhập thời gian dạng 1:23.` | `Nhập thời gian dạng 1:23.` | keep |
| `skip_segments.error.non_finite` | `Enter a valid time.` | `Enter a valid time.` | `Nhập thời gian hợp lệ.` | `Nhập thời gian hợp lệ.` | keep |
| `skip_segments.error.negative_start` | `The start cannot be before 0:00.` | `The start can't be before 0:00.` | `Điểm bắt đầu không thể trước 0:00.` | `Điểm bắt đầu không thể trước 0:00.` | contraction consistency |
| `skip_segments.error.end_not_after_start` | `The end must be after the start.` | `The end must be after the start.` | `Điểm kết thúc phải sau điểm bắt đầu.` | `Điểm kết thúc phải sau điểm bắt đầu.` | keep |
| `skip_segments.error.too_short` | `The segment is too short to be useful.` | `The segment is too short to be useful.` | `Đoạn quá ngắn để có tác dụng.` | `Đoạn quá ngắn để có tác dụng.` | keep |
| `skip_segments.error.overlap` | `This range overlaps another segment.` | `This range overlaps another segment.` | `Khoảng này chồng lên một đoạn khác.` | `Khoảng này chồng lên một đoạn khác.` | keep |
| `skip_segments.error.beyond_duration` | `This range goes past the end of the track.` | `This range goes past the end of the track.` | `Khoảng này vượt quá cuối bài.` | `Khoảng này vượt quá cuối bài.` | keep |
| `skip_segments.error.no_account` | `Sign in again to save segments.` | `Sign in again to save segments.` | `Hãy đăng nhập lại để lưu đoạn.` | `Hãy đăng nhập lại để lưu đoạn.` | keep |
| `skip_segments.error.persistence` | `Could not save the segment. Try again.` | `Couldn't save the segment. Try again.` | `Không lưu được đoạn. Hãy thử lại.` | `Không lưu được đoạn. Hãy thử lại.` | contraction consistency |
| `shortcuts.reset_all_title` | `Reset all shortcuts?` | `Reset all shortcuts?` | `Đặt lại tất cả phím tắt?` | `Đặt lại tất cả phím tắt?` | keep |
| `shortcuts.reset_all_body` | `Every command goes back to its default shortcut.` | `Every command goes back to its default shortcut.` | `Mọi lệnh trở về phím tắt mặc định.` | `Mọi lệnh trở về phím tắt mặc định.` | keep |
| `shortcuts.reset_all_done` | `Shortcuts reset.` | `Shortcuts reset.` | `Đã đặt lại phím tắt.` | `Đã đặt lại phím tắt.` | keep |
| `shortcuts.saved_not_persisted` | `Saved for this session, but it could not be written to disk.` | `Saved for this session, but it couldn't be written to disk.` | `Đã áp dụng cho phiên này nhưng không ghi được xuống đĩa.` | `Đã áp dụng cho phiên này nhưng không ghi được xuống đĩa.` | contraction consistency |
| `shortcuts.rejected.reserved` | `That key is reserved by the app.` | `That key is reserved by the app.` | `Tổ hợp này do ứng dụng giữ.` | `Tổ hợp này do ứng dụng giữ riêng.` | natural phrasing |
| `shortcuts.rejected.conflict` | `Already used by {{command}}.` | `Already used by {{command}}.` | `Đã dùng cho {{command}}.` | `Đã dùng cho {{command}}.` | keep |
| `shortcuts.rejected.locked` | `This shortcut cannot be changed.` | `This shortcut can't be changed.` | `Không thể đổi tổ hợp này.` | `Không thể đổi tổ hợp này.` | contraction consistency |
| `shortcuts.rejected.cannot_remove_last` | `A command needs at least one shortcut.` | `A command needs at least one shortcut.` | `Mỗi lệnh cần ít nhất một tổ hợp.` | `Mỗi lệnh cần ít nhất một tổ hợp.` | keep |
| `shortcuts.rejected.too_many_keys` | `At most 3 keys.` | `At most 3 keys.` | `Tối đa 3 phím.` | `Tối đa 3 phím.` | keep |
| `shortcuts.rejected.too_many_slots` | `At most 3 shortcuts per command.` | `At most 3 shortcuts per command.` | `Tối đa 3 tổ hợp mỗi lệnh.` | `Tối đa 3 tổ hợp mỗi lệnh.` | keep |
| `shortcuts.rejected.invalid_shape` | `That is not a usable shortcut.` | `That shortcut can't be used.` | `Tổ hợp không dùng được.` | `Tổ hợp không dùng được.` | simpler; actionable |
| `shortcuts.rejected.invalid_slot` | `That shortcut does not exist.` | `That shortcut doesn't exist.` | `Tổ hợp không tồn tại.` | `Tổ hợp không tồn tại.` | contraction consistency |
| `shortcuts.rejected.duplicate` | `That shortcut is already on this command.` | `That shortcut is already on this command.` | `Tổ hợp này đã có trên lệnh.` | `Tổ hợp này đã có trên lệnh.` | keep |
| `shortcuts.rejected.unknown_command` | `Unknown command.` | `Unknown command.` | `Lệnh không xác định.` | `Lệnh không xác định.` | keep |
| `shortcuts.reserved.app_reload` | `Reloading the app is a built-in shortcut.` | `Reloading the app is a built-in shortcut.` | `Tải lại ứng dụng là phím tắt có sẵn.` | `Tải lại ứng dụng là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.devtools` | `Developer tools are a built-in shortcut.` | `Developer tools are a built-in shortcut.` | `Công cụ nhà phát triển là phím tắt có sẵn.` | `Công cụ nhà phát triển là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.view_source` | `Viewing source is a built-in shortcut.` | `Viewing source is a built-in shortcut.` | `Xem mã nguồn là phím tắt có sẵn.` | `Xem mã nguồn là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.overlay_close` | `Closing with Escape is a built-in shortcut.` | `Closing with Escape is a built-in shortcut.` | `Đóng bằng Escape là phím tắt có sẵn.` | `Đóng bằng Escape là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.focus_traversal` | `Tab moves focus between controls.` | `Tab moves focus between controls.` | `Phím Tab di chuyển giữa các điều khiển.` | `Phím Tab di chuyển giữa các điều khiển.` | keep |
| `shortcuts.reserved.search_focus` | `Opening search is a built-in shortcut.` | `Opening search is a built-in shortcut.` | `Mở tìm kiếm là phím tắt có sẵn.` | `Mở tìm kiếm là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.search_scope` | `Switching search scope is a built-in shortcut.` | `Switching search scope is a built-in shortcut.` | `Đổi phạm vi tìm kiếm là phím tắt có sẵn.` | `Đổi phạm vi tìm kiếm là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.navigate_back` | `Going back a folder is a built-in shortcut.` | `Going back a folder is a built-in shortcut.` | `Lùi lại một thư mục là phím tắt có sẵn.` | `Lùi lại một thư mục là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.select_all` | `Selecting all items is a built-in shortcut.` | `Selecting all items is a built-in shortcut.` | `Chọn tất cả mục là phím tắt có sẵn.` | `Chọn tất cả mục là phím tắt có sẵn.` | keep |
| `shortcuts.reserved.debug_panel` | `The debug panel is a built-in shortcut.` | `The debug panel is a built-in shortcut.` | `Bảng gỡ lỗi là phím tắt có sẵn.` | `Bảng gỡ lỗi là phím tắt có sẵn.` | keep |
| `upload.title_uploading` | `Uploading…` | `Uploading…` | `Đang tải lên…` | `Đang tải lên…` | keep |
| `upload.title_done_one` | `Uploaded {{done}} of {{count}} file` | `Uploaded {{done}} of {{count}} file` | `Đã tải lên {{done}} trên {{count}} tệp` | `Đã tải lên {{done}} trên {{count}} tệp` | keep |
| `upload.title_done_other` | `Uploaded {{done}} of {{count}} files` | `Uploaded {{done}} of {{count}} files` | `Đã tải lên {{done}} trên {{count}} tệp` | `Đã tải lên {{done}} trên {{count}} tệp` | keep |
| `upload.title_done_skipped_one` | `Uploaded {{done}} of {{count}} file · {{skipped}} skipped` | `Uploaded {{done}} of {{count}} file · {{skipped}} skipped` | `Đã tải lên {{done}} trên {{count}} tệp · {{skipped}} bỏ qua` | `Đã tải lên {{done}} trên {{count}} tệp · {{skipped}} bỏ qua` | keep |
| `upload.title_done_skipped_other` | `Uploaded {{done}} of {{count}} files · {{skipped}} skipped` | `Uploaded {{done}} of {{count}} files · {{skipped}} skipped` | `Đã tải lên {{done}} trên {{count}} tệp · {{skipped}} bỏ qua` | `Đã tải lên {{done}} trên {{count}} tệp · {{skipped}} bỏ qua` | keep |
| `upload.title_partial` | `Uploaded {{done}} of {{total}} files, {{failed}} failed` | `Uploaded {{done}} of {{total}} files, {{failed}} failed` | `Đã tải lên {{done}} trên {{total}} tệp, {{failed}} tệp lỗi` | `Đã tải lên {{done}} trên {{total}} tệp, {{failed}} tệp lỗi` | keep |
| `upload.title_partial_skipped_one` | `Uploaded {{done}} of {{count}} file, {{failed}} failed · {{skipped}} skipped` | `Uploaded {{done}} of {{count}} file, {{failed}} failed · {{skipped}} skipped` | `Đã tải lên {{done}} trên {{count}} tệp, {{failed}} tệp lỗi · {{skipped}} bỏ qua` | `Đã tải lên {{done}} trên {{count}} tệp, {{failed}} tệp lỗi · {{skipped}} bỏ qua` | keep |
| `upload.title_partial_skipped_other` | `Uploaded {{done}} of {{count}} files, {{failed}} failed · {{skipped}} skipped` | `Uploaded {{done}} of {{count}} files, {{failed}} failed · {{skipped}} skipped` | `Đã tải lên {{done}} trên {{count}} tệp, {{failed}} tệp lỗi · {{skipped}} bỏ qua` | `Đã tải lên {{done}} trên {{count}} tệp, {{failed}} tệp lỗi · {{skipped}} bỏ qua` | keep |
| `upload.summary_done_one` | `Uploaded {{count}} file` | `Uploaded {{count}} file` | `Đã tải lên {{count}} tệp` | `Đã tải lên {{count}} tệp` | keep |
| `upload.summary_done_other` | `Uploaded {{count}} files` | `Uploaded {{count}} files` | `Đã tải lên {{count}} tệp` | `Đã tải lên {{count}} tệp` | keep |
| `upload.summary_done_skipped_one` | `Uploaded {{count}} file · {{skipped}} skipped` | `Uploaded {{count}} file · {{skipped}} skipped` | `Đã tải lên {{count}} tệp · {{skipped}} bỏ qua` | `Đã tải lên {{count}} tệp · {{skipped}} bỏ qua` | keep |
| `upload.summary_done_skipped_other` | `Uploaded {{count}} files · {{skipped}} skipped` | `Uploaded {{count}} files · {{skipped}} skipped` | `Đã tải lên {{count}} tệp · {{skipped}} bỏ qua` | `Đã tải lên {{count}} tệp · {{skipped}} bỏ qua` | keep |
| `upload.summary_partial_one` | `Uploaded {{done}} of {{count}} file · {{failed}} failed` | `Uploaded {{done}} of {{count}} file · {{failed}} failed` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi` | keep |
| `upload.summary_partial_other` | `Uploaded {{done}} of {{count}} files · {{failed}} failed` | `Uploaded {{done}} of {{count}} files · {{failed}} failed` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi` | keep |
| `upload.summary_partial_skipped_one` | `Uploaded {{done}} of {{count}} file · {{failed}} failed · {{skipped}} skipped` | `Uploaded {{done}} of {{count}} file · {{failed}} failed · {{skipped}} skipped` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi · {{skipped}} bỏ qua` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi · {{skipped}} bỏ qua` | keep |
| `upload.summary_partial_skipped_other` | `Uploaded {{done}} of {{count}} files · {{failed}} failed · {{skipped}} skipped` | `Uploaded {{done}} of {{count}} files · {{failed}} failed · {{skipped}} skipped` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi · {{skipped}} bỏ qua` | `Đã tải lên {{done}} trên {{count}} tệp · {{failed}} lỗi · {{skipped}} bỏ qua` | keep |
| `upload.group_failed_one` | `{{count}} failed` | `{{count}} failed` | `{{count}} lỗi` | `{{count}} lỗi` | keep |
| `upload.group_failed_other` | `{{count}} failed` | `{{count}} failed` | `{{count}} lỗi` | `{{count}} lỗi` | keep |
| `upload.group_skipped_one` | `{{count}} skipped` | `{{count}} skipped` | `{{count}} bỏ qua` | `{{count}} bỏ qua` | keep |
| `upload.group_skipped_other` | `{{count}} skipped` | `{{count}} skipped` | `{{count}} bỏ qua` | `{{count}} bỏ qua` | keep |
| `upload.cancel_all_confirm` | `Click again to cancel` | `Click again to cancel` | `Bấm lần nữa để huỷ` | `Bấm lần nữa để hủy` | spelling consistency (hủy) |
| `upload.menu_progress_detail` | `{{active}} uploading · {{failed}} failed` | `{{active}} uploading · {{failed}} failed` | `{{active}} đang tải · {{failed}} lỗi` | `{{active}} đang tải · {{failed}} lỗi` | keep |
| `upload.drop_hint` | `Drop files here to upload them` | `Drop files here to upload` | `Thả tệp vào đây để tải lên` | `Thả tệp vào đây để tải lên` | drop redundant 'them' |
| `upload.folder_queued_one` | `Added {{count}} file from the folder` | `Added {{count}} file from the folder` | `Đã thêm {{count}} tệp từ thư mục` | `Đã thêm {{count}} tệp từ thư mục` | keep |
| `upload.folder_queued_other` | `Added {{count}} files from the folder` | `Added {{count}} files from the folder` | `Đã thêm {{count}} tệp từ thư mục` | `Đã thêm {{count}} tệp từ thư mục` | keep |
| `upload.folder_empty` | `That folder has no files that can be uploaded` | `That folder has no files that can be uploaded` | `Thư mục không có tệp nào tải được` | `Thư mục không có tệp nào tải được` | keep |
| `upload.folder_skipped_one` | `Skipped {{count}} unsupported item` | `Skipped {{count}} unsupported item` | `Bỏ qua {{count}} mục không hỗ trợ` | `Bỏ qua {{count}} mục không hỗ trợ` | keep |
| `upload.folder_skipped_other` | `Skipped {{count}} unsupported items` | `Skipped {{count}} unsupported items` | `Bỏ qua {{count}} mục không hỗ trợ` | `Bỏ qua {{count}} mục không hỗ trợ` | keep |
| `upload.folder_truncated` | `The folder is too large, so only part of it was scanned` | `The folder is too large, so only part of it was scanned` | `Thư mục quá lớn, chỉ quét một phần` | `Thư mục quá lớn, chỉ quét một phần` | keep |
| `upload.folder_scan_failed` | `That folder couldn't be read` | `That folder couldn't be read` | `Không đọc được thư mục này` | `Không đọc được thư mục này` | keep |
| `upload.queue_empty` | `Nothing is uploading.` | `Nothing is uploading.` | `Chưa có tệp nào đang tải lên.` | `Chưa có tệp nào đang tải lên.` | keep |
| `upload.skipped_title` | `Skipped files` | `Skipped files` | `Tệp bị bỏ qua` | `Tệp bị bỏ qua` | keep |
| `upload.conflict.title` | `Duplicate names found` | `Duplicate names found` | `Phát hiện file trùng tên` | `Phát hiện tệp trùng tên` | VI: unify term 'tệp' |
| `upload.conflict.count_one` | `{{count}} file name conflict in this batch` | `{{count}} file name conflict in this batch` | `{{count}} file trùng tên trong đợt này` | `{{count}} tệp trùng tên trong đợt này` | VI: unify term 'tệp' |
| `upload.conflict.count_other` | `{{count}} file name conflicts in this batch` | `{{count}} file name conflicts in this batch` | `{{count}} file trùng tên trong đợt này` | `{{count}} tệp trùng tên trong đợt này` | VI: unify term 'tệp' |
| `upload.conflict.remaining_one` | `{{count}} file left to decide` | `{{count}} file left to decide` | `Còn {{count}} file cần quyết định` | `Còn {{count}} tệp cần quyết định` | VI: unify term 'tệp' |
| `upload.conflict.remaining_other` | `{{count}} files left to decide` | `{{count}} files left to decide` | `Còn {{count}} file cần quyết định` | `Còn {{count}} tệp cần quyết định` | VI: unify term 'tệp' |
| `upload.conflict.current_label` | `File being uploaded` | `File being uploaded` | `File đang tải lên` | `Tệp đang tải lên` | VI: unify term 'Tệp' |
| `upload.conflict.existing_label` | `Already on Drive` | `Already on Drive` | `Đã có trên Drive` | `Đã có trên Drive` | keep |
| `upload.conflict.identical` | `Identical content — this file is already on Drive` | `Identical content. This file is already on Drive.` | `Nội dung giống hệt — file này đã có trên Drive` | `Nội dung giống hệt. Tệp này đã có trên Drive.` | replace em dash with sentence break; unify term 'tệp'; plain sentence |
| `upload.conflict.apply_all` | `Apply to all conflicting files in this batch` | `Apply to all conflicting files in this batch` | `Áp dụng cho tất cả file trùng trong đợt này` | `Áp dụng cho tất cả tệp trùng trong đợt này` | VI: unify term 'tệp' |
| `upload.conflict.skip_label` | `Skip` | `Skip` | `Bỏ qua` | `Bỏ qua` | keep |
| `upload.conflict.skip_desc` | `Don't upload this file; the existing file on Drive stays unchanged` | `Don't upload this file; the existing file on Drive stays unchanged` | `Không tải file này lên; file đã có trên Drive giữ nguyên` | `Không tải tệp này lên; tệp đã có trên Drive giữ nguyên` | VI: unify term 'tệp' |
| `upload.conflict.replace_label` | `Replace` | `Replace` | `Thay thế` | `Thay thế` | keep |
| `upload.conflict.replace_desc` | `Overwrite the existing file, keeping its ID and links` | `Overwrite the existing file, keeping its ID and links` | `Ghi đè file đã có, giữ nguyên ID và liên kết` | `Ghi đè tệp đã có, giữ nguyên ID và liên kết` | VI: unify term 'tệp' |
| `upload.conflict.keep_both_label` | `Keep both` | `Keep both` | `Giữ cả hai` | `Giữ cả hai` | keep |
| `upload.conflict.keep_both_desc` | `Upload as a new copy with (1), (2)… added to the name` | `Upload as a new copy with (1), (2)… added to the name` | `Tải lên thành bản mới, thêm hậu tố (1), (2)… vào tên` | `Tải lên thành bản mới, thêm hậu tố (1), (2)… vào tên` | keep |
| `upload.status.queued` | `Waiting` | `Waiting` | `Đang chờ` | `Đang chờ` | keep |
| `upload.status.uploading` | `Uploading` | `Uploading` | `Đang tải lên` | `Đang tải lên` | keep |
| `upload.status.paused` | `Paused` | `Paused` | `Tạm dừng` | `Tạm dừng` | keep |
| `upload.status.succeeded` | `Uploaded` | `Uploaded` | `Đã tải lên` | `Đã tải lên` | keep |
| `upload.status.failed` | `Failed` | `Failed` | `Thất bại` | `Thất bại` | keep |
| `upload.status.cancelled` | `Cancelled` | `Cancelled` | `Đã huỷ` | `Đã hủy` | spelling consistency (hủy) |
| `upload.status.skipped` | `Skipped` | `Skipped` | `Đã bỏ qua` | `Đã bỏ qua` | keep |
| `upload.status.finalizing` | `Finishing` | `Finishing` | `Đang hoàn tất` | `Đang hoàn tất` | keep |
| `upload.errors.cancelled` | `Upload cancelled.` | `Upload cancelled.` | `Đã huỷ tải lên.` | `Đã hủy tải lên.` | spelling consistency (hủy) |
| `upload.errors.paused` | `Upload paused.` | `Upload paused.` | `Đã tạm dừng tải lên.` | `Đã tạm dừng tải lên.` | keep |
| `upload.errors.session_expired` | `The upload session expired. Start the upload again.` | `The upload session expired. Start the upload again.` | `Phiên tải lên đã hết hạn. Hãy tải lên lại từ đầu.` | `Phiên tải lên đã hết hạn. Hãy tải lên lại từ đầu.` | keep |
| `upload.errors.too_large` | `This file is larger than Google Drive's 5 TB limit.` | `This file is larger than Google Drive's 5 TB limit.` | `Tệp vượt quá giới hạn 5 TB của Google Drive.` | `Tệp vượt quá giới hạn 5 TB của Google Drive.` | keep |
| `upload.errors.empty_file` | `An empty file can't be uploaded.` | `An empty file can't be uploaded.` | `Không thể tải lên tệp rỗng.` | `Không thể tải lên tệp rỗng.` | keep |
| `upload.errors.auth` | `Your Google sign-in expired. Please sign in again.` | `Your Google sign-in expired. Sign in again.` | `Phiên đăng nhập Google đã hết hạn. Hãy đăng nhập lại.` | `Phiên đăng nhập Google đã hết hạn. Hãy đăng nhập lại.` | UX: drop 'please' from routine sign-in command |
| `upload.errors.rate_limited` | `Google Drive is asking us to slow down. Try again in a moment.` | `Google Drive is temporarily limiting uploads. Try again in a moment.` | `Google Drive đang yêu cầu chậm lại. Hãy thử lại sau giây lát.` | `Google Drive đang tạm thời giới hạn tải lên. Thử lại sau giây lát.` | avoid anthropomorphic 'asking us to slow down'; avoid anthropomorphic 'yêu cầu chậm lại' |
| `upload.errors.network` | `The connection dropped. Check your network and try again.` | `The connection dropped. Check your network and try again.` | `Kết nối bị ngắt. Hãy kiểm tra mạng rồi thử lại.` | `Kết nối bị ngắt. Hãy kiểm tra mạng rồi thử lại.` | keep |
| `upload.errors.server` | `Google Drive returned an error. Try again in a moment.` | `Google Drive returned an error. Try again in a moment.` | `Google Drive trả về lỗi. Hãy thử lại sau giây lát.` | `Google Drive trả về lỗi. Hãy thử lại sau giây lát.` | keep |
| `upload.errors.io` | `The file couldn't be read. Check that it still exists, then try again.` | `The file couldn't be read. Check that it still exists, then try again.` | `Không đọc được tệp. Hãy kiểm tra tệp còn tồn tại rồi thử lại.` | `Không đọc được tệp. Hãy kiểm tra tệp còn tồn tại rồi thử lại.` | keep |
| `upload.errors.invalid_response` | `Google Drive sent an unexpected answer. Try again.` | `Google Drive returned an unexpected response. Try again.` | `Google Drive trả về phản hồi không mong đợi. Hãy thử lại.` | `Google Drive trả về phản hồi không mong đợi. Thử lại.` | precise wording; consistent retry wording |
| `upload.errors.verification_failed` | `The copied file failed verification. Try again.` | `The copied file failed verification. Try again.` | `Tệp sao chép không vượt qua kiểm tra. Hãy thử lại.` | `Tệp sao chép không vượt qua kiểm tra. Hãy thử lại.` | keep |
| `upload.errors.already_in_progress` | `This file is already uploading.` | `This file is already uploading.` | `Tệp này đang được tải lên.` | `Tệp này đang được tải lên.` | keep |
| `upload.errors.unknown` | `The upload failed. Please try again.` | `The upload failed. Try again.` | `Tải lên thất bại. Hãy thử lại.` | `Tải lên thất bại. Thử lại.` | UX: drop 'please' from routine retry command; concise retry wording |
| `audio_editor_dashboard.folder_error.path_not_found` | `Path not found` | `Path not found` | `Đường dẫn không tồn tại` | `Đường dẫn không tồn tại` | keep |
| `audio_editor_dashboard.folder_error.ambiguous` | `Multiple folders share this name` | `Multiple folders share this name` | `Có nhiều folder trùng tên` | `Có nhiều thư mục trùng tên` | unify term 'thư mục' |
| `audio_editor_dashboard.folder_error.id_not_found` | `Folder ID not found or you don't have access` | `Folder ID not found or you don't have access` | `Folder ID không tồn tại/không có quyền` | `Không tìm thấy ID thư mục hoặc bạn không có quyền` | unify term 'thư mục'; match EN |
| `audio_editor_dashboard.folder_error.not_folder` | `Not a folder` | `Not a folder` | `Không phải folder` | `Không phải thư mục` | unify term 'thư mục' |
| `audio_editor_dashboard.folder_error.trashed` | `Folder has been deleted` | `Folder has been deleted` | `Folder đã bị xoá` | `Thư mục đã bị xóa` | unify term 'thư mục' + spelling |
| `audio_editor_dashboard.folder_error.permission` | `You don't have permission to access this folder` | `You don't have permission to access this folder` | `Không có quyền truy cập thư mục này` | `Bạn không có quyền truy cập thư mục này` | match EN; explicit subject |
| `audio_editor_dashboard.folder_error.network` | `Couldn't check the folder. Try again.` | `Couldn't check the folder. Try again.` | `Không kiểm tra được, thử lại` | `Không kiểm tra được thư mục. Thử lại.` | add object; sentence punctuation |
| `audio_editor_dashboard.folder_error.unauthenticated` | `Not signed in to Google Drive` | `Not signed in to Google Drive` | `Chưa đăng nhập Google Drive` | `Chưa đăng nhập Google Drive` | keep |
| `audio_editor_dashboard.scan_sign_in_required` | `Sign in to Google Drive to scan episode folders` | `Sign in to Google Drive to scan episode folders` | `Đăng nhập Google Drive để quét thư mục tập` | `Đăng nhập Google Drive để quét thư mục tập` | keep |
| `audio_editor_dashboard.scan_failed` | `Couldn't scan episode folders` | `Couldn't scan episode folders` | `Không quét được thư mục tập` | `Không quét được thư mục tập` | keep |
| `audio_editor_dashboard.issue.missing_source` | `Missing source` | `Missing source` | `Thiếu bản gốc` | `Thiếu bản gốc` | keep |
| `audio_editor_dashboard.issue.missing_dub` | `Missing dub` | `Missing dub` | `Thiếu bản dub` | `Thiếu bản dub` | keep |
| `audio_editor_dashboard.issue.duplicate_source` | `Duplicate source` | `Duplicate source` | `Trùng bản gốc` | `Trùng bản gốc` | keep |
| `audio_editor_dashboard.issue.duplicate_dub` | `Duplicate dub` | `Duplicate dub` | `Trùng bản dub` | `Trùng bản dub` | keep |
| `audio_editor_dashboard.duration_loading` | `Loading duration` | `Loading duration` | `Đang tải thời lượng` | `Đang tải thời lượng` | keep |
| `audio_editor_dashboard.duration_loading_title` | `Loading duration…` | `Loading duration…` | `Đang tải thời lượng…` | `Đang tải thời lượng…` | keep |
| `audio_editor_dashboard.duration_unavailable` | `No duration` | `No duration` | `Không có thời lượng` | `Không có thời lượng` | keep |
| `audio_editor_dashboard.duration_unavailable_title` | `No trustworthy duration metadata` | `No trustworthy duration metadata` | `Không có thời lượng đáng tin cậy` | `Không có dữ liệu thời lượng đáng tin cậy` | preserve 'metadata' meaning |
| `audio_editor_dashboard.duration_error` | `Error` | `Duration error` | `Lỗi` | `Lỗi thời lượng` | replace generic 'Error' with specific status (Apple alert guidance); replace generic 'Lỗi' with specific status |
| `audio_editor_dashboard.duration_error_title` | `Could not load duration metadata` | `Couldn't load duration metadata` | `Không tải được thời lượng` | `Không tải được dữ liệu thời lượng` | contraction consistency; preserve 'metadata' meaning |
| `sync_restore.title` | `Sync data found` | `Sync data found` | `Tìm thấy dữ liệu đồng bộ` | `Tìm thấy dữ liệu đồng bộ` | keep |
| `sync_restore.body` | `Signed in as {{email}}. Last sync: {{time}}. Sync covers settings, watch history & positions, favorites & playlists. Sync: turns sync on and merges the cloud data into this device; the cloud copy is kept. Later: starts fresh on this device; the cloud copy stays and you can turn sync on in Settings anytime.` | `Signed in as {{email}}. Last sync: {{time}}. Sync covers settings, watch history & positions, favorites & playlists. Sync: turns sync on and merges the cloud data into this device; the cloud copy is kept. Later: starts fresh on this device; the cloud copy stays and you can turn sync on in Settings anytime.` | `Đang đăng nhập: {{email}}. Lần đồng bộ gần nhất: {{time}}. Dữ liệu gồm: cài đặt, lịch sử xem & vị trí, yêu thích & playlist. Đồng bộ: bật đồng bộ và gộp dữ liệu cloud vào máy này; dữ liệu trên cloud không bị xóa. Để sau: bắt đầu mới trên máy này; dữ liệu cloud vẫn còn nguyên và bạn có thể bật đồng bộ trong Cài đặt bất cứ lúc nào.` | `Đang đăng nhập: {{email}}. Lần đồng bộ gần nhất: {{time}}. Dữ liệu gồm: cài đặt, lịch sử xem & vị trí, yêu thích & playlist. Đồng bộ: bật đồng bộ và gộp dữ liệu cloud vào máy này; dữ liệu trên cloud không bị xóa. Để sau: bắt đầu mới trên máy này; dữ liệu cloud vẫn còn nguyên và bạn có thể bật đồng bộ trong Cài đặt bất cứ lúc nào.` | keep — already clear; v1 rewrite was longer and less natural |
| `sync_restore.confirm` | `Sync this data` | `Sync this data` | `Đồng bộ dữ liệu này` | `Đồng bộ dữ liệu này` | keep |
| `sync_restore.later` | `Later` | `Later` | `Để sau` | `Để sau` | keep |
| `sync_restore.unknown_time` | `Unknown` | `Unknown` | `Chưa rõ` | `Chưa rõ` | keep |
| `filters.fields.type.help` | `File kind or extension` | `File kind or extension` | `Loại tệp hoặc phần mở rộng` | `Loại tệp hoặc phần mở rộng` | keep |
| `filters.fields.source.help` | `Library source` | `Library source` | `Nguồn thư viện` | `Nguồn thư viện` | keep |
| `filters.fields.root.help` | `Root folder id or name` | `Root folder ID or name` | `Id hoặc tên thư mục gốc` | `ID hoặc tên thư mục gốc` | capitalize acronym ID |
| `filters.fields.scope.help` | `Library or current folder` | `Library or current folder` | `Thư viện hoặc thư mục hiện tại` | `Thư viện hoặc thư mục hiện tại` | keep |
| `filters.fields.added.help` | `Date added` | `Date added` | `Ngày thêm tệp` | `Ngày thêm tệp` | keep |
| `filters.fields.modified.help` | `Date modified` | `Date modified` | `Ngày sửa tệp` | `Ngày sửa tệp` | keep |
| `filters.fields.size.help` | `File size (1 KB = 1024 B)` | `File size (1 KB = 1024 B)` | `Dung lượng tệp (1 KB = 1024 B)` | `Dung lượng tệp (1 KB = 1024 B)` | keep |
| `filters.fields.duration.help` | `Track length` | `Track length` | `Độ dài bài hát` | `Độ dài bài hát` | keep |
| `filters.fields.bitrate.help` | `Audio bitrate in kbps` | `Audio bitrate in kbps` | `Bitrate âm thanh (kbps)` | `Bitrate âm thanh (kbps)` | keep |
| `filters.fields.bitdepth.help` | `Audio bit depth in bits` | `Audio bit depth in bits` | `Độ sâu bit âm thanh` | `Độ sâu bit âm thanh` | keep |
| `filters.fields.samplerate.help` | `Audio sample rate` | `Audio sample rate` | `Tần số lấy mẫu âm thanh` | `Tần số lấy mẫu âm thanh` | keep |
| `filters.fields.quality.help` | `Audio quality tag` | `Audio quality tag` | `Nhãn chất lượng âm thanh` | `Nhãn chất lượng âm thanh` | keep |
| `filters.fields.resolution.help` | `Video resolution` | `Video resolution` | `Độ phân giải video` | `Độ phân giải video` | keep |
| `filters.fields.codec.help` | `Audio or video codec` | `Audio or video codec` | `Codec âm thanh hoặc video` | `Codec âm thanh hoặc video` | keep |
| `filters.fields.watched.help` | `Played or watched flag` | `Played or watched flag` | `Cờ đã phát hoặc đã xem` | `Cờ đã phát hoặc đã xem` | keep |
| `filters.fields.plays.help` | `Play count` | `Play count` | `Số lần phát` | `Số lần nghe` | align term with label and alias 'solannghe' |
| `filters.fields.recent.help` | `Last played window or date` | `Last played window or date` | `Khoảng hoặc ngày phát gần nhất` | `Khoảng hoặc ngày phát gần nhất` | keep |
| `filters.fields.cover.help` | `Has cover art` | `Has cover art` | `Có ảnh bìa` | `Có ảnh bìa` | keep |
| `filters.fields.lyrics.help` | `Has lyrics` | `Has lyrics` | `Có lời bài hát` | `Có lời bài hát` | keep |
| `filters.fields.subtitle.help` | `Has subtitles` | `Has subtitles` | `Có phụ đề` | `Có phụ đề` | keep |
| `filters.fields.duplicate.help` | `Duplicate file flag` | `Duplicate file flag` | `Cờ tệp trùng lặp` | `Cờ tệp trùng lặp` | keep |
| `filters.fields.artist.help` | `Track artist` | `Track artist` | `Nghệ sĩ của bài hát` | `Nghệ sĩ của bài hát` | keep |
| `filters.fields.album.help` | `Track album` | `Track album` | `Album của bài hát` | `Album của bài hát` | keep |
| `filters.fields.year.help` | `Release year` | `Release year` | `Năm phát hành` | `Năm phát hành` | keep |
| `filters.fields.genre.help` | `Track genre` | `Track genre` | `Thể loại bài hát` | `Thể loại bài hát` | keep |
| `filters.fields.path.help` | `File path` | `File path` | `Đường dẫn tệp` | `Đường dẫn tệp` | keep |
| `filters.errors.unknown_field` | `Unknown field` | `Unknown field` | `Không rõ trường` | `Không rõ trường` | keep |
| `filters.errors.diacritics_not_allowed` | `Use no-diacritic aliases` | `Use aliases without diacritics` | `Dùng bí danh không dấu` | `Dùng bí danh không dấu` | plain English; clearer than 'no-diacritic' |
| `filters.errors.missing_value` | `Missing value` | `Missing value` | `Thiếu giá trị` | `Thiếu giá trị` | keep |
| `filters.errors.missing_field` | `Missing field before comparison` | `Missing field before comparison` | `Thiếu trường trước phép so sánh` | `Thiếu trường trước phép so sánh` | keep |
| `filters.errors.invalid_value` | `Invalid value` | `Invalid value` | `Giá trị không hợp lệ` | `Giá trị không hợp lệ` | keep |
| `filters.errors.invalid_date` | `Invalid date` | `Invalid date` | `Ngày không hợp lệ` | `Ngày không hợp lệ` | keep |
| `filters.errors.reversed_range` | `Range is reversed` | `Range is reversed` | `Khoảng bị ngược` | `Khoảng bị ngược` | keep |
| `filters.errors.contradiction` | `Conflicting conditions` | `Conflicting conditions` | `Điều kiện mâu thuẫn` | `Điều kiện mâu thuẫn` | keep |
| `filters.errors.unsupported_syntax` | `Unsupported syntax` | `Unsupported syntax` | `Cú pháp không hỗ trợ` | `Cú pháp không hỗ trợ` | keep |
| `filters.suggestions.correction` | `Did you mean` | `Did you mean` | `Có phải ý bạn là` | `Có phải ý bạn là` | keep |

## Other UI strings

| key | EN original | EN revised | VI original | VI revised | reason (short) |
|---|---|---|---|---|---|
| `login.welcome` | `Welcome to DrPlay` | `Welcome to DrPlay` | `Chào mừng bạn đến với DrPlay` | `Chào mừng bạn đến với DrPlay` | keep |
| `login.connect_button` | `Sign in with Google` | `Sign in with Google` | `Đăng nhập bằng Google` | `Đăng nhập bằng Google` | keep |
| `login.cancel_here` | `Cancel` | `Cancel` | `Hủy` | `Hủy` | keep |
| `login.or_telegram` | `or sign in with Telegram` | `or sign in with Telegram` | `hoặc đăng nhập bằng Telegram` | `hoặc đăng nhập bằng Telegram` | keep |
| `telegram.title` | `Sign in with Telegram` | `Sign in with Telegram` | `Đăng nhập bằng Telegram` | `Đăng nhập bằng Telegram` | keep |
| `telegram.country_code_label` | `Country code` | `Country code` | `Mã quốc gia` | `Mã quốc gia` | keep |
| `telegram.phone_label` | `Phone number` | `Phone number` | `Số điện thoại` | `Số điện thoại` | keep |
| `telegram.phone_placeholder` | `912 345 678` | `912 345 678` | `912 345 678` | `912 345 678` | keep |
| `telegram.send_code` | `Send code` | `Send code` | `Gửi mã` | `Gửi mã` | keep |
| `telegram.code_label` | `Login code` | `Login code` | `Mã đăng nhập` | `Mã đăng nhập` | keep |
| `telegram.code_placeholder` | `Enter code` | `Enter code` | `Nhập mã` | `Nhập mã` | keep |
| `telegram.verify` | `Verify` | `Verify` | `Xác nhận` | `Xác nhận` | keep |
| `telegram.resend` | `Resend code` | `Resend code` | `Gửi lại mã` | `Gửi lại mã` | keep |
| `telegram.resend_in` | `Resend code in {{seconds}}s` | `Resend code in {{seconds}}s` | `Gửi lại mã sau {{seconds}} giây` | `Gửi lại mã sau {{seconds}} giây` | keep |
| `telegram.two_factor_title` | `Two-factor authentication` | `Two-factor authentication` | `Xác thực hai lớp` | `Xác thực hai lớp` | keep |
| `telegram.password_label` | `Password` | `Password` | `Mật khẩu` | `Mật khẩu` | keep |
| `telegram.cancel` | `Cancel` | `Cancel` | `Hủy` | `Hủy` | keep |
| `common.cancel` | `Cancel` | `Cancel` | `Hủy` | `Hủy` | keep |
| `common.selected` | `selected` | `selected` | `mục đã chọn` | `mục đã chọn` | keep |
| `common.retry` | `Retry` | `Retry` | `Thử lại` | `Thử lại` | keep |
| `common.delete` | `Delete` | `Delete` | `Xóa` | `Xóa` | keep |
| `common.unknown` | `Unknown` | `Unknown` | `Không rõ` | `Không rõ` | keep |
| `common.coming_soon` | `Coming soon` | `Coming soon` | `Sắp ra mắt` | `Sắp ra mắt` | keep |
| `common.profile_alt` | `Profile` | `Profile` | `Ảnh hồ sơ` | `Ảnh hồ sơ` | keep |
| `common.cover_alt` | `Cover` | `Cover` | `Ảnh bìa` | `Ảnh bìa` | keep |
| `common.more_actions` | `More actions` | `More actions` | `Tùy chọn khác` | `Tùy chọn khác` | keep |
| `common.close` | `Close` | `Close` | `Đóng` | `Đóng` | keep |
| `common.clear_search` | `Clear search` | `Clear search` | `Xóa tìm kiếm` | `Xóa tìm kiếm` | keep |
| `common.back` | `Back` | `Back` | `Quay lại` | `Quay lại` | keep |
| `common.exit_selection` | `Exit selection mode` | `Exit selection mode` | `Thoát chế độ chọn` | `Thoát chế độ chọn` | keep |
| `sidebar.home` | `Home` | `Home` | `Trang chủ` | `Trang chủ` | keep |
| `sidebar.my_drive` | `My Drive` | `My Drive` | `Drive của tôi` | `Drive của tôi` | keep |
| `sidebar.liked_songs` | `Liked` | `Liked` | `Đã thích` | `Đã thích` | keep |
| `sidebar.audio_editor` | `Audio Editor` | `Audio editor` | `Chỉnh sửa âm thanh` | `Chỉnh sửa âm thanh` | sentence case |
| `sidebar.create_playlist` | `Create Playlist` | `Create playlist` | `Tạo danh sách phát` | `Tạo danh sách phát` | sentence case |
| `sidebar.settings` | `Settings` | `Settings` | `Cài đặt` | `Cài đặt` | keep |
| `sidebar.guest` | `Guest` | `Guest` | `Khách` | `Khách` | keep |
| `sidebar.not_authenticated` | `Not signed in` | `Not signed in` | `Chưa đăng nhập` | `Chưa đăng nhập` | keep |
| `sidebar.log_out` | `Sign out` | `Sign out` | `Đăng xuất` | `Đăng xuất` | keep |
| `sidebar.playlists` | `Playlists` | `Playlists` | `Danh sách phát` | `Danh sách phát` | keep |
| `sidebar.new_playlist_placeholder` | `My Playlist #1` | `My playlist #1` | `Danh sách phát mới` | `Danh sách phát của tôi #1` | sentence case; match EN example name |
| `sidebar.storage_unlimited` | `Storage used` | `Storage used` | `Dung lượng đã dùng` | `Dung lượng đã dùng` | keep |
| `folder_selection.select_root` | `Choose a root folder` | `Choose a root folder` | `Chọn thư mục gốc` | `Chọn thư mục gốc` | keep |
| `folder_selection.choose_folder` | `Choose this folder` | `Choose this folder` | `Dùng thư mục này` | `Dùng thư mục này` | keep |
| `folder_selection.cancel` | `Cancel` | `Cancel` | `Hủy` | `Hủy` | keep |
| `folder_selection.select_music_folder` | `Choose your main music folder` | `Choose your main music folder` | `Chọn thư mục nhạc chính` | `Chọn thư mục nhạc chính` | keep |
| `folder_selection.from_subfolders` | `Include subfolders` | `Include subfolders` | `Bao gồm thư mục con` | `Bao gồm thư mục con` | keep |
| `folder_selection.bulk_move_title` | `Choose destination folder` | `Choose destination folder` | `Chọn thư mục đích` | `Chọn thư mục đích` | keep |
| `folder_selection.multi_root_no` | `No, use one root folder` | `No, use one root folder` | `Không, chỉ dùng một thư mục gốc` | `Không, chỉ dùng một thư mục gốc` | keep |
| `folder_selection.multi_root_yes` | `Yes, use multiple root folders` | `Yes, use multiple root folders` | `Có, dùng nhiều thư mục gốc` | `Có, dùng nhiều thư mục gốc` | keep |
| `folder_selection.additional_roots` | `Additional root folders` | `Additional root folders` | `Thư mục gốc bổ sung` | `Thư mục gốc bổ sung` | keep |
| `folder_selection.folder_slot` | `Folder {{index}}` | `Folder {{index}}` | `Thư mục {{index}}` | `Thư mục {{index}}` | keep |
| `folder_selection.edit_roots` | `Edit root folders` | `Edit root folders` | `Chỉnh sửa thư mục gốc` | `Chỉnh sửa thư mục gốc` | keep |
| `folder_selection.choose_root_folder` | `Choose a folder` | `Choose a folder` | `Chọn thư mục` | `Chọn thư mục` | keep |
| `folder_selection.add_root_folder` | `Add root folder` | `Add root folder` | `Thêm thư mục gốc` | `Thêm thư mục gốc` | keep |
| `folder_selection.change_root` | `Change root folder` | `Change root folder` | `Đổi thư mục gốc` | `Đổi thư mục gốc` | keep |
| `folder_selection.remove_root` | `Remove root folder` | `Remove root folder` | `Bỏ thư mục gốc` | `Bỏ thư mục gốc` | keep |
| `folder_selection.use_single_root` | `Use only one root folder` | `Use only one root folder` | `Chỉ dùng một thư mục gốc` | `Chỉ dùng một thư mục gốc` | keep |
| `folder_selection.confirm` | `Confirm` | `Confirm` | `Xác nhận` | `Xác nhận` | keep |
| `folder_selection.continue` | `Continue` | `Continue` | `Tiếp tục` | `Tiếp tục` | keep |
| `folder_selection.config_unavailable_retry` | `Try again` | `Try again` | `Thử lại` | `Thử lại` | keep |
| `shared_folder.title` | `Add shared folder` | `Add shared folder` | `Thêm thư mục được chia sẻ` | `Thêm thư mục được chia sẻ` | keep |
| `shared_folder.mode_link` | `Link` | `Link` | `Liên kết` | `Liên kết` | keep |
| `shared_folder.mode_path` | `Choose path` | `Choose path` | `Chọn đường dẫn` | `Chọn đường dẫn` | keep |
| `shared_folder.link_placeholder` | `Paste folder link` | `Paste folder link` | `Dán liên kết thư mục` | `Dán liên kết thư mục` | keep |
| `telegram_channel.title` | `Add Telegram channel` | `Add Telegram channel` | `Thêm kênh Telegram` | `Thêm kênh Telegram` | keep |
| `telegram_channel.alias_label` | `Root name` | `Root name` | `Tên thư mục gốc` | `Tên thư mục gốc` | keep |
| `telegram_channel.alias_placeholder` | `Enter a name` | `Enter a name` | `Nhập tên` | `Nhập tên` | keep |
| `telegram_channel.kind_channel` | `Channel` | `Channel` | `Kênh` | `Kênh` | keep |
| `telegram_channel.kind_group` | `Group` | `Group` | `Nhóm` | `Nhóm` | keep |
| `telegram_channel.kind_unknown` | `Chat` | `Chat` | `Trò chuyện` | `Trò chuyện` | keep |
| `home.good_morning` | `Good morning` | `Good morning` | `Chào buổi sáng` | `Chào buổi sáng` | keep |
| `home.good_afternoon` | `Good afternoon` | `Good afternoon` | `Chào buổi chiều` | `Chào buổi chiều` | keep |
| `home.good_evening` | `Good evening` | `Good evening` | `Chào buổi tối` | `Chào buổi tối` | keep |
| `home.heavy_rotation` | `Most Played` | `Most played` | `Nghe nhiều nhất` | `Nghe nhiều nhất` | sentence case |
| `home.discover` | `Discover` | `Discover` | `Khám phá` | `Khám phá` | keep |
| `home.recent_files` | `Recent Files` | `Recent files` | `Tệp gần đây` | `Tệp gần đây` | sentence case |
| `home.recently_added` | `Recently Added` | `Recently added` | `Mới thêm vào Drive` | `Mới thêm vào Drive` | sentence case |
| `home.jump_back_in` | `Pick Up Where You Left Off` | `Pick up where you left off` | `Nghe tiếp` | `Nghe tiếp` | sentence case |
| `home.empty_cta` | `Browse My Drive` | `Browse My Drive` | `Mở My Drive` | `Mở Drive của tôi` | unify term 'Drive của tôi' |
| `drive.my_drive` | `My Drive` | `My Drive` | `Drive của tôi` | `Drive của tôi` | keep |
| `drive.root_folders` | `Root Folders` | `Root folders` | `Thư mục gốc` | `Thư mục gốc` | sentence case |
| `drive.search_result` | `Search Result` | `Search result` | `Kết quả tìm kiếm` | `Kết quả tìm kiếm` | sentence case |
| `drive.folders` | `Folders` | `Folders` | `Thư mục` | `Thư mục` | keep |
| `drive.new_folder` | `New Folder` | `New folder` | `Thư mục mới` | `Thư mục mới` | sentence case |
| `drive.new_folder_title` | `Create a folder` | `Create a folder` | `Tạo thư mục` | `Tạo thư mục` | keep |
| `drive.folder_name_placeholder` | `Folder name` | `Folder name` | `Tên thư mục` | `Tên thư mục` | keep |
| `drive.move_to` | `Move to…` | `Move to…` | `Di chuyển đến…` | `Di chuyển đến…` | keep |
| `drive.delete` | `Delete` | `Delete` | `Xóa` | `Xóa` | keep |
| `drive.select_all` | `Select all` | `Select all` | `Chọn tất cả` | `Chọn tất cả` | keep |
| `drive.items_selected` | `{{count}} items selected` | `{{count}} items selected` | `{{count}} mục đã chọn` | `{{count}} mục đã chọn` | keep |
| `drive.items_selected_one` | `{{count}} item selected` | `{{count}} item selected` | `{{count}} mục đã chọn` | `{{count}} mục đã chọn` | keep |
| `drive.items_selected_other` | `{{count}} items selected` | `{{count}} items selected` | `{{count}} mục đã chọn` | `{{count}} mục đã chọn` | keep |
| `drive.bulk_move` | `Move` | `Move` | `Di chuyển` | `Di chuyển` | keep |
| `drive.sort` | `Sort` | `Sort` | `Sắp xếp` | `Sắp xếp` | keep |
| `drive.unknown_folder` | `Unknown folder` | `Unknown folder` | `Thư mục không rõ tên` | `Thư mục không rõ tên` | keep |
| `drive.song_list` | `Library` | `Library` | `Thư viện` | `Thư viện` | keep |
| `drive.col_name` | `Name` | `Name` | `Tên` | `Tên` | keep |
| `drive.col_date_modified` | `Date modified` | `Date modified` | `Ngày chỉnh sửa` | `Ngày chỉnh sửa` | keep |
| `drive.col_size` | `Size` | `Size` | `Kích thước` | `Kích thước` | keep |
| `drive.source_google` | `Google` | `Google` | `Google` | `Google` | keep |
| `drive.source_telegram` | `Telegram` | `Telegram` | `Telegram` | `Telegram` | keep |
| `drive.source_shared` | `Shared with me` | `Shared with me` | `Được chia sẻ với tôi` | `Được chia sẻ với tôi` | keep |
| `liked_songs.title` | `Liked` | `Liked` | `Đã thích` | `Đã thích` | keep |
| `now_playing.progress` | `Playback progress` | `Playback progress` | `Tiến độ phát` | `Tiến độ phát` | keep |
| `playlist_name` | `Playlist` | `Playlist` | `Danh sách phát` | `Danh sách phát` | keep |
| `song_one` | `1 item` | `1 item` | `1 mục` | `1 mục` | keep |
| `song_other` | `{{count}} items` | `{{count}} items` | `{{count}} mục` | `{{count}} mục` | keep |
| `title` | `Title` | `Title` | `Tiêu đề` | `Tiêu đề` | keep |
| `unknown_artist` | `Unknown artist` | `Unknown artist` | `Chưa rõ nghệ sĩ` | `Chưa rõ nghệ sĩ` | keep |
| `view_all` | `View All` | `View all` | `Xem tất cả` | `Xem tất cả` | sentence case |
| `playlist.select` | `Select` | `Select` | `Chọn` | `Chọn` | keep |
| `playlist.arrange` | `Arrange` | `Arrange` | `Sắp xếp` | `Sắp xếp` | keep |
| `playlist.arrange_mode` | `Reorder items` | `Reorder items` | `Sắp xếp mục` | `Sắp xếp mục` | keep |
| `playlist.arrange_done` | `Done` | `Done` | `Xong` | `Xong` | keep |
| `playlist.arrange_cancel` | `Cancel` | `Cancel` | `Hủy` | `Hủy` | keep |
| `playlist.change_cover` | `Change cover` | `Change cover` | `Đổi ảnh bìa` | `Đổi ảnh bìa` | keep |
| `playlist.adjust_cover` | `Adjust cover` | `Adjust cover` | `Chỉnh ảnh bìa` | `Chỉnh ảnh bìa` | keep |
| `playlist.zoom` | `Zoom` | `Zoom` | `Thu phóng` | `Thu phóng` | keep |
| `playlist.close` | `Close` | `Close` | `Đóng` | `Đóng` | keep |
| `playlist.prev` | `Previous` | `Previous` | `Trang trước` | `Trước` | drop added 'Trang' (prev image, not page) |
| `playlist.next` | `Next` | `Next` | `Trang sau` | `Sau` | drop added 'Trang' (next image, not page) |
| `delete` | `Delete` | `Delete` | `Xóa` | `Xóa` | keep |
| `rename` | `Rename` | `Rename` | `Đổi tên` | `Đổi tên` | keep |
| `pin_to_top` | `Pin to top` | `Pin to top` | `Ghim lên đầu` | `Ghim lên đầu` | keep |
| `unpin_from_top` | `Unpin from top` | `Unpin from top` | `Bỏ ghim` | `Bỏ ghim` | keep |
| `remove_from_playlist` | `Remove from playlist` | `Remove from playlist` | `Bỏ khỏi danh sách phát` | `Bỏ khỏi danh sách phát` | keep |
| `player.no_track` | `Nothing is playing` | `Nothing is playing` | `Chưa có nội dung nào đang phát` | `Không có gì đang phát` | concise; match EN |
| `player.view_now_playing` | `Open Now Playing` | `Open Now Playing` | `Mở màn hình đang phát` | `Mở màn hình đang phát` | keep |
| `player.add_favorite` | `Add to Liked` | `Add to Liked` | `Thêm vào Đã thích` | `Thêm vào Đã thích` | keep |
| `player.remove_favorite` | `Remove from Liked` | `Remove from Liked` | `Bỏ khỏi Đã thích` | `Bỏ khỏi Đã thích` | keep |
| `player.prev` | `Previous track` | `Previous track` | `Bài trước` | `Bài trước` | keep |
| `player.next` | `Next track` | `Next track` | `Bài tiếp theo` | `Bài tiếp theo` | keep |
| `player.play` | `Play` | `Play` | `Phát` | `Phát` | keep |
| `player.pause` | `Pause` | `Pause` | `Tạm dừng` | `Tạm dừng` | keep |
| `player.play_mode` | `Playback mode` | `Playback mode` | `Chế độ phát` | `Chế độ phát` | keep |
| `player.play_mode_normal` | `Playback mode: Off` | `Playback mode: Off` | `Chế độ phát: Tắt` | `Chế độ phát: Tắt` | keep |
| `player.play_mode_shuffle` | `Playback mode: Shuffle` | `Playback mode: Shuffle` | `Chế độ phát: Ngẫu nhiên` | `Chế độ phát: Ngẫu nhiên` | keep |
| `player.play_mode_repeat-all` | `Playback mode: Repeat all` | `Playback mode: Repeat all` | `Chế độ phát: Lặp lại tất cả` | `Chế độ phát: Lặp lại tất cả` | keep |
| `player.play_mode_repeat-one` | `Playback mode: Repeat one` | `Playback mode: Repeat one` | `Chế độ phát: Lặp lại một bài` | `Chế độ phát: Lặp lại một bài` | keep |
| `player.mute` | `Mute` | `Mute` | `Tắt tiếng` | `Tắt tiếng` | keep |
| `player.unmute` | `Unmute` | `Unmute` | `Bật tiếng` | `Bật tiếng` | keep |
| `player.fullscreen` | `Fullscreen` | `Fullscreen` | `Toàn màn hình` | `Toàn màn hình` | keep |
| `player.exit_fullscreen` | `Exit fullscreen` | `Exit fullscreen` | `Thoát toàn màn hình` | `Thoát toàn màn hình` | keep |
| `player.picture_in_picture` | `Picture-in-Picture` | `Picture-in-Picture` | `Hình trong hình (PiP)` | `Hình trong hình (PiP)` | keep |
| `player.more` | `More options` | `More options` | `Tùy chọn khác` | `Tùy chọn khác` | keep |
| `player.pip.close` | `Close` | `Close` | `Đóng` | `Đóng` | keep |
| `player.pip.mute` | `Mute` | `Mute` | `Tắt tiếng` | `Tắt tiếng` | keep |
| `player.pip.retry` | `Retry` | `Retry` | `Thử lại` | `Thử lại` | keep |
| `player.pip.return_to_player` | `Return to player` | `Return to player` | `Quay lại trình phát` | `Quay lại trình phát` | keep |
| `player.pip.seek` | `Seek` | `Seek` | `Tua` | `Tua` | keep |
| `player.pip.unmute` | `Unmute` | `Unmute` | `Bật tiếng` | `Bật tiếng` | keep |
| `player.pip.volume` | `Volume` | `Volume` | `Âm lượng` | `Âm lượng` | keep |
| `player.command.play_pause` | `Play / Pause` | `Play / Pause` | `Phát / Tạm dừng` | `Phát / Tạm dừng` | keep |
| `player.command.stop` | `Stop` | `Stop` | `Dừng` | `Dừng` | keep |
| `player.command.previous` | `Previous track` | `Previous track` | `Bài trước` | `Bài trước` | keep |
| `player.command.next` | `Next track` | `Next track` | `Bài tiếp theo` | `Bài tiếp theo` | keep |
| `player.command.seek_forward_5` | `Seek forward 5 seconds` | `Seek forward 5 seconds` | `Tua tới 5 giây` | `Tua tới 5 giây` | keep |
| `player.command.seek_backward_5` | `Seek back 5 seconds` | `Seek back 5 seconds` | `Tua lùi 5 giây` | `Tua lùi 5 giây` | keep |
| `player.command.seek_forward_1` | `Seek forward 1 second` | `Seek forward 1 second` | `Tua tới 1 giây` | `Tua tới 1 giây` | keep |
| `player.command.seek_backward_1` | `Seek back 1 second` | `Seek back 1 second` | `Tua lùi 1 giây` | `Tua lùi 1 giây` | keep |
| `player.command.seek_forward_60` | `Seek forward 60 seconds` | `Seek forward 60 seconds` | `Tua tới 60 giây` | `Tua tới 60 giây` | keep |
| `player.command.seek_backward_60` | `Seek back 60 seconds` | `Seek back 60 seconds` | `Tua lùi 60 giây` | `Tua lùi 60 giây` | keep |
| `player.command.fullscreen` | `Toggle fullscreen` | `Toggle fullscreen` | `Bật/tắt toàn màn hình` | `Bật/tắt toàn màn hình` | keep |
| `player.command.picture_in_picture` | `Toggle Picture-in-Picture` | `Toggle Picture-in-Picture` | `Bật/tắt hình trong hình` | `Bật/tắt hình trong hình` | keep |
| `player.command.audio_next` | `Next audio track` | `Next audio track` | `Chuyển sang luồng âm thanh tiếp theo` | `Chuyển sang luồng âm thanh tiếp theo` | keep |
| `player.command.audio_prev` | `Previous audio track` | `Previous audio track` | `Chuyển về luồng âm thanh trước đó` | `Chuyển về luồng âm thanh trước đó` | keep |
| `player.command.subtitle_visible` | `Toggle subtitles` | `Toggle subtitles` | `Bật/tắt phụ đề` | `Bật/tắt phụ đề` | keep |
| `player.command.subtitle_next` | `Next subtitle track` | `Next subtitle track` | `Chuyển sang luồng phụ đề tiếp theo` | `Chuyển sang luồng phụ đề tiếp theo` | keep |
| `player.command.mute` | `Mute` | `Mute` | `Tắt tiếng` | `Tắt tiếng` | keep |
| `player.command.volume_up` | `Volume up` | `Volume up` | `Tăng âm lượng` | `Tăng âm lượng` | keep |
| `player.command.volume_down` | `Volume down` | `Volume down` | `Giảm âm lượng` | `Giảm âm lượng` | keep |
| `player.command.speed_down` | `Speed down` | `Speed down` | `Giảm tốc độ phát` | `Giảm tốc độ phát` | keep |
| `player.command.speed_up` | `Speed up` | `Speed up` | `Tăng tốc độ phát` | `Tăng tốc độ phát` | keep |
| `player.command.speed_normal` | `Normal speed` | `Normal speed` | `Tốc độ thường` | `Tốc độ thường` | keep |
| `player.command.sub_delay_down` | `Subtitle delay down` | `Subtitle delay down` | `Giảm độ trễ phụ đề` | `Giảm độ trễ phụ đề` | keep |
| `player.command.sub_delay_up` | `Subtitle delay up` | `Subtitle delay up` | `Tăng độ trễ phụ đề` | `Tăng độ trễ phụ đề` | keep |
| `player.command.sub_delay_reset` | `Reset subtitle delay` | `Reset subtitle delay` | `Đặt lại độ trễ phụ đề` | `Đặt lại độ trễ phụ đề` | keep |
| `player.command.aspect_cycle` | `Cycle aspect ratio` | `Cycle aspect ratio` | `Đổi tỉ lệ khung hình` | `Đổi tỉ lệ khung hình` | keep |
| `player.command.deinterlace_cycle` | `Change deinterlacing mode` | `Change deinterlacing mode` | `Đổi chế độ khử xen kẽ` | `Đổi chế độ khử xen kẽ` | keep |
| `player.command.fit_window` | `Fit to window` | `Fit to window` | `Vừa khung hình` | `Vừa khung hình` | keep |
| `player.command.zoom_in` | `Zoom in` | `Zoom in` | `Phóng to` | `Phóng to` | keep |
| `player.command.zoom_out` | `Zoom out` | `Zoom out` | `Thu nhỏ` | `Thu nhỏ` | keep |
| `player.command.snapshot` | `Take screenshot` | `Take screenshot` | `Chụp ảnh màn hình` | `Chụp ảnh màn hình` | keep |
| `player.command.media_info` | `Media information` | `Media information` | `Thông tin tệp` | `Thông tin media` | unify term 'media' used in Settings/cache |
| `player.command.ab_loop` | `A-B loop` | `A–B loop` | `Lặp A-B` | `Lặp A–B` | unify A–B dash style |
| `player.command.queue_toggle` | `Toggle queue` | `Toggle queue` | `Bật/tắt hàng đợi` | `Bật/tắt hàng đợi` | keep |
| `player.command.playmode_cycle` | `Cycle play mode` | `Cycle play mode` | `Đổi chế độ phát` | `Đổi chế độ phát` | keep |
| `player.command.shuffle` | `Shuffle` | `Shuffle` | `Phát ngẫu nhiên` | `Phát ngẫu nhiên` | keep |
| `player.command.audio_delay_down` | `Audio delay down` | `Audio delay down` | `Giảm độ trễ âm thanh` | `Giảm độ trễ âm thanh` | keep |
| `player.command.audio_delay_up` | `Audio delay up` | `Audio delay up` | `Tăng độ trễ âm thanh` | `Tăng độ trễ âm thanh` | keep |
| `player.command.audio_delay_reset` | `Reset audio delay` | `Reset audio delay` | `Đặt lại độ trễ âm thanh` | `Đặt lại độ trễ âm thanh` | keep |
| `player.command.new_folder` | `New folder` | `New folder` | `Tạo thư mục mới` | `Tạo thư mục mới` | keep |
| `player.command.page_prev` | `Previous page` | `Previous page` | `Trang trước` | `Trang trước` | keep |
| `player.command.page_next` | `Next page` | `Next page` | `Trang sau` | `Trang sau` | keep |
| `player.command.skip_segment` | `Skip segment` | `Skip segment` | `Bỏ qua đoạn` | `Bỏ qua đoạn` | keep |
| `player.menu.audio` | `Audio` | `Audio` | `Âm thanh` | `Âm thanh` | keep |
| `player.menu.video` | `Video` | `Video` | `Video` | `Video` | keep |
| `player.menu.subtitle` | `Subtitle` | `Subtitle` | `Phụ đề` | `Phụ đề` | keep |
| `player.menu.playback` | `Playback` | `Playback` | `Phát` | `Phát` | keep |
| `player.menu.playlist` | `Playlist` | `Playlist` | `Danh sách phát` | `Danh sách phát` | keep |
| `player.menu.audio_track` | `Audio track` | `Audio track` | `Âm thanh` | `Âm thanh` | keep |
| `player.menu.audio_track_n` | `Audio track {{n}}` | `Audio track {{n}}` | `Âm thanh {{n}}` | `Âm thanh {{n}}` | keep |
| `player.menu.video_track` | `Video track` | `Video track` | `Video` | `Video` | keep |
| `player.menu.video_track_n` | `Video track {{n}}` | `Video track {{n}}` | `Video {{n}}` | `Video {{n}}` | keep |
| `player.menu.subtitle_track` | `Subtitle track` | `Subtitle track` | `Phụ đề` | `Phụ đề` | keep |
| `player.menu.subtitle_track_n` | `Subtitle track {{n}}` | `Subtitle track {{n}}` | `Phụ đề {{n}}` | `Phụ đề {{n}}` | keep |
| `player.menu.no_audio` | `No audio` | `No audio` | `Không có âm thanh` | `Không có âm thanh` | keep |
| `player.menu.no_subtitle` | `No subtitles` | `No subtitles` | `Không có phụ đề` | `Không có phụ đề` | keep |
| `player.menu.audio_device` | `Audio Device` | `Audio device` | `Thiết bị âm thanh` | `Thiết bị âm thanh` | sentence case |
| `player.menu.audio_delay` | `Audio Delay` | `Audio delay` | `Độ trễ âm thanh` | `Độ trễ âm thanh` | sentence case |
| `player.menu.sub_delay` | `Subtitle Delay` | `Subtitle delay` | `Độ trễ phụ đề` | `Độ trễ phụ đề` | sentence case |
| `player.menu.aspect` | `Aspect Ratio` | `Aspect ratio` | `Tỉ lệ khung hình` | `Tỉ lệ khung hình` | sentence case |
| `player.menu.aspect_auto` | `Auto` | `Auto` | `Tự động` | `Tự động` | keep |
| `player.menu.aspect_16_9` | `16:9` | `16:9` | `16:9` | `16:9` | keep |
| `player.menu.aspect_4_3` | `4:3` | `4:3` | `4:3` | `4:3` | keep |
| `player.menu.aspect_21_9` | `21:9` | `21:9` | `21:9` | `21:9` | keep |
| `player.menu.aspect_1_1` | `1:1` | `1:1` | `1:1` | `1:1` | keep |
| `player.menu.zoom` | `Zoom` | `Zoom` | `Thu phóng` | `Thu phóng` | keep |
| `player.menu.crop` | `Crop` | `Crop` | `Cắt khung hình` | `Cắt khung hình` | keep |
| `player.menu.crop_none` | `No crop` | `No crop` | `Không cắt` | `Không cắt` | keep |
| `player.menu.deinterlace` | `Deinterlace` | `Deinterlace` | `Khử xen kẽ` | `Khử xen kẽ` | keep |
| `player.menu.deinterlace_off` | `Off` | `Off` | `Tắt` | `Tắt` | keep |
| `player.menu.deinterlace_auto` | `Auto` | `Auto` | `Tự động` | `Tự động` | keep |
| `player.menu.deinterlace_on` | `On` | `On` | `Bật` | `Bật` | keep |
| `player.menu.secondary_subtitle` | `Secondary subtitles` | `Secondary subtitles` | `Phụ đề thứ hai` | `Phụ đề thứ hai` | keep |
| `player.menu.add_subtitle` | `Add subtitle file…` | `Add subtitle file…` | `Thêm tệp phụ đề…` | `Thêm tệp phụ đề…` | keep |
| `player.menu.subtitle_files` | `Subtitle files` | `Subtitle files` | `Tệp phụ đề` | `Tệp phụ đề` | keep |
| `player.menu.speed` | `Speed` | `Speed` | `Tốc độ` | `Tốc độ` | keep |
| `player.menu.chapters` | `Chapters` | `Chapters` | `Chương` | `Chương` | keep |
| `player.menu.chapter_n` | `Chapter {{n}}` | `Chapter {{n}}` | `Chương {{n}}` | `Chương {{n}}` | keep |
| `player.menu.set_a` | `Set A` | `Set A` | `Đặt A` | `Đặt A` | keep |
| `player.menu.set_b` | `Set B` | `Set B` | `Đặt B` | `Đặt B` | keep |
| `player.menu.clear_ab` | `Clear A-B` | `Clear A–B` | `Xóa A-B` | `Xóa A–B` | unify A–B dash style |
| `player.menu.repeat` | `Repeat` | `Repeat` | `Lặp lại` | `Lặp lại` | keep |
| `player.menu.repeat_off` | `Off` | `Off` | `Tắt` | `Tắt` | keep |
| `player.menu.repeat_track` | `Repeat track` | `Repeat track` | `Lặp lại bài` | `Lặp lại bài` | keep |
| `player.menu.repeat_queue` | `Repeat queue` | `Repeat queue` | `Lặp lại hàng đợi` | `Lặp lại hàng đợi` | keep |
| `player.menu.video_menu` | `Video settings` | `Video settings` | `Cài đặt video` | `Cài đặt video` | keep |
| `player.media_info.title` | `Media information` | `Media information` | `Thông tin tệp` | `Thông tin media` | unify term 'media' used in Settings/cache |
| `player.media_info.file` | `File` | `File` | `Tệp` | `Tệp` | keep |
| `player.media_info.duration` | `Duration` | `Duration` | `Thời lượng` | `Thời lượng` | keep |
| `player.media_info.video` | `Video` | `Video` | `Video` | `Video` | keep |
| `player.media_info.audio` | `Audio` | `Audio` | `Âm thanh` | `Âm thanh` | keep |
| `player.media_info.hwdec` | `Hardware decoding` | `Hardware decoding` | `Giải mã bằng phần cứng` | `Giải mã bằng phần cứng` | keep |
| `player.media_info.output` | `Video output` | `Video output` | `Đầu ra video` | `Đầu ra video` | keep |
| `player.media_info.bitrate` | `Bitrate` | `Bitrate` | `Bitrate` | `Bitrate` | keep |
| `player.media_info.tracks` | `Tracks` | `Tracks` | `Luồng` | `Luồng` | keep |
| `player.track.forced` | ` (forced)` | ` (forced)` | ` (bắt buộc)` | ` (bắt buộc)` | keep |
| `player.track.default` | ` (default)` | ` (default)` | ` (mặc định)` | ` (mặc định)` | keep |
| `queue.title` | `Play queue` | `Play queue` | `Hàng đợi phát` | `Hàng đợi phát` | keep |
| `queue.search_placeholder` | `Search in queue` | `Search in queue` | `Tìm trong hàng đợi` | `Tìm trong hàng đợi` | keep |
| `queue.search_results_count` | `{{count}} results` | `{{count}} results` | `{{count}} kết quả` | `{{count}} kết quả` | keep |
| `queue.search_results_count_one` | `{{count}} result` | `{{count}} result` | `{{count}} kết quả` | `{{count}} kết quả` | keep |
| `queue.search_results_count_other` | `{{count}} results` | `{{count}} results` | `{{count}} kết quả` | `{{count}} kết quả` | keep |
| `queue.select_multiple` | `Select multiple` | `Select multiple` | `Chọn nhiều` | `Chọn nhiều mục` | unify with menu.select_multiple |
| `queue.select_all` | `Select all` | `Select all` | `Chọn tất cả` | `Chọn tất cả` | keep |
| `queue.unselect_all` | `Unselect all` | `Unselect all` | `Bỏ chọn tất cả` | `Bỏ chọn tất cả` | keep |
| `queue.selected_count` | `{{count}} selected` | `{{count}} selected` | `Đã chọn {{count}}` | `Đã chọn {{count}}` | keep |
| `queue.remove_selected` | `Remove selected ({{count}})` | `Remove selected ({{count}})` | `Bỏ khỏi hàng đợi ({{count}})` | `Bỏ khỏi hàng đợi ({{count}})` | keep |
| `queue.exit_selection` | `Exit selection` | `Exit selection` | `Thoát chọn` | `Thoát chế độ chọn` | unify with common.exit_selection |
| `queue.remove_from_queue` | `Remove from Queue` | `Remove from queue` | `Bỏ khỏi hàng đợi` | `Bỏ khỏi hàng đợi` | sentence case |
| `queue.remove_folder` | `Remove Folder from Queue` | `Remove folder from queue` | `Bỏ thư mục khỏi hàng đợi` | `Bỏ thư mục khỏi hàng đợi` | sentence case |
| `queue.open` | `Play Queue` | `Play queue` | `Hàng đợi phát` | `Hàng đợi phát` | sentence case |
| `queue.selected_count_one` | `{{count}} selected` | `{{count}} selected` | `Đã chọn {{count}}` | `Đã chọn {{count}}` | keep |
| `queue.selected_count_other` | `{{count}} selected` | `{{count}} selected` | `Đã chọn {{count}}` | `Đã chọn {{count}}` | keep |
| `queue.remove_selected_one` | `Remove selected ({{count}})` | `Remove selected ({{count}})` | `Bỏ khỏi hàng đợi ({{count}})` | `Bỏ khỏi hàng đợi ({{count}})` | keep |
| `queue.remove_selected_other` | `Remove selected ({{count}})` | `Remove selected ({{count}})` | `Bỏ khỏi hàng đợi ({{count}})` | `Bỏ khỏi hàng đợi ({{count}})` | keep |
| `queue.back` | `Back` | `Back` | `Quay lại` | `Quay lại` | keep |
| `queue.folder_item_count_one` | `{{count}} item` | `{{count}} item` | `{{count}} mục` | `{{count}} mục` | keep |
| `queue.folder_item_count_other` | `{{count}} items` | `{{count}} items` | `{{count}} mục` | `{{count}} mục` | keep |
| `menu.remove_from_liked` | `Remove from Liked` | `Remove from Liked` | `Bỏ khỏi Đã thích` | `Bỏ khỏi Đã thích` | keep |
| `menu.add_to_playlist` | `Add to playlist` | `Add to playlist` | `Thêm vào danh sách phát` | `Thêm vào danh sách phát` | keep |
| `menu.download_song` | `Download file` | `Download` | `Tải tệp xuống` | `Tải xuống` | short standard action label; unify download term 'Tải xuống' |
| `menu.navigate` | `Show file location` | `Show file location` | `Mở vị trí tệp` | `Mở vị trí tệp` | keep |
| `menu.copy_link` | `Copy link` | `Copy link` | `Sao chép liên kết` | `Sao chép liên kết` | keep |
| `menu.copy_to` | `Copy to…` | `Copy to…` | `Sao chép đến…` | `Sao chép đến…` | keep |
| `menu.download` | `Download file` | `Download` | `Tải tệp xuống` | `Tải xuống` | short standard action label; unify download term 'Tải xuống' |
| `menu.download_title` | `Download file` | `Download` | `Tải tệp` | `Tải xuống` | short standard action label; unify download term 'Tải xuống' |
| `menu.download_folder_title` | `Choose where to save` | `Choose where to save` | `Chọn nơi lưu` | `Chọn nơi lưu` | keep |
| `menu.file_name` | `File name` | `File name` | `Tên tệp` | `Tên tệp` | keep |
| `menu.download_close` | `Close` | `Close` | `Đóng` | `Đóng` | keep |
| `menu.cancel` | `Cancel` | `Cancel` | `Hủy` | `Hủy` | keep |
| `menu.download_resume` | `Resume` | `Resume` | `Tiếp tục` | `Tiếp tục` | keep |
| `menu.download_pause` | `Pause` | `Pause` | `Tạm dừng` | `Tạm dừng` | keep |
| `menu.download_panel_title` | `Downloads` | `Downloads` | `Tải xuống` | `Tải xuống` | keep |
| `menu.download_panel_count_one` | `{{selected}} of {{count}} file` | `{{selected}} of {{count}} file` | `{{selected}} trên {{count}} tệp` | `{{selected}} trên {{count}} tệp` | keep |
| `menu.download_panel_count_other` | `{{selected}} of {{count}} files` | `{{selected}} of {{count}} files` | `{{selected}} trên {{count}} tệp` | `{{selected}} trên {{count}} tệp` | keep |
| `menu.download_panel_files_one` | `{{count}} file` | `{{count}} file` | `{{count}} tệp` | `{{count}} tệp` | keep |
| `menu.download_panel_files_other` | `{{count}} files` | `{{count}} files` | `{{count}} tệp` | `{{count}} tệp` | keep |
| `menu.download_panel_select_all` | `Select all` | `Select all` | `Chọn tất cả` | `Chọn tất cả` | keep |
| `menu.download_panel_clear_all` | `Clear all` | `Clear all` | `Bỏ chọn tất cả` | `Bỏ chọn tất cả` | keep |
| `menu.download_panel_cancel_file` | `Cancel this file` | `Cancel this file` | `Hủy tệp này` | `Hủy tệp này` | keep |
| `menu.download_panel_cancel_job` | `Cancel all downloads` | `Cancel all downloads` | `Hủy tất cả lượt tải` | `Hủy tất cả lượt tải` | keep |
| `menu.download_panel_close` | `Close` | `Close` | `Đóng` | `Đóng` | keep |
| `menu.download_panel_expand` | `Expand {{name}}` | `Expand {{name}}` | `Mở rộng {{name}}` | `Mở rộng {{name}}` | keep |
| `menu.download_panel_collapse` | `Collapse {{name}}` | `Collapse {{name}}` | `Thu gọn {{name}}` | `Thu gọn {{name}}` | keep |
| `menu.create` | `Create` | `Create` | `Tạo` | `Tạo` | keep |
| `menu.select_multiple` | `Select multiple items` | `Select multiple items` | `Chọn nhiều mục` | `Chọn nhiều mục` | keep |
| `menu.add_to_queue` | `Add to queue` | `Add to queue` | `Thêm vào hàng đợi` | `Thêm vào hàng đợi` | keep |
| `menu.save` | `Save` | `Save` | `Lưu` | `Lưu` | keep |
| `menu.untitled` | `Untitled` | `Untitled` | `Chưa đặt tên` | `Chưa đặt tên` | keep |
| `settings.title` | `Settings` | `Settings` | `Cài đặt` | `Cài đặt` | keep |
| `settings.account.title` | `Accounts & connections` | `Accounts & connections` | `Tài khoản & kết nối` | `Tài khoản & kết nối` | keep |
| `settings.account.google` | `Google` | `Google` | `Google` | `Google` | keep |
| `settings.account.telegram` | `Telegram` | `Telegram` | `Telegram` | `Telegram` | keep |
| `settings.account.connect` | `Connect` | `Connect` | `Kết nối` | `Kết nối` | keep |
| `settings.account.active_library` | `Active library` | `Active library` | `Thư viện đang dùng` | `Thư viện đang dùng` | keep |
| `settings.account.use_this_library` | `Use this library` | `Use this library` | `Dùng thư viện này` | `Dùng thư viện này` | keep |
| `settings.language` | `Language` | `Language` | `Ngôn ngữ` | `Ngôn ngữ` | keep |
| `settings.english` | `English` | `English` | `English` | `English` | keep |
| `settings.vietnamese` | `Tiếng Việt` | `Tiếng Việt` | `Tiếng Việt` | `Tiếng Việt` | keep |
| `settings.music_library` | `Music library` | `Music library` | `Thư viện nhạc` | `Thư viện nhạc` | keep |
| `settings.root_folder` | `Root folder` | `Root folder` | `Thư mục gốc` | `Thư mục gốc` | keep |
| `settings.change_folder` | `Change folder` | `Change folder` | `Đổi thư mục` | `Đổi thư mục` | keep |
| `settings.config_sync_retry` | `Sync again` | `Sync again` | `Đồng bộ lại` | `Đồng bộ lại` | keep |
| `settings.change_path` | `Change location` | `Change location` | `Đổi vị trí` | `Đổi vị trí` | keep |
| `settings.playback` | `Playback` | `Playback` | `Phát nhạc` | `Phát nhạc` | keep |
| `settings.song_card` | `Song card` | `Song card` | `Thẻ bài hát` | `Thẻ bài hát` | keep |
| `settings.watch_bar_media_group` | `Media types` | `Media types` | `Loại nội dung` | `Loại nội dung` | keep |
| `settings.watch_bar_location_group` | `Display locations` | `Display locations` | `Vị trí hiển thị` | `Vị trí hiển thị` | keep |
| `settings.appearance` | `Appearance` | `Appearance` | `Giao diện` | `Giao diện` | keep |
| `settings.theme` | `Theme` | `Theme` | `Giao diện` | `Giao diện` | keep |
| `settings.light_mode` | `Light` | `Light` | `Sáng` | `Sáng` | keep |
| `settings.dark_mode` | `Dark` | `Dark` | `Tối` | `Tối` | keep |
| `settings.system_mode` | `System` | `System` | `Theo hệ thống` | `Theo hệ thống` | keep |
| `settings.minimize_to_tray` | `Minimize to system tray` | `Minimize to system tray` | `Thu nhỏ xuống khay hệ thống` | `Thu nhỏ xuống khay hệ thống` | keep |
| `settings.metadata_fetch` | `Fetch media information` | `Fetch media information` | `Lấy thông tin media` | `Lấy thông tin media` | keep |
| `settings.resume_on_play` | `Continue from where you left off` | `Continue from where you left off` | `Phát tiếp từ chỗ đã xem dở` | `Phát tiếp từ chỗ đã xem dở` | keep |
| `settings.skip_segments` | `Skip segments` | `Skip segments` | `Đoạn bỏ qua` | `Đoạn bỏ qua` | keep |
| `settings.data_management` | `Data & storage` | `Data & storage` | `Dữ liệu & lưu trữ` | `Dữ liệu & lưu trữ` | keep |
| `settings.trash` | `Trash` | `Trash` | `Thùng rác` | `Thùng rác` | keep |
| `settings.clear_cache` | `Clear app data` | `Clear app data` | `Xóa dữ liệu ứng dụng` | `Xóa dữ liệu ứng dụng` | keep |
| `settings.clear_cache_btn` | `Clear app data` | `Clear app data` | `Xóa dữ liệu ứng dụng` | `Xóa dữ liệu ứng dụng` | keep |
| `settings.download_location` | `Download folder` | `Download folder` | `Thư mục tải xuống` | `Thư mục tải xuống` | keep |
| `settings.select_download_folder` | `Choose download folder` | `Choose download folder` | `Chọn thư mục tải xuống` | `Chọn thư mục tải xuống` | keep |
| `settings.open_trash` | `Open Trash` | `Open Trash` | `Mở Thùng rác` | `Mở Thùng rác` | keep |
| `settings.trash_select_all` | `Select all` | `Select all` | `Chọn tất cả` | `Chọn tất cả` | keep |
| `settings.trash_unselect_all` | `Unselect all` | `Unselect all` | `Bỏ chọn tất cả` | `Bỏ chọn tất cả` | keep |
| `settings.trash_col_name` | `Name` | `Name` | `Tên` | `Tên` | keep |
| `settings.trash_col_date_added` | `Date moved to Trash` | `Date moved to Trash` | `Ngày chuyển vào Thùng rác` | `Ngày chuyển vào Thùng rác` | keep |
| `settings.trash_col_size` | `Size` | `Size` | `Kích thước` | `Kích thước` | keep |
| `settings.trash_restore_selected` | `Restore selected items` | `Restore selected items` | `Khôi phục các mục đã chọn` | `Khôi phục các mục đã chọn` | keep |
| `settings.trash_delete_selected` | `Permanently delete selected items` | `Permanently delete selected items` | `Xóa vĩnh viễn các mục đã chọn` | `Xóa vĩnh viễn các mục đã chọn` | keep |
| `settings.trash_delete_item` | `Delete permanently` | `Delete permanently` | `Xóa vĩnh viễn` | `Xóa vĩnh viễn` | keep |
| `settings.restore` | `Restore` | `Restore` | `Khôi phục` | `Khôi phục` | keep |
| `settings.items_in_trash` | `items in Trash` | `items in Trash` | `mục trong thùng rác` | `mục trong thùng rác` | keep |
| `settings.uploads_section` | `Uploads & downloads` | `Uploads & downloads` | `Tải lên & Tải xuống` | `Tải lên & Tải xuống` | keep |
| `settings.upload_streams` | `Simultaneous uploads` | `Simultaneous uploads` | `Số tệp tải lên cùng lúc` | `Số tệp tải lên cùng lúc` | keep |
| `settings.upload_chunk_size` | `Chunk size` | `Chunk size` | `Kích thước mỗi phần` | `Kích thước mỗi phần` | keep |
| `settings.upload_conflict_label` | `When a file already exists` | `When a file already exists` | `Khi file trùng tên` | `Khi tệp trùng tên` | unify term 'tệp' |
| `settings.upload_conflict_ask` | `Ask each time` | `Ask each time` | `Hỏi mỗi lần` | `Hỏi mỗi lần` | keep |
| `settings.upload_conflict_skip` | `Skip` | `Skip` | `Bỏ qua` | `Bỏ qua` | keep |
| `settings.upload_conflict_replace` | `Replace` | `Replace` | `Thay thế` | `Thay thế` | keep |
| `settings.upload_conflict_keep_both` | `Keep both` | `Keep both` | `Giữ cả hai` | `Giữ cả hai` | keep |
| `settings.upload_fab_behavior_label` | `Upload button` | `Upload button` | `Nút tải lên` | `Nút tải lên` | keep |
| `settings.upload_fab_behavior_left` | `Left` | `Left` | `Trái` | `Trái` | keep |
| `settings.upload_fab_behavior_right` | `Right` | `Right` | `Phải` | `Phải` | keep |
| `settings.upload_fab_behavior_free` | `Drag` | `Drag` | `Kéo` | `Kéo` | keep |
| `settings.upload_fab_behavior_hidden` | `Hidden` | `Hidden` | `Ẩn` | `Ẩn` | keep |
| `settings.copy` | `Copy` | `Copy` | `Sao chép` | `Sao chép` | keep |
| `settings.copied` | `Copied` | `Copied` | `Đã sao chép` | `Đã sao chép` | keep |
| `settings.open_link` | `Open link` | `Open link` | `Mở liên kết` | `Mở liên kết` | keep |
| `settings.error_log_title` | `Error log` | `Error log` | `Nhật ký lỗi` | `Nhật ký lỗi` | keep |
| `settings.error_log_copy` | `Copy report` | `Copy report` | `Sao chép báo cáo` | `Sao chép báo cáo` | keep |
| `settings.error_log_copy_selected` | `Copy selected text` | `Copy selected text` | `Sao chép phần đã chọn` | `Sao chép phần đã chọn` | keep |
| `settings.error_log_clear` | `Clear Log` | `Clear log` | `Xóa nhật ký` | `Xóa nhật ký` | sentence case |
| `settings.error_log_stack` | `Stack trace` | `Stack trace` | `Stack trace` | `Stack trace` | keep |
| `settings.error_log_back` | `Back` | `Back` | `Quay lại` | `Quay lại` | keep |
| `settings.close` | `Close` | `Close` | `Đóng` | `Đóng` | keep |
| `settings.coming_soon` | `Coming soon` | `Coming soon` | `Sắp ra mắt` | `Sắp ra mắt` | keep |
| `settings.about` | `About` | `About` | `Giới thiệu` | `Giới thiệu` | keep |
| `settings.sync_section` | `Sync` | `Sync` | `Đồng bộ` | `Đồng bộ` | keep |
| `settings.sync_enable` | `Sync settings and history` | `Sync settings and history` | `Đồng bộ cài đặt và lịch sử` | `Đồng bộ cài đặt và lịch sử` | keep |
| `settings.sync_mode` | `Sync mode` | `Sync mode` | `Chế độ đồng bộ` | `Chế độ đồng bộ` | keep |
| `settings.sync_mode_auto` | `Automatic` | `Automatic` | `Tự động` | `Tự động` | keep |
| `settings.sync_mode_manual` | `Manual` | `Manual` | `Thủ công` | `Thủ công` | keep |
| `settings.sync_cat_settings` | `Settings` | `Settings` | `Cài đặt` | `Cài đặt` | keep |
| `settings.sync_cat_history` | `Watch history & positions` | `Watch history & positions` | `Lịch sử xem & vị trí` | `Lịch sử xem & vị trí` | keep |
| `settings.sync_cat_collections` | `Favorites & playlists` | `Favorites & playlists` | `Yêu thích & playlist` | `Đã thích & danh sách phát` | unify 'Đã thích' + translate 'playlist' |
| `settings.sync_now` | `Sync now` | `Sync now` | `Đồng bộ ngay` | `Đồng bộ ngay` | keep |
| `settings.sync_upload` | `Upload` | `Upload` | `Tải lên` | `Tải lên` | keep |
| `settings.sync_download` | `Download` | `Download` | `Tải xuống` | `Tải xuống` | keep |
| `settings.sync_wipe_cloud` | `Delete cloud sync data` | `Delete cloud sync data` | `Xóa dữ liệu đồng bộ trên mây` | `Xóa dữ liệu đồng bộ trên mây` | keep |
| `settings.sync_export` | `Export to file` | `Export to file` | `Xuất ra tệp` | `Xuất ra tệp` | keep |
| `settings.sync_export_action` | `Export` | `Export` | `Xuất` | `Xuất` | keep |
| `settings.sync_export_title` | `Save DrPlay export` | `Save DrPlay export` | `Lưu bản xuất DrPlay` | `Lưu bản xuất DrPlay` | keep |
| `settings.sync_import` | `Import from file` | `Import from file` | `Nhập từ tệp` | `Nhập từ tệp` | keep |
| `settings.sync_import_action` | `Choose file…` | `Choose file…` | `Chọn tệp…` | `Chọn tệp…` | keep |
| `settings.playback_components.section_title` | `Playback components` | `Playback components` | `Thành phần phát` | `Thành phần phát` | keep |
| `settings.playback_components.engine_name` | `mpv.exe fallback engine` | `mpv.exe fallback engine` | `Trình phát dự phòng mpv.exe` | `Trình phát dự phòng mpv.exe` | keep |
| `settings.playback_components.progress_label` | `Fallback engine installation progress` | `Fallback engine installation progress` | `Tiến độ cài đặt trình phát dự phòng` | `Tiến độ cài đặt trình phát dự phòng` | keep |
| `settings.playback_components.button_download` | `Download` | `Download` | `Tải xuống` | `Tải xuống` | keep |
| `settings.playback_components.button_reinstall` | `Reinstall` | `Reinstall` | `Cài lại` | `Cài lại` | keep |
| `tray.show` | `Show DrPlay` | `Show DrPlay` | `Hiện DrPlay` | `Hiện DrPlay` | keep |
| `tray.quit` | `Quit` | `Quit` | `Thoát` | `Thoát` | keep |
| `sort.name` | `A-Z` | `A-Z` | `A-Z` | `A-Z` | keep |
| `sort.date` | `Date` | `Date` | `Ngày` | `Ngày` | keep |
| `sort.size` | `Size` | `Size` | `Kích thước` | `Kích thước` | keep |
| `sort.sort_label` | `Sort` | `Sort` | `Sắp xếp` | `Sắp xếp` | keep |
| `sort.menu` | `Sort options` | `Sort options` | `Tùy chọn sắp xếp` | `Tùy chọn sắp xếp` | keep |
| `sort.toggle_order` | `Toggle order` | `Toggle order` | `Đổi thứ tự` | `Đổi thứ tự` | keep |
| `pagination.page` | `Page` | `Page` | `Trang` | `Trang` | keep |
| `pagination.prev` | `Previous` | `Previous` | `Trước` | `Trước` | keep |
| `pagination.next` | `Next` | `Next` | `Tiếp` | `Tiếp` | keep |
| `search_placeholder` | `Search…` | `Search…` | `Tìm kiếm…` | `Tìm kiếm…` | keep |
| `search.mode_global` | `Search across your library` | `Search across your library` | `Tìm trong toàn bộ thư viện` | `Tìm trong toàn bộ thư viện` | keep |
| `search.mode_recursive` | `Search this folder and its subfolders` | `Search this folder and its subfolders` | `Tìm trong thư mục này và các thư mục con` | `Tìm trong thư mục này và các thư mục con` | keep |
| `search.mode_folder` | `Search this folder only` | `Search this folder only` | `Chỉ tìm trong thư mục này` | `Chỉ tìm trong thư mục này` | keep |
| `search.switch_to_recursive` | `Switch to folder search` | `Switch to folder search` | `Chuyển sang tìm trong thư mục này và các thư mục con` | `Chuyển sang tìm trong thư mục này và các thư mục con` | keep |
| `search.switch_to_global` | `Switch to library-wide search` | `Switch to library-wide search` | `Chuyển sang tìm trong toàn bộ thư viện` | `Chuyển sang tìm trong toàn bộ thư viện` | keep |
| `cancel` | `Cancel` | `Cancel` | `Hủy` | `Hủy` | keep |
| `ok` | `OK` | `OK` | `OK` | `OK` | keep |
| `recent.col_last_played` | `Last played` | `Last played` | `Nghe gần đây nhất` | `Nghe gần đây nhất` | keep |
| `cache.label.metadata` | `Media information cache` | `Media information cache` | `Bộ nhớ đệm thông tin media` | `Bộ nhớ đệm thông tin media` | keep |
| `cache.label.files` | `File list cache` | `File list cache` | `Bộ nhớ đệm danh sách tệp` | `Bộ nhớ đệm danh sách tệp` | keep |
| `cache.label.covers` | `Covers and thumbnails` | `Covers and thumbnails` | `Ảnh bìa và hình thu nhỏ` | `Ảnh bìa và hình thu nhỏ` | keep |
| `cache.label.prefetch` | `Preloaded data` | `Preloaded data` | `Dữ liệu tải trước` | `Dữ liệu tải trước` | keep |
| `cache.label.fallback_engine` | `mpv.exe fallback engine` | `mpv.exe fallback engine` | `Trình phát dự phòng mpv.exe` | `Trình phát dự phòng mpv.exe` | keep |
| `song` | `{{count}} items` | `{{count}} items` | `{{count}} mục` | `{{count}} mục` | keep |
| `skip_segments.menu_open` | `Skip segments…` | `Skip segments…` | `Đoạn bỏ qua…` | `Đoạn bỏ qua…` | keep |
| `skip_segments.settings.mode` | `Mode` | `Mode` | `Chế độ` | `Chế độ` | keep |
| `skip_segments.settings.mode_auto` | `Automatic` | `Automatic` | `Tự động` | `Tự động` | keep |
| `skip_segments.settings.mode_manual` | `Ask me` | `Ask me` | `Hỏi tôi` | `Hỏi tôi` | keep |
| `skip_segments.settings.categories` | `Skip these categories` | `Skip these categories` | `Bỏ qua các loại này` | `Bỏ qua các loại này` | keep |
| `skip_segments.chapter_scan.folder` | `Chapter folder` | `Chapter folder` | `Thư mục chương` | `Thư mục chương` | keep |
| `skip_segments.chapter_scan.none` | `No folder` | `No folder` | `Không chọn thư mục` | `Không chọn thư mục` | keep |
| `skip_segments.chapter_scan.scan_row` | `Scan chapters` | `Scan chapters` | `Quét chương` | `Quét chương` | keep |
| `skip_segments.chapter_scan.scan` | `Scan now` | `Scan now` | `Quét ngay` | `Quét ngay` | keep |
| `skip_segments.chapter_scan.cancel` | `Stop` | `Stop` | `Dừng` | `Dừng` | keep |
| `skip_segments.chapter_scan.progress` | `Scan progress` | `Scan progress` | `Tiến độ quét` | `Tiến độ quét` | keep |
| `skip_segments.chapter_scan.progress_count_one` | `{{count}} of {{total}} files` | `{{count}} of {{total}} files` | `{{count}} / {{total}} tệp` | `{{count}} / {{total}} tệp` | keep |
| `skip_segments.chapter_scan.progress_count_other` | `{{count}} of {{total}} files` | `{{count}} of {{total}} files` | `{{count}} / {{total}} tệp` | `{{count}} / {{total}} tệp` | keep |
| `skip_segments.action.off` | `Off` | `Off` | `Tắt` | `Tắt` | keep |
| `skip_segments.action.ask` | `Ask me` | `Ask me` | `Hỏi tôi` | `Hỏi tôi` | keep |
| `skip_segments.action.auto` | `Auto skip` | `Auto skip` | `Tự bỏ qua` | `Tự bỏ qua` | keep |
| `skip_segments.category.intro` | `Intro` | `Intro` | `Mở đầu` | `Mở đầu` | keep |
| `skip_segments.category.outro` | `Outro` | `Outro` | `Kết thúc` | `Kết thúc` | keep |
| `skip_segments.category.recap` | `Recap` | `Recap` | `Tóm tắt` | `Tóm tắt` | keep |
| `skip_segments.category.sponsor` | `Sponsor` | `Sponsor` | `Quảng cáo` | `Quảng cáo` | keep |
| `skip_segments.category.preview` | `Preview` | `Preview` | `Xem trước` | `Xem trước` | keep |
| `skip_segments.category.other` | `Other` | `Other` | `Khác` | `Khác` | keep |
| `shortcuts.section_title` | `Keyboard shortcuts` | `Keyboard shortcuts` | `Phím tắt` | `Phím tắt` | keep |
| `shortcuts.press_keys` | `Press keys…` | `Press keys…` | `Bấm tổ hợp phím…` | `Bấm tổ hợp phím…` | keep |
| `shortcuts.not_set` | `Not set` | `Not set` | `Chưa đặt` | `Chưa đặt` | keep |
| `shortcuts.add_slot` | `Add another shortcut` | `Add another shortcut` | `Thêm tổ hợp` | `Thêm tổ hợp` | keep |
| `shortcuts.remove_slot` | `Remove this shortcut` | `Remove this shortcut` | `Xoá tổ hợp này` | `Xóa tổ hợp này` | spelling consistency (Xóa) |
| `shortcuts.locked` | `Locked by the app` | `Locked by the app` | `Ứng dụng khoá` | `Ứng dụng khóa` | spelling consistency (khóa) |
| `shortcuts.cell_label` | `{{command}}, shortcut {{index}}` | `{{command}}, shortcut {{index}}` | `{{command}}, tổ hợp {{index}}` | `{{command}}, tổ hợp {{index}}` | keep |
| `shortcuts.reset_all` | `Reset all` | `Reset all` | `Đặt lại tất cả` | `Đặt lại tất cả` | keep |
| `shortcuts.group.transport` | `Transport` | `Transport` | `Phát nhạc` | `Phát nhạc` | keep |
| `shortcuts.group.seek` | `Seek` | `Seek` | `Tua` | `Tua` | keep |
| `shortcuts.group.tracks` | `Tracks` | `Tracks` | `Luồng phát` | `Luồng phát` | keep |
| `shortcuts.group.volume` | `Volume` | `Volume` | `Âm lượng` | `Âm lượng` | keep |
| `shortcuts.group.speed` | `Speed` | `Speed` | `Tốc độ` | `Tốc độ` | keep |
| `shortcuts.group.delay` | `Delay` | `Delay` | `Độ trễ` | `Độ trễ` | keep |
| `shortcuts.group.video` | `Video` | `Video` | `Hình ảnh` | `Hình ảnh` | keep |
| `shortcuts.group.queue` | `Queue` | `Queue` | `Hàng đợi` | `Hàng đợi` | keep |
| `shortcuts.group.pip` | `Picture in picture` | `Picture-in-Picture` | `Hình trong hình` | `Hình trong hình` | match term used elsewhere in app |
| `shortcuts.group.library` | `Library` | `Library` | `Thư viện` | `Thư viện` | keep |
| `upload.title` | `Uploads` | `Uploads` | `Tải lên` | `Tải lên` | keep |
| `upload.count_one` | `{{done}} of {{count}} file` | `{{done}} of {{count}} file` | `{{done}} trên {{count}} tệp` | `{{done}} trên {{count}} tệp` | keep |
| `upload.count_other` | `{{done}} of {{count}} files` | `{{done}} of {{count}} files` | `{{done}} trên {{count}} tệp` | `{{done}} trên {{count}} tệp` | keep |
| `upload.show_details` | `Show details` | `Show details` | `Xem chi tiết` | `Xem chi tiết` | keep |
| `upload.hide_details` | `Hide details` | `Hide details` | `Thu gọn` | `Thu gọn` | keep |
| `upload.group_summary` | `{{done}}/{{total}} files` | `{{done}}/{{total}} files` | `{{done}}/{{total}} tệp` | `{{done}}/{{total}} tệp` | keep |
| `upload.group_expand` | `Expand {{name}}` | `Expand {{name}}` | `Mở rộng {{name}}` | `Mở rộng {{name}}` | keep |
| `upload.group_collapse` | `Collapse {{name}}` | `Collapse {{name}}` | `Thu gọn {{name}}` | `Thu gọn {{name}}` | keep |
| `upload.clear_finished` | `Clear completed` | `Clear completed` | `Xoá đã xong` | `Xóa mục đã xong` | clearer action; spelling consistency |
| `upload.pause_all` | `Pause all` | `Pause all` | `Tạm dừng tất cả` | `Tạm dừng tất cả` | keep |
| `upload.resume_all` | `Resume all` | `Resume all` | `Tiếp tục tất cả` | `Tiếp tục tất cả` | keep |
| `upload.cancel_all` | `Cancel all` | `Cancel all` | `Huỷ tất cả` | `Hủy tất cả` | spelling consistency (Hủy) |
| `upload.total_progress` | `Overall upload progress` | `Overall upload progress` | `Tiến trình tải lên tổng` | `Tiến trình tải lên tổng` | keep |
| `upload.add_files` | `Add files` | `Add files` | `Thêm tệp` | `Thêm tệp` | keep |
| `upload.menu_open` | `Open upload options` | `Open upload options` | `Mở thêm tùy chọn tải lên` | `Mở thêm tùy chọn tải lên` | keep |
| `upload.menu_file` | `Upload files` | `Upload files` | `Tải tệp lên` | `Tải tệp lên` | keep |
| `upload.menu_folder` | `Upload folder` | `Upload folder` | `Tải thư mục lên` | `Tải thư mục lên` | keep |
| `upload.menu_progress` | `View upload progress` | `View upload progress` | `Xem tiến trình tải lên` | `Xem tiến trình tải lên` | keep |
| `upload.button_busy` | `Upload files — {{active}} uploading, {{failed}} failed` | `Upload files: {{active}} uploading, {{failed}} failed` | `Tải tệp lên — {{active}} đang tải, {{failed}} lỗi` | `Tải tệp lên: {{active}} đang tải, {{failed}} lỗi` | replace em dash with colon |
| `upload.pause` | `Pause` | `Pause` | `Tạm dừng` | `Tạm dừng` | keep |
| `upload.resume` | `Resume` | `Resume` | `Tiếp tục` | `Tiếp tục` | keep |
| `upload.cancel` | `Cancel` | `Cancel` | `Huỷ` | `Hủy` | spelling consistency (Hủy) |
| `upload.retry` | `Retry` | `Retry` | `Thử lại` | `Thử lại` | keep |
| `upload.retry_all` | `Retry all` | `Retry all` | `Thử lại tất cả` | `Thử lại tất cả` | keep |
| `upload.hide_fab` | `Hide upload button` | `Hide upload button` | `Ẩn nút tải lên` | `Ẩn nút tải lên` | keep |
| `upload.speed` | `Speed` | `Speed` | `Tốc độ` | `Tốc độ` | keep |
| `upload.eta` | `Time left` | `Time left` | `Còn lại` | `Còn lại` | keep |
| `filters.fields.type.label` | `Type` | `Type` | `Loại` | `Loại` | keep |
| `filters.fields.type.example` | `type:flac, type:audio` | `type:flac, type:audio` | `loai:flac, loai:audio` | `loai:flac, loai:audio` | keep |
| `filters.fields.source.label` | `Source` | `Source` | `Nguồn` | `Nguồn` | keep |
| `filters.fields.source.example` | `source:drive` | `source:drive` | `nguon:drive` | `nguon:drive` | keep |
| `filters.fields.root.label` | `Root` | `Root` | `Thư mục gốc` | `Thư mục gốc` | keep |
| `filters.fields.root.example` | `root:My Drive` | `root:My Drive` | `root:My Drive` | `root:My Drive` | keep |
| `filters.fields.scope.label` | `Scope` | `Scope` | `Phạm vi` | `Phạm vi` | keep |
| `filters.fields.scope.example` | `scope:library` | `scope:library` | `phamvi:library` | `phamvi:library` | keep |
| `filters.fields.added.label` | `Added` | `Added` | `Ngày thêm` | `Ngày thêm` | keep |
| `filters.fields.added.example` | `added:2026-01-01` | `added:2026-01-01` | `ngaythem:2026-01-01` | `ngaythem:2026-01-01` | keep |
| `filters.fields.modified.label` | `Modified` | `Modified` | `Ngày sửa` | `Ngày sửa` | keep |
| `filters.fields.modified.example` | `modified:>=01/01/2026` | `modified:>=01/01/2026` | `ngaysua:>=01/01/2026` | `ngaysua:>=01/01/2026` | keep |
| `filters.fields.size.label` | `Size` | `Size` | `Dung lượng` | `Dung lượng` | keep |
| `filters.fields.size.example` | `size:10mb-100mb` | `size:10mb-100mb` | `dungluong:10mb-100mb` | `dungluong:10mb-100mb` | keep |
| `filters.fields.duration.label` | `Duration` | `Duration` | `Thời lượng` | `Thời lượng` | keep |
| `filters.fields.duration.example` | `duration:>3:30` | `duration:>3:30` | `thoiluong:>3:30` | `thoiluong:>3:30` | keep |
| `filters.fields.bitrate.label` | `Bitrate` | `Bitrate` | `Bitrate` | `Bitrate` | keep |
| `filters.fields.bitrate.example` | `bitrate:>=320` | `bitrate:>=320` | `bitrate:>=320` | `bitrate:>=320` | keep |
| `filters.fields.bitdepth.label` | `Bit depth` | `Bit depth` | `Độ sâu bit` | `Độ sâu bit` | keep |
| `filters.fields.bitdepth.example` | `bitdepth:24` | `bitdepth:24` | `bitdepth:24` | `bitdepth:24` | keep |
| `filters.fields.samplerate.label` | `Sample rate` | `Sample rate` | `Tần số lấy mẫu` | `Tần số lấy mẫu` | keep |
| `filters.fields.samplerate.example` | `samplerate:>=44.1khz` | `samplerate:>=44.1khz` | `samplerate:>=44.1khz` | `samplerate:>=44.1khz` | keep |
| `filters.fields.quality.label` | `Quality` | `Quality` | `Chất lượng` | `Chất lượng` | keep |
| `filters.fields.quality.example` | `quality:flac, quality:lossless` | `quality:flac, quality:lossless` | `chatluong:flac` | `chatluong:flac, chatluong:lossless` | add lossless example present in EN |
| `filters.fields.resolution.label` | `Resolution` | `Resolution` | `Độ phân giải` | `Độ phân giải` | keep |
| `filters.fields.resolution.example` | `resolution:1080p` | `resolution:1080p` | `dophangiai:1080p` | `dophangiai:1080p` | keep |
| `filters.fields.codec.label` | `Codec` | `Codec` | `Codec` | `Codec` | keep |
| `filters.fields.codec.example` | `codec:hevc` | `codec:hevc` | `codec:hevc` | `codec:hevc` | keep |
| `filters.fields.watched.label` | `Watched` | `Watched` | `Đã nghe` | `Đã nghe` | keep |
| `filters.fields.watched.example` | `watched:true` | `watched:true` | `danghe:true` | `danghe:true` | keep |
| `filters.fields.plays.label` | `Plays` | `Plays` | `Số lần nghe` | `Số lần nghe` | keep |
| `filters.fields.plays.example` | `plays:>5` | `plays:>5` | `solannghe:>5` | `solannghe:>5` | keep |
| `filters.fields.recent.label` | `Recent` | `Recent` | `Gần đây` | `Gần đây` | keep |
| `filters.fields.recent.example` | `recent:7` | `recent:7` | `gannay:7` | `gannay:7` | keep |
| `filters.fields.cover.label` | `Cover` | `Cover` | `Bìa` | `Ảnh bìa` | unify term 'Ảnh bìa' used in app |
| `filters.fields.cover.example` | `cover:true, missing:cover` | `cover:true, missing:cover` | `bia:true, missing:bia` | `bia:true, missing:bia` | keep |
| `filters.fields.lyrics.label` | `Lyrics` | `Lyrics` | `Lời` | `Lời` | keep |
| `filters.fields.lyrics.example` | `lyrics:true, missing:lyrics` | `lyrics:true, missing:lyrics` | `loi:true, missing:loi` | `loi:true, missing:loi` | keep |
| `filters.fields.subtitle.label` | `Subtitle` | `Subtitle` | `Phụ đề` | `Phụ đề` | keep |
| `filters.fields.subtitle.example` | `subtitle:true` | `subtitle:true` | `phude:true` | `phude:true` | keep |
| `filters.fields.duplicate.label` | `Duplicate` | `Duplicate` | `Trùng` | `Trùng` | keep |
| `filters.fields.duplicate.example` | `duplicate:true` | `duplicate:true` | `trung:true` | `trung:true` | keep |
| `filters.fields.artist.label` | `Artist` | `Artist` | `Nghệ sĩ` | `Nghệ sĩ` | keep |
| `filters.fields.artist.example` | `artist:"Son Tung"` | `artist:"Son Tung"` | `nghesi:"Son Tung"` | `nghesi:"Son Tung"` | keep |
| `filters.fields.album.label` | `Album` | `Album` | `Album` | `Album` | keep |
| `filters.fields.album.example` | `album:album name` | `album:album name` | `album:album name` | `album:album name` | keep |
| `filters.fields.year.label` | `Year` | `Year` | `Năm` | `Năm` | keep |
| `filters.fields.year.example` | `year:2020-2026` | `year:2020-2026` | `nam:2020-2026` | `nam:2020-2026` | keep |
| `filters.fields.genre.label` | `Genre` | `Genre` | `Thể loại` | `Thể loại` | keep |
| `filters.fields.genre.example` | `genre:pop` | `genre:pop` | `theloai:pop` | `theloai:pop` | keep |
| `filters.fields.path.label` | `Path` | `Path` | `Đường dẫn` | `Đường dẫn` | keep |
| `filters.fields.path.example` | `path:album/track` | `path:album/track` | `duongdan:album/track` | `duongdan:album/track` | keep |
| `filters.suggestions.field` | `Filter` | `Filter` | `Bộ lọc` | `Bộ lọc` | keep |
| `filters.suggestions.operator` | `Operator` | `Operator` | `Toán tử` | `Toán tử` | keep |
| `filters.suggestions.value` | `Value` | `Value` | `Giá trị` | `Giá trị` | keep |

## Verification notes

Validator run (real script output; compares decoded Markdown cells against raw JSON values):

```text
PASS file_exists: docs/i18n-copy-audit-proposal.md
PASS sections_and_headers: 2 sections present; exact 6-column header in both
PASS columns_6: 6 columns in all 1052 data rows
PASS unique_keys: 1052 data rows, keys unique, union=1052, missing_from_doc=0, extra_in_doc=0
PASS locale_key_parity: EN=1052, VI=1052, union=1052, missing_in_EN=0, missing_in_VI=0
PASS originals_vs_json: EN and VI original cells equal raw JSON values (1052/1052)
PASS placeholders_HTML_newlines: 0 mismatches across 129 placeholder-bearing keys (EN revised=0 bad, VI revised=0 bad); placeholder regex covers {{var}}, {var}, %s/%d, $t(...), HTML tags, newlines/tabs
PASS summary_counts: total=1052 (doc (1052,)), changed=196 (doc (196,)), kept=856 (doc (856,))
PASS group_counts: priority total/changed/kept=(510, 153, 357) (doc (510, 153, 357)); other=(542, 43, 499) (doc (542, 43, 499))
PASS reasons: all 856 kept reasons start with 'keep'; all 196 changed reasons do not start with 'keep'
VALIDATION_OK
```

## Source integrity

Only `docs/i18n-copy-audit-proposal.md` was created by this audit. No source, i18n JSON, config, test or other untracked file was edited, staged or deleted. Existing working-tree changes by the parallel session (including `src/locales/*/translation.json` and `src/search/filters/`) were left untouched.

```text
$ git status --short
 M src/locales/en/translation.json
 M src/locales/vi/translation.json
?? .agent/
?? docs/i18n-copy-audit-proposal.md
?? docs/player-mechanism-audit.md
?? docs/playerbar-duration-jump-audit.md
?? src/search/filters/

$ git diff --stat
 src/locales/en/translation.json | 47 +++++++++++++++++++++++++++++++++++++++++
 src/locales/vi/translation.json | 47 +++++++++++++++++++++++++++++++++++++++++
 2 files changed, 94 insertions(+)
```
