# Phase 3 — vendored wry fork and tauri-runtime-wry hook

Status: S1 (minimal DirectComposition host for the main WebView2).
Sources: spike worktree `D:\drplay-phase3-spike` (branch `spike/phase3-webview2-visual`, commit `9dabeef4`), upstream wry 0.57.0 (crates.io), upstream Tauri PR #1762.

## What is vendored

Two crates are vendored under `src-tauri/vendor/` and wired through `[patch.crates-io]`
in `src-tauri/Cargo.toml`:

| Crate | Version | Upstream base | Local changes |
|---|---|---|---|
| `wry` | 0.57.0 | crates.io 0.57.0 + PR #1762 | none beyond PR #1762 |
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
  - Not yet ported: drag-and-drop for composition-hosted webviews (no drop target /
    `AllowExternalDrop` plumbing in this PR).
- `src/lib.rs`: re-exports `register_composition_visual_target`; adds
  `WebViewBuilderExtWindows::with_composition_visual_target(IUnknown)` and the
  `composition_visual_target` platform attribute.
- `src/webview2/mod.rs`: consumes the registry/builder target; `hwnd = parent` (no
  container child window); creates the composition controller; attaches the host
  subclass; skips host `SetWindowPos`/`ShowWindow` in composition mode; rejects
  `reparent` with `UnsupportedWindowHandle`; `Drop` detaches the host subclass.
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
  All UI-device structural mutations (`slide_parent.AddVisual` below
  `webview_visual`, `RemoveVisual`, `Commit`) run on the UI thread through
  `AppHandle::run_on_main_thread` with a bounded reply channel
  (`HOST_OP_TIMEOUT = 1s`). The only raw handoff is an owned `IDCompositionVisual`
  reference (`SendOwnedVisual`: `clone` -> `into_raw` -> `from_raw`), justified
  by DirectComposition's documented non-thread-bound objects / cross-device
  visual trees and S1's runtime check; a cancellation ticket stops a timed-out
  attach from attaching after the caller has already failed.
- `player/render/composition/draw.rs` still creates its own D3D11/DXGI + render
  DComp device + `video_visual` + swapchain/surface on the render thread, but in
  hosted mode creates NO target/root: `attach_video_visual` inserts the visual
  under `slide_parent` (z-order `[video_visual, webview_visual]`) and returns
  `HostedVideoVisual`, whose Drop detaches on the UI thread. Both the native
  swapchain and legacy interop surface paths support hosted mode; `DRPLAY_WEBVIEW_HOST=windowed`,
  host setup failure, PiP, and headless tests keep the old `CreateTargetForHwnd(hwnd, false)`
  path. Render-device commits apply the visual's transform/offset/content; the
  UI-device commit applies tree shape (documented cross-device commit rule).
- Retarget: `apply_retarget` drops the old pipeline first; hosted main detaches
  from `slide_parent` while the UI host tree (`root -> slide_parent ->
  webview_visual`) persists, PiP drops/rebuilds its own windowed target, and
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
   `cargo check --manifest-path src-tauri/Cargo.toml`, and an app smoke test in both
   composition (default) and `DRPLAY_WEBVIEW_HOST=windowed` modes.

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
- Drag-and-drop is not yet supported for composition-hosted webviews; the app's existing
  drag/drop paths must stay working on windowed fallback and need a port before relying
  on them in composition mode.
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
