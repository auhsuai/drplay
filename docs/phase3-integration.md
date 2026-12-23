# Phase 3 — WebView2 DirectComposition visual integration (S0–S5)

Status: final integration (S5) on branch `phase3/webview2-visual-integration`
(based on mainline `de6dd04f`; no push). The main WebView2 window is hosted on a
UI-thread DirectComposition visual tree with the render-thread D3D11 video
visual composited below it; `DRPLAY_WEBVIEW_HOST=windowed` restores the legacy
windowed WebView2 path without code changes.

The low-level wry fork and tauri-runtime-wry hook are documented in
[`docs/phase3-wry-fork.md`](phase3-wry-fork.md). This file is the integration
architecture, verification matrix, limitations and rollback guide.

Phase 4 preview (off-by-default VRR/HDR capability detection + gated
presentation plans, plus documentation-only protected-content requirements) is
in [`docs/phase4-preview.md`](phase4-preview.md). It does not change the
default Phase 3 composition/presentation path.

## Slice history

| Slice | Commit | Summary |
|---|---|---|
| S0 | `46631f4d` | Vendor wry 0.57.0 + PR #1762 rebase and `tauri-runtime-wry` 2.12.2 `CompositionVisualTarget` provider hook under `src-tauri/vendor/`; `[patch.crates-io]` in `src-tauri/Cargo.toml`. |
| S1 | `710d646e` | UI-thread `composition_host.rs`: provider for label `main` only, `DCompositionCreateDevice3(None)` + `CreateTargetForHwnd(main, topmost=true)`, tree `root -> slide_parent -> webview_visual`, `DRPLAY_WEBVIEW_HOST=windowed` fallback, `teardown_host` on exit. |
| S2 | `d3c2fdee` | Render-thread video visual attached under the UI host's `slide_parent` through owned raw `IDCompositionVisual` handoff + UI-thread marshaling; hosted legacy interop + native swapchain paths; PiP/windowed keep their own target; ordered exit teardown. |
| S3 | `fd43a5a7` | wry composition drop target (`IDropTarget`, `AllowExternalDrop(true)`, `ICoreWebView2CompositionController3` forwarding) + Tauri `DragDropEvent` bridge; tao's top-level `FileDropHandler` revoked first; `RevokeDragDrop` on teardown. |
| S4 | `1932771a` | Visual tree `root -> [slide_parent -> [video_visual], webview_visual]`; native DComp `slide_parent` offsetY animation synced with DOM WAAPI via start/end IPC; theme window background (`window_backdrop.rs`); per-frame geometry tracker frozen during native slide; windowed fallback tracking preserved. |
| S5 | `908014fd` | Final real-app UAT, slide/video and PiP smoke, scoped verification, this document, and `docs/phase3-wry-fork.md` cross-reference. |
| S6 | this commit | Live-test polish: Sidebar/PlayerBar stay static/visible (no collapse or hide), WAAPI curtain clip in sync with the panel, pre-paint host marker, rounded physical hole == DComp rect, synchronous native snap + forced settle re-publish. |

The checks and manual runtime notes behind each slice are in
`docs/phase3-wry-fork.md`; S5 did not change production code (docs + S5 test
fixes only, if any).

## Thread ownership, marshaling and ordering

- **UI thread (COM STA) owns the host**: `MainCompositionHost` in a
  `thread_local!` (`MAIN_HOST`) owns `_device` (desktop device), `device2`,
  `target`, `_root`, `slide_parent`, `webview_visual`, the UI-side
  `attached_video` reference and `SlideState`. All tree-shape calls
  (`AddVisual` / `RemoveVisual` / `SetRoot`), `slide_parent` offset/animation
  calls (`SetOffsetY` / `SetOffsetY2`) and UI-device `Commit` happen on the UI
  thread.
- **Render thread owns D3D11/DXGI + its own DComp device**: video visual,
  swapchain/surface and content commits (`SetTransform` / `SetOffset*` /
  `SetContent` / swapchain present) stay on the render thread.
