# Phase 3 — vendored wry fork and tauri-runtime-wry hook

Status: S4 (composition host + video visual + drag-drop + Now Playing slide/backdrop integration for the main WebView2).
Sources: spike worktree `D:\drplay-phase3-spike` (branch `spike/phase3-webview2-visual`, commit `9dabeef4`), upstream wry 0.57.0 (crates.io), upstream Tauri PR #1762.

## What is vendored

Two crates are vendored under `src-tauri/vendor/` and wired through `[patch.crates-io]`
in `src-tauri/Cargo.toml`:

| Crate | Version | Upstream base | Local changes |
|---|---|---|---|
| `wry` | 0.57.0 | crates.io 0.57.0 + PR #1762 | composition drag-drop target (S3) on top of PR #1762 |
| `tauri-runtime-wry` | 2.12.2 | crates.io 2.12.2 | composition-visual provider hook |

Copied from the spike with `target/`, `Cargo.lock`, `.cargo-ok`, `Cargo.toml.orig` excluded
(and the stray `.git` directory removed from the wry copy). The normalized `Cargo.toml`
files are kept because `[patch]` builds from them directly. The wry `Cargo.toml` keeps
`Win32_UI_Input_Pointer` (needed by `src/webview2/composition.rs` pointer forwarding).
The wry source matches the spike's rebased copy byte-for-byte; its comments are valid
UTF-8 (the earlier `�?` display was a PowerShell console rendering artifact, not file
content). No comment cleanup was needed.

### Carried wry diff (PR #1762)

- `src/webview2/composition.rs` (~603 lines): WebView2 DirectComposition hosting.
  - `register_composition_visual_target(hwnd: isize, visual: IUnknown)`: thread-local,
    per-HWND, consume-once registry (`PENDING_VISUAL_TARGETS`) for embedders that build
    the `WebViewBuilder` internally. `take_registered_visual_target` consumes it;
    a builder-supplied target wins.
  - `create_composition_controller`: `CreateCoreWebView2CompositionController` via
    environment-10 options (incognito/profile/background color) with environment-3
    fallback, then `SetRootVisualTarget(visual)`.
  - `attach_host_subclass`: subclasses the host HWND for bounds sync (`WM_SIZE`),
    focus (`WM_SETFOCUS`/`WM_ENTERSIZEMOVE`), position notify (`WM_MOVE`/`WM_MOVING`),
    cursor (`WM_SETCURSOR`), mouse forwarding (`SendMouseInput`, capture/leave/wheel/
    X-buttons), touch/pen forwarding (`SendPointerInput`), and teardown on
    `WM_DESTROY`/`COMPOSITION_DESTROY_MESSAGE`.
  - S3 drag-drop (see below): `CompositionDropTarget` OLE `IDropTarget` registered on
    the host HWND; `AllowExternalDrop(true)`; forwards all four callbacks to
    `ICoreWebView2CompositionController3` and bridges file drops to the wry/Tauri
    drag-drop handler; `RevokeDragDrop` on host teardown.
- `src/lib.rs`: re-exports `register_composition_visual_target` and
  `set_composition_visual_offset`; adds `WebViewBuilderExtWindows::with_composition_visual_target(IUnknown)`
  and the `composition_visual_target` platform attribute.
- `src/webview2/mod.rs`: consumes the registry/builder target; `hwnd = parent` (no
  container child window); creates the composition controller; attaches the host
  subclass; routes the drag-drop handler to composition mode instead of the windowed
  `DragDropController`; skips host `SetWindowPos`/`ShowWindow` in composition mode;
  rejects `reparent` with `UnsupportedWindowHandle`; `Drop` detaches the host subclass.
- `src/webview2/drag_drop.rs`: only visibility change — `DragDropTarget::iterate_filenames`
  is `pub(crate)` so the composition target reuses the same CF_HDROP extraction.
- `Cargo.toml`: enables `Win32_UI_Input_Pointer`.

### Local tauri-runtime-wry delta