- **No COM marshaling / agile reference exists here**:
  `CoMarshalInterThreadInterfaceInStream` and `RoGetAgileReference` fail with
  `REGDB_E_IIDNOTREG` for `IDCompositionDevice2/Target/Visual`, and these
  objects report `IAgileObject = false`. DirectComposition objects are
  documented as not thread-bound and cross-device visual trees are supported;
  S1 verified raw cross-apartment calls at runtime.
- **Raw handoff**: the render thread creates the video visual, transfers one
  owned reference via `SendOwnedVisual` (`clone` -> `into_raw`; adopted with
  `from_raw` on the UI thread) and asks the UI thread to attach/detach through
  `AppHandle::run_on_main_thread` + a bounded reply channel
  (`HOST_OP_TIMEOUT = 1s`). A `HostedVideoVisual` guard owns the attached
  reference and detaches on drop (bounded; skipped once `ACCEPTING_OPS` is
  false).
- **Ordering**: UI device commits tree shape and `slide_parent` offset;
  render device commits the child visual's own properties/content. Both must
  commit for cross-device changes to appear.
- **Teardown order (load-bearing)**: `RunEvent::ExitRequested | Exit`:
  1. `composition_host::detach_video_for_exit()` on the UI thread: close
     `ACCEPTING_OPS`, remove the attached video visual from `slide_parent`,
     stop/reset the slide animation, commit. The render thread's later
     pipeline drop sees the closed gate and never marshals into the UI thread
     while it is blocked joining that thread.
  2. `player::teardown_for_exit()` joins the render thread; pipeline drop
     releases render-side references.
  3. `video_host::destroy()`.
  4. `composition_host::teardown_host()`: `SetRoot(None)` + commit + drop all
     host COM objects on the UI thread.
- **Stale-op guard**: a timed-out `attach_video_visual` sets a cancellation
  ticket so the still-queued UI closure refuses to attach after the caller
  already gave up. `set_composition_visual_offset` stays 0 because the S4
  slide moves only `slide_parent` (WebView2 visual never moves).

## Host visual tree

```
target (CreateTargetForHwnd(main, topmost=true), UI device)
  └─ root
       ├─ slide_parent          (bottom; S4 animates offsetY in DIP)
       │    └─ video_visual     (render thread DComp device, sole child)
       └─ webview_visual        (top; SetRootVisualTarget target for WebView2)
```

- `webview_visual` is handed to wry through the vendored
  `tauri-runtime-wry` provider hook before the main webview is built; wry
  creates a `CoreWebView2CompositionController`, calls
  `SetRootVisualTarget(webview_visual)` and subclasses the host HWND for
  bounds sync, focus/set-cursor and mouse/pointer forwarding.
- Only label `main` is hosted; `pip` and all other labels return `None` and
  stay on the ordinary windowed WebView2 path.
- `topmost=true` for the WebView2 target leaves the non-topmost slot free for
  the legacy windowed video path (`DRPLAY_WEBVIEW_HOST=windowed`, PiP or host
  setup failure); in hosted mode the render pipeline creates no target/root
  and attaches under `slide_parent` instead.
- The fixed DOM backdrop was removed in S4. `window_backdrop.rs` sets the
  **window-only** background color (`tauri::Window::set_background_color`,
  theme token `--player-bg-solid`, startup light `#f3f4f6`), while the WebView2
  controller background stays alpha 0 so the DComp video below is visible
  through transparent DOM holes.

## Now Playing slide (Option A) — and its honest limit

- `video_host_slide_start(direction, fromDip, toDip, durationMs)` creates an
  `IDCompositionAnimation` on the UI device approximating CSS
  `cubic-bezier(0.4,0,0.2,1)` (open, 8 cubic segments, max error ~0.0015) or
  `cubic-bezier(0.4,0,1,1)` (close, 4 segments, max error ~0.0016), applies it
  with `slide_parent.SetOffsetY(&animation)` and commits the UI device.
  `SetOffsetY` copies the animation and replaces any previous one, so rapid
  toggles supersede atomically. `SetAbsoluteBeginTime` is deliberately not
  used: DComp starts on the first frame after commit, the closest match to
  WAAPI. `video_host_slide_end(offsetDip)` snaps with `SetOffsetY2` + commit
  and removes the animation. Returns `true` when hosted, `false` for
  windowed/PiP/absent host or animation failure (frontend falls back).
- Frontend `NowPlayingOverlay` / `useVideoSurfaceGeometry`: one start IPC at
  slide start, then WAAPI on the DOM panel; while the native/pending slide
  runs, per-frame rect tracking is frozen and the resting base rect
  (`box rect - <main> origin`, invariant under the ancestor translate) is sent
  once. Windowed fallback re-arms per-frame tracking when start resolves
  false.
- **Static Home chrome (S6, owner direction)**: Sidebar and PlayerBar are NOT
  hidden, faded, translated or collapsed while Now Playing opens — they stay
  exactly as on Home (visible, unchanged layout/position/opacity) and the Now
  Playing panel simply slides over them. PlayerBar's grid slot keeps the fixed
  98px layout height (the old `h-0`/`opacity-0`/700ms collapse is gone; the
  editor-tab rAF slot/height path is unchanged and owns editor tabs only).
  React keeps `aria-hidden`/`inert` + `pointer-events-none` on the covered
  PlayerBar while Now Playing is open. The curtain clip still clips the whole
  Home shell (including the static sidebar/PlayerBar) above the sliding panel
  top edge, so Home is revealed/covered in step with the panel.
- **Curtain clip (S6)**: the `.drplay-curtain-shell` clip-path is animated by
  WAAPI in the same insertion effect/tick as the panel translate (same
  duration/easing/fill; percent inset keyframes derived from
  `fromOffsetDip`/`toOffsetDip`, avoiding Chromium's composited clip-path px
  desync). Rapid toggles cancel/replace the previous clip from the current
  panel offset; finish/cancel/unmount cancels the WAAPI clip after publishing
  the final CSS vars, and the `--drplay-curtain-top` rule remains the
  no-WAAPI/reduced-motion fallback. `html.drplay-host-visible` is applied in a
  `useLayoutEffect` so the transparency/curtain rules are live before the
  first paint of the open slide. This removes the lagging clip / passive
  marker ghost-header frames so Home is clipped at the exact panel top on
  every frame. The black top-corner occlusion seen in an intermediate live
  test came from the reverted experimental sidebar/PlayerBar fade/translate
  override (the sidebar was shifted left/faded over the transparent
  host-visible root, leaving a dark top-left gap in the revealed Home strip);
  with that override removed, live last-frame captures show a uniform
  full-width Home curtain strip above the panel and no corner occlusion over
  the video.
- **Video rect/hole and settle (S6)**: the `<main>`-relative stage hole is
  published from the SAME rounded physical-pixel rect (`toPhysicalRect`) the
  DComp visual displays, converted back to CSS px, so hole and video edges
  agree exactly at fractional layout/DPR. `finishVideoHostSlide` snaps
  synchronously when the handled value is a boolean or an already-resolved
  start handle (a pending handle snaps on resolution); when that native snap
  runs it requests one forced settle re-publish (bypasses the physical-rect
  dedupe once) so base rect, hole and `slide_parent` settle together; the
  normal T3 dedupe still holds afterwards and windowed/reduced-motion/no-WAAPI
  paths still snap without a native animation.
- **Best-effort skew limit**: the DComp animation and the DOM WAAPI animation
  are still started independently by the same JS tick (IPC round trip +
  UI-thread commit + first-DComp-frame latency versus WAAPI start). There is
  no per-frame clock sync and no `SetAbsoluteBeginTime`; any visible skew
  between the video visual and the DOM panel during the ~280 ms slide is
  bounded to that startup difference and is **not measured**. S6 deliberately
  does not wait for the DComp start ack before creating the WAAPI animation
  (would stall the DOM slide on every open/close, including windowed/PiP
  where no native slide runs, and risks a frozen first frame). The settle is
  now exact (snap + forced rect/hole re-publish); the mid-slide start skew
  remains best-effort and unverified on the real UI. Rapid toggles replace the
  animation without an end snap; windowed/PiP keep DOM-tracked per-frame
  rects.