`src-tauri/vendor/tauri-runtime-wry/src/lib.rs` adds a Windows-only hook:

- `CompositionVisualTarget { visual: IUnknown, on_webview_created: Option<Box<dyn FnOnce()>> }`
  with `new(visual)` and `with_on_webview_created(callback)`.
- `CompositionVisualProvider = dyn Fn(&str, isize) -> Option<CompositionVisualTarget> + Send + Sync`.
- `set_composition_visual_provider(Box<CompositionVisualProvider>) -> bool` stores the
  provider in a `OnceLock` (first registration wins; called before the Tauri builder).
- In the free `create_webview` function (the single path used by config windows and
  runtime-created windows such as PiP), right after `PendingWebview` is destructured
  and before `WebViewBuilder`/`wry::WebViewBuilder::build` runs:
  `prepare_composition_target(window, &label)` calls the provider with `(label, hwnd)`,
  and on `Some(target)` calls `wry::register_composition_visual_target(hwnd, visual)`.
- After `webview_builder.build(&window)` succeeds (i.e. after wry called
  `SetRootVisualTarget` and set bounds/visibility), the target's `on_webview_created`
  callback runs on the UI thread. This is where the app commits its DirectComposition
  device (required by WebView2 docs: "The app needs to commit on its device setting the
  RootVisualTarget property").
- No provider or a `None` return leaves the default windowed path completely untouched.
  Non-Windows builds are unchanged.

## S1 app integration (`src-tauri/src/composition_host.rs`)

- Provider is registered at the very start of `tauri_app_lib::run()`, before
  `tauri::Builder` builds config windows.
- `DRPLAY_WEBVIEW_HOST=windowed` (trimmed, case-insensitive) forces windowed WebView2.
  Unset/empty/`composition`/unknown -> composition (default).
- Only the `"main"` label is hosted; `"pip"` and any other label return `None` ->
  windowed.
- On the UI/STA thread the host creates `DCompositionCreateDevice3(None)` +
  `CreateTargetForHwnd(main_hwnd, topmost=true)` + `root -> slide_parent ->
  webview_visual` and commits the initial tree. It passes `webview_visual` (as
  `IUnknown`) to wry and commits again from the post-create callback.
  - `topmost=true` is deliberate: windows allow one topmost and one non-topmost target
    per HWND, and the existing S3 video path (`player/render/composition/draw.rs`) owns
    the non-topmost target (`CreateTargetForHwnd(hwnd, false)`) on the main HWND. Both
    slots coexisting was verified in the runtime check; S2 merges the video visual into
    this tree and removes the separate video target.
- Setup failures are logged once (`HOST_FAILURE_LOGGED`) and the provider returns
  `None`, so wry creates a windowed webview (controlled fallback).
- `teardown_host()` is called from `RunEvent::ExitRequested | Exit` (Windows):
  `target.SetRoot(None)` + commit, then the host COM objects are dropped on the UI
  thread.
- The host lives in a `thread_local!` because windows-rs COM interfaces are not
  `Send`/`Sync`; all host COM calls happen on the UI thread. S1 needs no cross-thread
  COM marshaling.

## S2 app integration (video visual under the UI host)

- `composition_host.rs` exposes a cross-thread bridge: `HOSTED_HWND` (0 = no
  host: windowed env, host setup failed, or torn down) and `ACCEPTING_OPS`
  atomics plus `attach_video_visual` / `HostedVideoVisual` (detach on drop).
  All UI-device structural mutations (`slide_parent.AddVisual` for the sole
  video child, `RemoveVisual`, `Commit`) run on the UI thread through
  `AppHandle::run_on_main_thread` with a bounded reply channel
  (`HOST_OP_TIMEOUT = 1s`). The only raw handoff is an owned `IDCompositionVisual`
  reference (`SendOwnedVisual`: `clone` -> `into_raw` -> `from_raw`), justified
  by DirectComposition's documented non-thread-bound objects / cross-device
  visual trees and S1's runtime check; a cancellation ticket stops a timed-out
  attach from attaching after the caller has already failed.
- `player/render/composition/draw.rs` still creates its own D3D11/DXGI + render
  DComp device + `video_visual` + swapchain/surface on the render thread, but in
  hosted mode creates NO target/root: `attach_video_visual` inserts the visual
  as the only child of `slide_parent` and returns `HostedVideoVisual`, whose
  Drop detaches on the UI thread. Both the native swapchain and legacy interop
  surface paths support hosted mode; `DRPLAY_WEBVIEW_HOST=windowed`, host setup
  failure, PiP, and headless tests keep the old `CreateTargetForHwnd(hwnd, false)`
  path. Render-device commits apply the visual's transform/offset/content; the
  UI-device commit applies tree shape/slide offset (documented cross-device
  commit rule).
- Retarget: `apply_retarget` drops the old pipeline first; hosted main detaches
  from `slide_parent` while the UI host tree (`root -> [slide_parent ->
  [video_visual], webview_visual]`) persists, PiP drops/rebuilds its own windowed target, and
  rollback goes through the same `build_pipeline`/`Composition` path so
  main-hosted vs pip-windowed shape is chosen from the shared state.
- Exit order (`lib.rs` RunEvent `ExitRequested|Exit`): `detach_video_for_exit`
  (UI thread: close attach gate + `RemoveVisual` + commit) -> `player::teardown_for_exit`
  (joins render thread; pipeline drop skips marshaling because the gate is
  closed) -> `video_host::destroy` -> `teardown_host` (`SetRoot(None)` + commit +
  drop host COM objects).
- Verified by pure unit tests (hosted/windowed selection, attach gate,
  `slide_parent` z-order/attach-detach/retarget/exit model) and live debug-app
  smoke in both composition and `DRPLAY_WEBVIEW_HOST=windowed` modes (red video
  pixel through a transparent WebView2 hole under a green DOM bar, clean exit
  while playing).

## S3 app integration (composition drag-drop)

- App drop usage: `src/ui/components/UploadDropZone.tsx:27-29,419` listens only to
  Tauri 2 `getCurrentWebview().onDragDropEvent` (payload types `enter`/`over`/`drop`/
  `leave`, per-file paths and physical position). There is no HTML5 DOM `drop`
  listener in the app. So composition drop must (a) still enable WebView2 DOM drop
  forwarding per the WebView2 contract and (b) bridge file drops to the existing wry
  `DragDropEvent` handler that Tauri turns into those events.
- `webview2/mod.rs`: when `is_composition`, the `attributes.drag_drop_handler` is
  passed to `composition::attach_host_subclass`; the windowed branch keeps its old
  `SetAllowExternalDrop(false)` + `DragDropController` unchanged (PiP and
  `DRPLAY_WEBVIEW_HOST=windowed` keep the windowed path).
- `composition::attach_host_subclass`: casts `ICoreWebView2Controller4` and calls
  `SetAllowExternalDrop(true)`; casts `ICoreWebView2CompositionController3`; builds
  `CompositionDropTarget` (host HWND, controller, comp3, optional wry handler as
  `Rc<dyn Fn(DragDropEvent) -> bool>`). Before `RegisterDragDrop(parent, &target)` it
  calls `RevokeDragDrop(parent)`: **tao 0.37 registers its own `FileDropHandler` on
  every top-level window by default** (tao `platform_impl/windows/window.rs:1152-1181`),
  so the host HWND already has a target (`DRAGDROP_E_ALREADYREGISTERED`). Replacing it
  mirrors how the windowed path replaces WebView2's own target on its child HWND.
  `RegisterDragDrop` failures are logged and do not fail webview creation.
- OLE apartment: tao calls `OleInitialize(None)` while creating the window on the UI
  thread (same thread that creates the webview and runs `RegisterDragDrop`);
  wry's `CoInitializeEx(STA)` is a no-op when already initialized. Register failure
  `E_OUTOFMEMORY` (the symptom of COM without OLE) would be logged by
  `log_drop_error`; live smoke on the real app showed no such error.
- `CompositionDropTarget` (in `composition.rs`) maps every OLE screen point:
  `ScreenToClient(host)` -> subtract `ICoreWebView2Controller::Bounds()` origin
  (physical px) -> subtract DComp visual offset in DIP (`* GetDpiForWindow/96`,
  rounding; invalid DPI falls back to 1.0, non-finite offset to 0). The pure helper
  `map_host_point_to_webview` has unit tests covering identity, bounds origin,
  slide offset at 100%/125% DPI, and invalid inputs.
- Forwards `DragEnter`/`DragOver`/`DragLeave`/`Drop` to
  `ICoreWebView2CompositionController3` on the UI thread with WebView2 client
  points. When a wry handler is present, file drops are also extracted from
  `CF_HDROP` (shared `DragDropTarget::iterate_filenames`) and delivered as
  `DragDropEvent::{Enter,Over,Leave,Drop}` with the same webview-relative physical
  position, setting `DROPEFFECT_COPY` for files (like the windowed path). Non-file
  drags still go to the DOM only. `DragOver`/`Leave`/`Drop` reset the enter state.
- `S4` hook: `set_composition_visual_offset(hwnd, x_dip, y_dip)` (re-exported from
  wry) records the DIP offset the app applies to the composition visual (e.g. slide
  up -140 DIP). Default is `(0, 0)` and it is cleared on host teardown. In the S4
  implementation the slide animates ONLY `slide_parent` (the DComp video visual);
  the WebView2 visual is a sibling above it and the DOM panel keeps its own WAAPI
  slide, so WebView2 client bounds/pointer coordinates do NOT shift and the offset
  stays 0 (do not call it unnecessarily).
- Cleanup: the target (and handler) lives in `CompositionHost`; on
  `WM_DESTROY`/`COMPOSITION_DESTROY_MESSAGE` the subclass calls `RevokeDragDrop(host)`
  once (ignoring `DRAGDROP_E_INVALIDHWND`), clears the visual offset entry, removes
  the cursor handler and drops the box (releasing comp3/controller references).
  `dwrefdata` null-out prevents double-free/double-revoke on a later
  `detach_host_subclass`; the `IDropTarget` reference is released after revoke.
- Not implemented: `IDropTargetHelper` (drag image / OS copy ghost over the target);
  drag source feedback falls back to the default cursor, same as the windowed wry
  path (wry issue #904). All HRESULT failures are classified with operation name and
  HRESULT code via `log_drop_error` (tracing warn, plus debug eprintln when the
  `tracing` feature is off); no errors are swallowed silently.
- Verified live on the debug app in composition mode with the spike OLE drag source:
  real file drop delivered `tauri://drag-enter/over/drop` to the page (with
  `onDragDropEvent`-compatible Webview target) and DOM `dragenter/dragover/drop` when
  the page listened (with `files`), source effect `DROPEFFECT_COPY`; with DOM listeners
  removed (real app shape) Tauri `drop` still arrives and the page does not navigate;
  windowed fallback still delivers Tauri `drop` with DOM drop disabled; clean exit
  produced no drop warnings. That run was at 100% DPI (96 DPI, single monitor).

## S4 app integration (Now Playing slide + theme window background)

- **Tree restructure**: S2 had `slide_parent -> [video_visual, webview_visual]`,
  which would move the whole WebView page if `slide_parent` were animated. S4
  makes the tree `target -> root -> [slide_parent -> [video_visual],
  webview_visual]` (`root.AddVisual(slide_parent, true, None)` then
  `root.AddVisual(webview_visual, true, Some(&slide_parent))`), so `slide_parent`
  holds ONLY the render video visual; the WebView2 visual stays fixed above it.
  Attach/detach/retarget/exit tests mirror this model.
- **Native DComp slide**: `video_host_slide_start(direction, fromDip, toDip,
  durationMs)` runs on the UI thread (sync Tauri command, `MAIN_HOST`
  thread_local), creates `IDCompositionAnimation` segments with
  `IDCompositionAnimation::AddCubic` + `End` approximating CSS
  `cubic-bezier(0.4,0,0.2,1)` open (8 segments, max error ~0.0015) and
  `cubic-bezier(0.4,0,1,1)` close (4 segments, max error ~0.0016), applies
  `slide_parent.SetOffsetY(&animation)` and commits the UI device.
  `SetAbsoluteBeginTime` is not used (default first-frame-after-commit start is
  closest to WAAPI). `video_host_slide_end(offsetDip)` snaps with
  `SetOffsetY2(static)` (removes animation) + commit. Returns `Ok(true)` when the
  composition host handled it, `Ok(false)` for windowed/PiP/absent host or
  animation failure (frontend keeps per-frame rect tracking).
- **Frontend sync**: `NowPlayingOverlay` computes the current DOM translateY
  (CSS px/DIP) from computed style (fallback viewport height/0), sends ONE start
  IPC then starts WAAPI, and ONE end/snap IPC at finish/cancel/reduced-motion/no
  WAAPI. Rapid toggles supersede the old slide without an end snap (the new
  `SetOffsetY(animation)` replaces the previous animation atomically).
  `useVideoSurfaceGeometry` freezes per-frame translated-rect sends during the
  native/pending slide and sends the RESTING base rect once (`box rect - <main>
  origin`, invariant under the ancestor slide transform); at slide end the
  existing settle path sends the final translated rect once. Windowed fallback
  re-arms Phase 2 per-frame tracking when the start command resolves false.
  Position-only slides keep the same physical size, so `needs_size_sync` never
  triggers `ResizeBuffers`.
- **Backdrop removal + theme window background**: the fixed
  `drplay-slide-backdrop` DOM and its viewport-relative hole vars are removed;
  only the `<main>`-relative stage hole remains. `window_backdrop.rs` adds
  `set_video_backdrop_color` (validates `#rrggbb` / `rgb(r,g,b)`) and calls
  WINDOW-ONLY `tauri::Window::set_background_color` (tao stores the color and
  fills `WM_ERASEBKGND`); the WebView2 background stays alpha 0 so the DComp
  video below remains visible. Startup default is light `#f3f4f6`; the frontend
  pushes the computed body `--player-bg-solid` on theme change/system change
  and on Now Playing open. `DRPLAY_WEBVIEW_HOST=windowed` gets the same window
  background (verified via pixel smoke).
- **Lifecycle**: slide offset/animation is reset (`SetOffsetY2(0)`) on
  attach/detach/retarget, exit detach (`detach_video_for_exit` now also stops an
  animation with no video attached), teardown, and main-window
  resize/`ScaleFactorChanged` (no-op at rest 0). PiP has no video in the main
  host; its slide start is skipped by the frontend and errors are no-ops.
- **Smoke (2026-12-23, debug app + Vite dev server + CDP)**: composition mode
  logs hosted main WebView2 + committed host tree; `video_host_slide_start` /
  `video_host_slide_end` returned `true` and invalid inputs returned errors;
  after setting the window background via `set_video_backdrop_color` and making
  the page transparent over CDP, screen-captured client pixels matched the set
  color (`#00ff00`) in composition mode and `#ff00ff` in windowed mode. Real
  Now Playing video playback pixel sync was not driven live (no playback harness
  in this smoke); curve/animation state is covered by unit tests.

## Runtime findings relevant to S2 (thread ownership)

Verified with a standalone Windows check (real D3D11/DXGI + DComp + WebView2):

- `IDCompositionDesktopDevice`, `IDCompositionDevice2`, `IDCompositionTarget` and
  `IDCompositionVisual` all report **not** `IAgileObject`.
- `CoMarshalInterThreadInterfaceInStream` fails with `0x80040155`
  (`REGDB_E_IIDNOTREG`, "Failed to find proxy registration") for
  `IDCompositionDevice2` (`{75F6468D-...}`), `IDCompositionTarget` (`{EACDD04C-...}`)
  and `IDCompositionVisual` (`{4D93059D-...}`). `RoGetAgileReference` fails the same
  way for the visual.
- Passing raw interface pointers between UI STA and render MTA works in practice
  (DirectComposition objects are documented as not thread-bound): an MTA-created
  `IDCompositionVisual` was added under a UI-device `IDCompositionVisual`; a UI-device
  visual + device committed from the MTA moved the composed content, and pixels changed
  as expected.
- Cross-device commit rule confirmed: after `parent.AddVisual(child)` + parent commit,
  the child visual's own device must commit (or present later) for the child's pending
  changes to appear.
- `SetRootVisualTarget(webview_visual)` on a UI-thread `DCompositionCreateDevice3(None)`
  tree + commit rendered a WebView2 page (green pixel) through the composition tree.
- **S2 strategy**: no COM marshaling / agile references. Use raw interface pointers
  (wrapped in a `Send` newtype) with explicit owner lifetime and channel ordering:
  UI STA owns host device/target/root/slide_parent/webview_visual and tree-structure
  calls (`AddVisual`/`RemoveVisual`/`SetRoot`/`SetOffsetY` on `slide_parent`); render
  thread owns D3D11/DXGI + render DComp device + video visual + swapchain and commits
  its own device. Do not call DComp methods concurrently without synchronization.

## S1 runtime check summary

The standalone check passed: both target slots coexist; cross-device AddVisual works;
initial red swapchain visible inside (20,20); after MTA raw-pointer SetOffsetY(60) on
`slide_parent` + UI-device commit and SetOffsetX(50) on render visual + render commit,
old pixel is black and moved pixel (100,100) is red; WebView2 composition controller
painted green through the UI DComp tree. Logs live outside the repo (temp dir).

## Rebase / upgrade procedure

1. Bump `tauri` / `tauri-runtime-wry` / `wry` versions in `src-tauri/Cargo.toml` and
   `Cargo.lock`.
2. Obtain the matching `wry` source (crates.io or the Tauri repo) and re-apply PR #1762's
   diff (`spike/phase3-webview2/_logs/pr1762.diff` is the reference). Resolve conflicts;
   keep the Windows feature `Win32_UI_Input_Pointer`.
3. Re-copy into `src-tauri/vendor/wry/` excluding `target/`, `Cargo.lock`, `.cargo-ok`,
   `Cargo.toml.orig`, `.git`.
4. Obtain the matching `tauri-runtime-wry` source and copy into
   `src-tauri/vendor/tauri-runtime-wry/`. Re-apply the provider hook in the free
   `create_webview` function (search for `let mut webview_builder = WebViewBuilder::new_with_web_context`):
   call `prepare_composition_target(window, &label)` before building and run the
   `on_webview_created` callback after the webview build succeeds. Keep the public API
   (`CompositionVisualTarget`, `set_composition_visual_provider`) stable for the app.
5. If the target wry/taui version changes the `create_webview` flow or
   `window.hwnd()` type, update the hook and re-run the standalone runtime check
   (COM agility / raw-pointer strategy, cross-device tree, SetRootVisualTarget).
6. Run `cargo test --manifest-path src-tauri/Cargo.toml composition_host`,
   `cargo test --manifest-path src-tauri/vendor/wry/Cargo.toml --lib`,
   `cargo check --manifest-path src-tauri/Cargo.toml`, and an app smoke test in both
   composition (default) and `DRPLAY_WEBVIEW_HOST=windowed` modes, including a real OLE
   file drop (composition: Tauri `tauri://drag-*` events + DOM drop; windowed: Tauri
   events only). When upgrading wry, keep `composition.rs`'s `CompositionDropTarget`,
   `set_composition_visual_offset`, the `drag_drop.rs` visibility hook and the
   `mod.rs` composition-vs-windowed drag-drop routing.

## Feature flags / platform gating

- `wry`: Windows-only code paths (`#[cfg(target_os = "windows")]`); `Win32_UI_Input_Pointer`
  is a Windows target dependency feature.
- `tauri-runtime-wry`: hook types/functions and the call sites are `#[cfg(windows)]`;
  non-Windows builds compile the upstream code path unchanged.
- `drplay`: `composition_host` module, provider registration, teardown call and daily
  driver are `#[cfg(windows)]`.
- Environment override: `DRPLAY_WEBVIEW_HOST=windowed` (default composition).

## Maintenance risks

- Upstream drift: PR #1762 is not merged in wry 0.57.0; every wry upgrade needs rebase
  and re-verification. `tauri-runtime-wry` is a private, unstable runtime crate.
- Composition drag-drop (S3) depends on tao's default top-level `FileDropHandler` being
  revoked before wry registers its own target; if a future tao/Tauri stops calling
  `OleInitialize` on the UI thread or registers on a different HWND, `RegisterDragDrop`
  will fail (logged, drop silently unavailable) — re-verify the live drop smoke on
  upgrades. `IDropTargetHelper` is not implemented, so the Windows drag image can be
  missing while over the composition-hosted target (same limitation as windowed wry).
- S4 slide animation moves only `slide_parent` (video visual); `webview_visual` stays
  fixed, so WebView2 pointer/drop coordinates do not shift and
  `set_composition_visual_offset` stays 0. If a future change moves `webview_visual`
  itself, it must call `set_composition_visual_offset(hwnd, x_dip, y_dip)` whenever the
  offset changes or DOM drop coordinates/highlight hit-tests will be offset from the
  cursor.
- `reparent` is unsupported in composition mode; PiP stays windowed in S1.
- Composition visual lifecycle: the app must commit after `SetRootVisualTarget`; S1
  does this in the provider post-create callback. A failed commit is logged as an error
  (no automatic windowed fallback after creation).
- No COM marshaling exists for DComp interfaces (`REGDB_E_IIDNOTREG`); S2 relies on
  documented DirectComposition thread-safety + raw pointers with disciplined lifetime
  and sequencing. Breaking that ordering can cause races or use-after-release.
- Target slot limit: only one topmost and one non-topmost target per HWND; S1 uses the
  topmost slot while the existing video path uses the non-topmost slot. S2 must
  consolidate before removing the old target path.
- The vendored files add code that must be kept in sync during Tauri upgrades; verify
  `[patch.crates-io]` still unifies with `tauri`'s own runtime instance.

## Window z-order / topmost note (emergency incident)

`IDCompositionDesktopDevice::CreateTargetForHwnd(hwnd, topmost = true)` only selects
the composition layer relative to the window's child windows (the other layer sits
below children); it does **not** set `WS_EX_TOPMOST` on the top-level window. Verified
on a fresh composition-hosted dev launch (`composition_host.rs:301` uses
`topmost=true`): `GWL_EXSTYLE=0x00040110`, `WS_EX_TOPMOST=false`, and foreground
switching DrPlay -> another window -> DrPlay works (DrPlay stays in normal z-order
below other applications).

The always-on-top report came from external smoke tooling: the S5 `s5tool.exe`
helpers `restore`/`forcefg` called `SetWindowPos(hwnd, HWND_TOPMOST, ...)` to bring
the app forward, which sets `WS_EX_TOPMOST` on the live window and makes it stay above
all other applications until the process restarts. Smoke helpers must use
`SetForegroundWindow` / `BringWindowToTop` / `ShowWindow(SW_RESTORE)` (and
`HWND_NOTOPMOST` only to clear a stale flag), never `HWND_TOPMOST`. The local helper
was patched to `HWND_NOTOPMOST`; the app itself has no `HWND_TOPMOST` /
`set_always_on_top` call and `tauri.conf.json` does not set `alwaysOnTop`.