- PiP never gets a native slide (it has no host); its start command returns
  `false`.

## Fallback switch, PiP and windowed path

- Environment override: `DRPLAY_WEBVIEW_HOST=windowed` (trimmed,
  case-insensitive) forces the windowed WebView2 controller for the main
  window. Unset/empty/`composition`/unknown values keep composition as the
  default. Requires a process restart (read once at provider registration).
- Host setup failure falls back to windowed once (`HOST_FAILURE_LOGGED`); a
  failed commit after `SetRootVisualTarget` is logged as an error (no automatic
  fallback after creation).
- PiP window (`pip` label) is always windowed; `should_host_label` only
  matches `main`. Retarget main <-> PiP detaches/attaches the video visual
  under the persistent main host `slide_parent` or builds the PiP's own
  windowed DComp target; main's host tree is never touched by retarget.
- `DRPLAY_WEBVIEW_HOST=windowed` also uses the window background color and the
  same frontend geometry tracking; S3/S4 verified windowed drop and window
  background pixels.

## Rollback plan

1. **Operational switch (no rebuild)**: set `DRPLAY_WEBVIEW_HOST=windowed` and
   restart the app. PiP is already windowed.
2. **Full git rollback**: on this branch, revert the stack in reverse order
   (`git revert 1932771a fd43a5a7 d3c2fdee 710d646e 46631f4d`; S4 -> S0). S0
   removes the vendored wry/`tauri-runtime-wry` crates and `[patch.crates-io]`
   so it must be reverted last. Reverting only S4 removes the slide/backdrop
   integration while keeping the S1-S3 host/drop path; reverting S2/S3 needs
   S1 host behavior re-checked (S1 keeps both target slots coexisting and the
   windowed fallback).
3. **Branch-level**: the branch is based on mainline `de6dd04f` and has not
   been pushed; merging is a fast-forward/merge decision for the owner.

## S5 UAT matrix (debug binary, composition default unless stated)

Environment note: the UAT ran on a live Windows desktop where the owner's
fullscreen game/app held the foreground and cursor clip (`SetCursorPos`
returned false with `GetLastError=0`, cursor hidden at the screen centre) and
the foreground bounced between the game and the terminal. Real `SendInput`
was used where a foreground slot existed; Win32 `PostMessage` to the real host
HWND (and, for windowed, the WebView2 child HWND) was used for deterministic
message-path checks. CDP was used only to observe DOM/events and invoke Tauri
commands — never as input injection proof.

| Item | Result | Evidence |
|---|---|---|
| Mouse move | PASS | Posted `WM_MOUSEMOVE` host (700,520)/(720,530) -> DOM `mousemove`, lastMove exact (720,530); composition subclass -> `SendMouseInput` path. Real `SetCursorPos` moves also landed once when app held foreground. |
| Left click | PASS | Posted `WM_LBUTTONDOWN/UP` at (100,520) -> DOM mousedown/mouseup/click at (100,520) target `s5-pad`; right-click/aux/capture verified with real `SendInput` as well. |
| Double-click | PASS | Posted `WM_LBUTTONDOWN/UP` + `WM_LBUTTONDBLCLK` + `UP` -> click detail 1,2 + `dblclick` at (110,212) target `s5-dbl`. (Real `SendInput` double click was not cleanly observed because the foreground race shifted the second click.) |
| XButton | PASS | Posted `WM_XBUTTONDOWN/UP` (XBUTTON1) -> `auxclick` button 3; earlier real `SendInput` XButton1 -> `auxclick` button 3 at target `s5-aux`. |
| Mouse capture | PASS | Posted down (300,520) + `WM_MOUSEMOVE` MK_LBUTTON to (1400,520) + up -> mouseup x=1400; real `SendInput` drag outside client also delivered mouseup at x=1400 with `buttons=0`. |
| Mouse leave | PASS | Posted `WM_MOUSELEAVE` -> DOM `mouseout` (relatedTarget null) + `mouseleave`; real `SendInput` move outside client also produced `mouseout-null`/`mouseleave`. |
| Wheel (V/H) | PASS | Posted `WM_MOUSEWHEEL`/-120 and `WM_MOUSEHWHEEL`/-120 at (480,212) -> DOM `wheel` dy=+100 and dx=-100 at target `s5-wheel`. |
| Cursor shapes | PASS | While app held foreground + posted hover: `GetCursorInfo` handles: pointer -> hand (`65567`), text -> ibeam (`65541`), crosshair -> cross (`65545`), grab -> custom/runtime bitmap (`88083527`, "other"), `cursor:none` -> `hCursor=0`, `flags=0`, `showing=false`, default -> arrow (`65539`). `WM_SETCURSOR` host subclass path returned the same cursor. |
| Focus click + WM_SETFOCUS | PASS (with caveat) | Posted click on input -> DOM `focusin`, `activeElement=s5-input`; `GetFocus` for the app thread (attached input) = WebView2 hidden child HWND, `GetActiveWindow` = main HWND (host subclass `MoveFocus(PROGRAMMATIC)`). Posted `WM_SETFOCUS` (0x0007) was accepted by the subclass without error; DOM `activeElement` remained `BODY` (document-level focus; MoveFocus has no direct DOM event). |
| Keyboard input | PASS | Real `SendInput` keys `tieengs` while app held foreground reached the focused input: 7 keydown/input events, value `tieengs`; `WM_CHAR` `abc123` -> value `abc123`; Unicode `tiếng Việt có dấu` -> exact UTF-16 (U+1EBF) in input value, no mojibake. |
| App accelerator policy: F5 | PASS | Posted `WM_KEYDOWN VK_F5` reached WebView2's native `AcceleratorKeyPressed` handler (installed on the composition controller): plain browser refresh was suppressed and the app's ordered reload ran — page reloaded and the log shows `[player] video surface acquired` again after reload (11:49:52). `README`/unit tests cover the chord classifier. |
| App accelerator policy: Esc / Tab | PASS | Esc `keydown Escape` reached page; Tab moved DOM focus from `#s5-input` to `#s5-input2`. |
| App accelerator policy: Ctrl+F / Ctrl+A | UNVERIFIED (real modifier chord) | Posted Ctrl+A sequence reaches page as `Control`, `a` with `ctrl:false` (PostMessage cannot set async key state); no find UI opened and page stayed on `http://localhost:1420/`; `[keys] browser accelerator keys disabled (readback=0)` is logged at startup and classifier/action unit tests cover the policy. A real `SendInput` Ctrl+A/Ctrl+F run was blocked when the test instance was closed; do not claim real-chord verification. |
| Vietnamese Telex IME (real OS) | UNVERIFIED | App UI thread started on `en-US` HKL `0x04090409`; switching the thread to `vi-VN` `0x042A042A` via `WM_INPUTLANGCHANGEREQUEST` and typing real `tieengs` produced plain ASCII `tieengs` with no `composition*` events (the installed NgoSen TSF IME `{FEF335C1-...}` did not activate on the existing WebView2); Alt+Shift did not switch the layout. Unicode glyph output itself is PASS above. Spike `9dabeef4` recorded live Telex composition `tiếng` on this machine earlier; S5 could not reproduce it in this session. |
| Native context menu (right click) | PASS | Posted right click on `#s5-ctx` -> DOM `contextmenu` (screenX 513/screenY 611) with app global `defaultPrevented=true`; injected handler invoked real `show_context_menu` Tauri command -> Win32 popup class `#32768` (hwnd `17304530`, 211x79 at screen 516,614, screenshot `menu-ctx.png` shows the 3 items + disabled state); posting `WM_KEYDOWN VK_ESCAPE` to the menu dismissed it and resolved `null`. Host logged `SetForegroundWindow` failure (foreground lock) but menu still opened/operated. |
| Drag-drop real OLE file | UNVERIFIED in S5 session | Live OLE `DoDragDrop` + `SendInput` cursor movement is blocked by the owner's fullscreen app holding foreground/cursor capture; S5 did not obtain a clean drop run. The code path is unchanged since S3 (`fd43a5a7`), where a real OLE drag source delivered `tauri://drag-enter/over/drop` with the dropped file path and DOM drag events in composition mode on this app, with windowed fallback verified and no navigation/errors. Re-run S3's smoke (`spike/phase3-webview2/tools/e2e.mjs` pattern adapted to DrPlay) when the desktop is idle. |
| Resize | PASS (smoke page) | Composition-hosted debug app on minimal static smoke page: `SetWindowPos` client 1024x768 -> 900x620: DOM `innerWidth/Height` = 900x620, DOM blue marker and window background green pixels intact; restore -> 1024x768 DOM. (`useVideoSurfaceGeometry` rect sync on resize/DPI and `VideoSurface.*` tests cover the real-app tracker.) |
| PiP windowed | PASS (minimal page live) / UNVERIFIED (real `PipWindowView`) | On the composition debug app with red video playing in main: Tauri `plugin:webview|create_webview_window` created `DrPlay PiP` (480x300) windowed alongside the surviving main host; `video_surface_retarget_to_pip_cmd` -> PiP pixels red `[254,0,0]`, main video area green `[0,255,0]`; `video_surface_retarget_to_main_cmd` -> main red, PiP green; `pip_window_close_cmd` closed PiP (`find 'DrPlay PiP'`=0), main CDP alive and main video still red. Real `PipWindowView` flow was not driven (minimal page carries no PiP UI); PiP suites pass. |
| Windowed fallback (`DRPLAY_WEBVIEW_HOST=windowed`) | PASS | Log: `DRPLAY_WEBVIEW_HOST=windowed: main webview stays windowed` and no DComp host line. Real Win32 input to windowed WebView2 child `Chrome_WidgetWin_1`: posted click focused `#w-input` + `WM_CHAR` `win-abc` -> value `win-abc`; resize 900x620 (DOM 900x620) -> restore 1024x768 (DOM 1024x768) with window bg `#00ff00` pixel; right click -> DOM `contextmenu`. Windowed file drop not re-run in S5 (S3 evidence). |
| Slide / video smoke | PASS (native visual on minimal page) | Composition debug app + real mpv (`red.mp4`) on a minimal transparent smoke page: video pixels `[254,0,0]` in rect (120,320,420,220), window bg `#00ff00`, blue DOM marker at (20,20). `video_host_slide_start('open',0,-200,1500)` -> mid: video red at upper pixel (330,270), old position green, DOM marker `[0,0,255]`, DOM viewport `[1024,768]` unchanged; end: same (video moved -200 DIP, DOM fixed, window bg exposed). `slide_end(-200)` + close `-200 -> 0` restored red at original rect and green above; `slide_end(0)` ok; invalid direction rejected (`invalid slide direction 'bogus'`). Real Now Playing slide smoothness / WAAPI-DComp skew **UNVERIFIED** pending owner live test. |

## S5 scoped verification

All commands scoped to the touched areas (no full suite / full build):

- `cargo check --manifest-path src-tauri/Cargo.toml` — PASS (exit 0).
- `cargo test --manifest-path src-tauri/Cargo.toml composition_host` — 13 passed, 0 failed (968 filtered out; `src/main.rs` 0 tests), exit 0.
- `cargo test --manifest-path src-tauri/Cargo.toml window_backdrop` — 3 passed, 0 failed (978 filtered out), exit 0.
- `cargo test --manifest-path src-tauri/Cargo.toml player::render` — 64 passed, 0 failed (917 filtered out), exit 0.
- `cargo test --manifest-path src-tauri/vendor/wry/Cargo.toml --lib` — 13 passed, 0 failed, exit 0 (generated `src-tauri/vendor/wry/Cargo.lock` was removed, not committed).
- `npx vitest run <S4/S5 touched + adjacent suites>` — first run: 33 files / 459 tests, 455 passed, 4 tests failed as 15s timeouts in 3 PiP suites (`index.pipState.chapters`, `index.pipState.handoff`, `index.pipState.volume`) while cargo test was compiling concurrently; rerun of those 3 files alone: 14/14 passed (exit 0). `NowPlayingOverlay*`, `VideoSurface*`, `NowPlayingView*`, `VideoPlayerBar`, `AppShell`, `videoHost`, `windowBackdrop`, `useTheme`, `index.hostTransparency` suites all passed.
- `cmd /c "npx tsc --noEmit"` — PASS (exit 0).
- `npx eslint <touched TS/TSX files>` — PASS (exit 0; 14 files).

(Vitest suite list: `NowPlayingOverlay*`, `VideoSurface*`, `NowPlayingView*`,
`VideoPlayerBar`, `AppShell`, `videoHost`, `windowBackdrop`, `useTheme`,
`index.hostTransparency`, PiP `index.pipState.*`, `useAppLifecycle.pipReconcile`,
`PipWindow*`, `PipSeekBar`, `PipVolumeSlider`, `usePipController/*`,
`usePipSeekDrag`.)

## Known limitations / unverified

- **Mixed-DPI / non-100% scaling**: only 100% (96 DPI) tested live; the DComp
  push offset uses `GetDpiForWindow/96` and slide values are DIP, but
  mixed-monitor `WM_DPICHANGED`/`ScaleFactorChanged` behavior is unit-tested
  only.
- **Touch / pen**: wry PR #1762 forwards `WM_POINTER*` via `SendPointerInput`;
  not exercised in S5 (no touch/pen hardware in UAT).
- **Accessibility / UIA**: the composition-hosted WebView2 has no child HWND
  text surface; UI Automation / screen-reader behavior was not measured.
- **Drag image**: `IDropTargetHelper` is not implemented, so the Windows drag
  ghost may be missing over the composition target (same limitation as
  windowed wry); drop itself works.
- **Real Now Playing slide smoothness**: native DComp animation + WAAPI sync
  skew not measured on the real Now Playing UI; only the native animation
  pixels on a minimal page and unit tests cover it. S6 made the settle exact
  (snap + forced rect/hole re-publish) and removed the curtain/clip and
  PlayerBar layout-pop artefacts, but the start-of-slide DComp/WAAPI startup
  skew remains best-effort. Owner live test required.
- **Vietnamese Telex IME / Ctrl chords real-chord UAT**: blocked by the live
  desktop foreground/cursor lock in S5 (see matrix); Unicode output and key
  forwarding verified, real Telex composition not reproduced.
- **WebView2 runtime version**: only the runtime installed on this machine was
  tested (debug app; runtime version not pinned for the composition path beyond
  the environment-10/3 fallbacks). `tauri.conf.json` still uses the
  `downloadBootstrapper` mode for bundles.
- **wry fork upstream drift**: PR #1762 is unmerged in wry 0.57.0; every wry
  upgrade needs the rebase/re-verification procedure in
  `docs/phase3-wry-fork.md`. `tauri-runtime-wry` is a private runtime crate.
- **PiP**: always windowed; retarget between main (hosted) and PiP verified on
  the minimal smoke page; the full real `PipWindowView` UI flow was not driven
  live in S5 (unit/PiP suites cover it).
- **Live UAT environment**: cursor/input checks were partly `PostMessage`
  based because the owner's fullscreen app held the desktop; repeat the S3
  OLE drop and real-chord keyboard/IME checks on an idle desktop before
  merging if those must be green.
