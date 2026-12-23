//! Phase 3 S1/S2: UI-thread DirectComposition host for the main WebView2 and
//! the render-thread video visual attached below it.
//!
//! Visual tree (one UI-device target, `CreateTargetForHwnd(main, true)`):
//!
//! ```text
//! target -> root -> slide_parent -> [video_visual, webview_visual]
//! ```
//!
//! `webview_visual` is handed to wry (through the vendored tauri-runtime-wry
//! provider hook) before the main webview is built, so WebView2 creates a
//! composition controller instead of a child HWND. S2 attaches the render
//! thread's `video_visual` as a child of `slide_parent` immediately BELOW
//! `webview_visual` (`AddVisual(video, false, Some(webview_visual))`: per
//! Microsoft Learn `IDCompositionVisual::AddVisual`, `insertAbove = FALSE`
//! places the new child behind `referenceVisual`), so the WebView2 layer stays
//! above the video and S4 can animate `slide_parent` as one unit. PiP and every
//! other label stay on the windowed path.
//!
//! # Threading / marshaling design
//!
//! - Every COM object created here (`_device`, `device2`, `target`, `_root`,
//!   `slide_parent`, `webview_visual`, and the host's reference to the attached
//!   `video_visual`) is created, mutated and dropped on the Tauri UI thread
//!   (the COM STA), in a `thread_local!` slot because windows-rs interfaces are
//!   not `Send`/`Sync`.
//! - The render thread never holds a pointer to any UI-thread object and never
//!   calls the UI device, `slide_parent` or the target. It only reads the
//!   cross-thread `HOSTED_HWND` / `ACCEPTING_OPS` atomics and marshals ALL
//!   structural operations (`slide_parent.AddVisual` / `RemoveVisual` + the UI
//!   device `Commit`) to the UI thread through `AppHandle::run_on_main_thread`
//!   with a bounded reply channel (`HOST_OP_TIMEOUT`). This also avoids racing
//!   S4's UI-thread `slide_parent` animations.
//! - COM marshaling of these interfaces is impossible on this machine:
//!   `CoMarshalInterThreadInterfaceInStream` / `RoGetAgileReference` fail with
//!   `REGDB_E_IIDNOTREG` (`IDCompositionDevice2/Target/Visual`) and the objects
//!   report `IAgileObject = false`. The only raw handoff is an owned
//!   `IDCompositionVisual` reference from the render-created video visual to
//!   the UI thread (`SendOwnedVisual`, one `AddRef` transferred via `into_raw`
//!   and adopted with `from_raw`). That is justified by DirectComposition's
//!   documented model: "DirectComposition objects are not thread bound" and
//!   cross-device visual trees are explicitly supported (Microsoft Learn
//!   "Basic concepts" / "Cross-device visual trees"; `AddVisual` remarks), and
//!   S1 verified raw cross-apartment DComp calls work at runtime here. The
//!   reference is owned by exactly one side at a time, so it cannot dangle
//!   even if the UI thread never runs the closure (its Drop releases it).
//! - Commit order: the UI device commits tree-shape changes (`AddVisual` /
//!   `RemoveVisual` / initial tree / `SetRootVisualTarget`); the render device
//!   commits the video visual's own transform, offsets and content
//!   (`SetTransform`/`SetOffset*`/`SetContent`/swapchain present). DirectComposition
//!   applies each device's changes only when that device commits
//!   (`IDCompositionDevice::Commit`; cross-device tree remarks).
//! - Attach fails loud: if the marshaled attach is rejected (host shutting
//!   down / not installed / UI timeout), pipeline creation fails with the
//!   returned error and the render-thread caller applies its normal fallback
//!   rules. Detach is idempotent and bounded; during exit `detach_video_for_exit`
//!   marks the host as no longer accepting ops and removes the visual on the
//!   UI thread before the render thread is joined, so the render thread's
//!   pipeline drop never blocks on the UI thread while the UI thread is joining
//!   it. `teardown_host` then `SetRoot(None)` + commits + drops the host tree
//!   only after the render thread is gone.

use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use windows::core::{IUnknown, Interface};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice3, IDCompositionDesktopDevice, IDCompositionDevice2,
    IDCompositionTarget, IDCompositionVisual,
};

const WEBVIEW_HOST_ENV: &str = "DRPLAY_WEBVIEW_HOST";
const MAIN_WINDOW_LABEL: &str = "main";

/// `AddVisual(visual, insertAbove, referenceVisual)`: `false` inserts
/// immediately BELOW the reference child. The video visual is inserted below
/// `webview_visual` so the WebView2 layer always stays on top.
const VIDEO_INSERT_ABOVE_WEBVIEW: bool = false;

/// Bound for one marshaled UI-thread host operation. The closure only does a
/// DComp tree mutation + `Commit` (microseconds), so 1s is a hang guard kept
/// well below `RENDER_JOIN_TIMEOUT` (2s) and the 5s retarget timeout.
const HOST_OP_TIMEOUT: Duration = Duration::from_secs(1);

/// HWND of the installed main host (`0` = no host: `DRPLAY_WEBVIEW_HOST=windowed`,
/// host setup failed, or host torn down). Read by the render thread to decide
/// hosted vs windowed pipeline shape.
static HOSTED_HWND: AtomicUsize = AtomicUsize::new(0);

/// True while the installed host accepts structural ops (`attach_video_visual`).
/// Cleared before exit detaches the tree and before teardown, so a render-thread
/// pipeline drop during exit never marshals into a UI thread that is joining it.
static ACCEPTING_OPS: AtomicBool = AtomicBool::new(false);

/// Pure hosted-vs-windowed selection used by `is_hosted_hwnd`/`attach_plan`.
fn matches_host(hosted_hwnd: usize, hwnd: usize) -> bool {
    hosted_hwnd != 0 && hwnd == hosted_hwnd
}

/// Pure attach decision: `Ok(false)` = not hosted (windowed fallback / PiP),
/// `Ok(true)` = attach under the UI host, `Err` = hosted but shutting down.
fn attach_plan(hosted_hwnd: usize, hwnd: usize, accepting_ops: bool) -> Result<bool, &'static str> {
    if !matches_host(hosted_hwnd, hwnd) {
        return Ok(false);
    }
    if !accepting_ops {
        return Err("main composition host is shutting down; refusing to attach the video visual");
    }
    Ok(true)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WebviewHostMode {
    Composition,
    Windowed,
}

/// `DRPLAY_WEBVIEW_HOST=windowed` forces the windowed WebView2 path; unset,
/// empty, `composition`, or any unknown value defaults to composition.
pub(crate) fn host_mode_from_env(raw: Option<&str>) -> WebviewHostMode {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) if value.eq_ignore_ascii_case("windowed") => WebviewHostMode::Windowed,
        _ => WebviewHostMode::Composition,
    }
}

/// Only the main window's webview is composition-hosted; PiP (`"pip"`) and any
/// future window stay windowed.
pub(crate) fn should_host_label(mode: WebviewHostMode, label: &str) -> bool {
    mode == WebviewHostMode::Composition && label == MAIN_WINDOW_LABEL
}

struct MainCompositionHost {
    _device: IDCompositionDesktopDevice,
    device2: IDCompositionDevice2,
    target: IDCompositionTarget,
    _root: IDCompositionVisual,
    /// Parent of both the WebView2 visual and the render-thread video visual;
    /// S4 animates this visual to slide webview + video together.
    slide_parent: IDCompositionVisual,
    webview_visual: IDCompositionVisual,
    /// UI-side reference to the render-thread video visual currently inserted
    /// under `slide_parent` (`None` = detached). Kept as a COM reference so the
    /// host can remove it on exit/teardown even after the render pipeline drops
    /// its own reference.
    attached_video: Option<IDCompositionVisual>,
}

fn call<T>(step: &str, result: windows::core::Result<T>) -> Result<T, String> {
    result.map_err(|error| format!("{step} failed: 0x{:08X} {error}", error.code().0 as u32))
}

impl MainCompositionHost {
    fn create(hwnd_isize: isize) -> Result<Self, String> {
        let hwnd = HWND(hwnd_isize as *mut c_void);
        let device: IDCompositionDesktopDevice = call("DCompositionCreateDevice3", unsafe {
            DCompositionCreateDevice3(None::<&IUnknown>)
        })?;
        let device2: IDCompositionDevice2 =
            call("desktop device -> IDCompositionDevice2", device.cast())?;
        // topmost=true: the non-topmost slot belongs to the existing video
        // target (see module docs).
        let target = call("CreateTargetForHwnd(main, topmost=true)", unsafe {
            device.CreateTargetForHwnd(hwnd, true)
        })?;
        let root: IDCompositionVisual =
            call("CreateVisual(root)", unsafe { device2.CreateVisual() })?.into();
        let slide_parent: IDCompositionVisual = call("CreateVisual(slide_parent)", unsafe {
            device2.CreateVisual()
        })?
        .into();
        let webview_visual: IDCompositionVisual =
            call("CreateVisual(webview)", unsafe { device2.CreateVisual() })?.into();

        call("target.SetRoot(root)", unsafe { target.SetRoot(&root) })?;
        call("root.AddVisual(slide_parent)", unsafe {
            root.AddVisual(&slide_parent, true, None::<&IDCompositionVisual>)
        })?;
        call("slide_parent.AddVisual(webview)", unsafe {
            slide_parent.AddVisual(&webview_visual, true, None::<&IDCompositionVisual>)
        })?;
        call("Commit(initial host tree)", unsafe { device2.Commit() })?;

        Ok(Self {
            _device: device,
            device2,
            target,
            _root: root,
            slide_parent,
            webview_visual,
            attached_video: None,
        })
    }

    fn commit(&self) -> Result<(), String> {
        call("Commit(host tree)", unsafe { self.device2.Commit() })
    }

    /// Insert the render-thread video visual under `slide_parent` below
    /// `webview_visual` and commit the UI device. Takes ownership of `visual`
    /// (the host keeps one reference while attached).
    fn attach_video(&mut self, visual: IDCompositionVisual) -> Result<(), String> {
        if self.attached_video.is_some() {
            return Err("a video visual is already attached to slide_parent".to_string());
        }
        call(
            "slide_parent.AddVisual(video below webview)",
            unsafe {
                self.slide_parent.AddVisual(
                    &visual,
                    VIDEO_INSERT_ABOVE_WEBVIEW,
                    Some(&self.webview_visual),
                )
            },
        )?;
        if let Err(error) = self.commit() {
            // Roll the tree mutation back best-effort: a failed commit must not
            // leave the host claiming an attached visual.
            let _ = call("slide_parent.RemoveVisual(video rollback)", unsafe {
                self.slide_parent.RemoveVisual(&visual)
            });
            let _ = self.commit();
            return Err(error);
        }
        self.attached_video = Some(visual);
        Ok(())
    }

    /// Remove `visual` from `slide_parent` and commit the UI device. Idempotent
    /// when already detached (exit may have removed it first).
    fn detach_video(&mut self, visual: &IDCompositionVisual) -> Result<(), String> {
        let Some(attached) = self.attached_video.as_ref() else {
            return Ok(());
        };
        if attached.as_raw() != visual.as_raw() {
            return Err("slide_parent holds a different video visual".to_string());
        }
        let removed = call("slide_parent.RemoveVisual(video)", unsafe {
            self.slide_parent.RemoveVisual(visual)
        });
        self.attached_video = None;
        removed?;
        self.commit()
    }

    /// Remove whichever video visual is currently attached (exit/teardown
    /// backstop). Best-effort: logs never fail the caller.
    fn detach_attached_video(&mut self) -> Result<(), String> {
        let Some(visual) = self.attached_video.take() else {
            return Ok(());
        };
        call("slide_parent.RemoveVisual(video)", unsafe {
            self.slide_parent.RemoveVisual(&visual)
        })?;
        self.commit()
    }
}

/// Owned raw `IDCompositionVisual` reference handed between the render thread
/// and the UI thread. See the module docs: COM marshaling fails
/// (`REGDB_E_IIDNOTREG`), DirectComposition objects are not thread bound, and
/// ownership moves so exactly one side releases the reference passed
/// `into_raw` to `from_raw`.
struct SendOwnedVisual {
    raw: *mut c_void,
}

// SAFETY: `raw` owns one COM reference to an `IDCompositionVisual`; the
// wrapper is only moved to the UI thread for a tree mutation (or dropped if
// the UI thread never runs the closure). DirectComposition objects are not
// thread bound (Microsoft Learn "Basic concepts") and S1 verified raw
// cross-apartment DComp calls at runtime.
unsafe impl Send for SendOwnedVisual {}

impl SendOwnedVisual {
    fn new(visual: &IDCompositionVisual) -> Self {
        Self { raw: visual.clone().into_raw() }
    }

    fn take(&mut self) -> IDCompositionVisual {
        let raw = std::mem::replace(&mut self.raw, std::ptr::null_mut());
        debug_assert!(!raw.is_null(), "SendOwnedVisual taken twice");
        // SAFETY: `raw` is the owned reference produced by `into_raw` in `new`
        // and is handed to exactly one owner.
        unsafe { IDCompositionVisual::from_raw(raw) }
    }
}

impl Drop for SendOwnedVisual {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            let raw = std::mem::replace(&mut self.raw, std::ptr::null_mut());
            // SAFETY: `raw` is the owned reference from `new` and was never
            // handed to another owner.
            unsafe { drop(IDCompositionVisual::from_raw(raw)) };
        }
    }
}

/// Guard for a render-thread video visual currently attached under the UI
/// host's `slide_parent`. Dropping it removes the visual from `slide_parent`
/// on the UI thread (bounded) and commits the UI device. It owns one COM
/// reference to the visual, so removal is safe regardless of render-side drop
/// order.
pub(crate) struct HostedVideoVisual {
    owned: Option<SendOwnedVisual>,
}

impl Drop for HostedVideoVisual {
    fn drop(&mut self) {
        let Some(mut owned) = self.owned.take() else {
            return;
        };
        if !ACCEPTING_OPS.load(Ordering::SeqCst) {
            // Exit already detached the tree on the UI thread, or the host is
            // gone: never marshal while the UI thread may be joining us. The
            // dropped `owned` reference just releases on this thread (DComp
            // objects are not thread bound).
            return;
        }
        if let Err(error) = run_on_ui_thread("detach video visual", move |host| {
            let visual = owned.take();
            host.detach_video(&visual)
        }) {
            log::warn!("[composition-host] {error}");
        }
    }
}

/// Run `op` on the UI thread against the installed host and wait (bounded by
/// `HOST_OP_TIMEOUT`) for its result. All UI-device structural mutations go
/// through here; see the module docs for the threading contract.
fn run_on_ui_thread<F>(step: &'static str, op: F) -> Result<(), String>
where
    F: FnOnce(&mut MainCompositionHost) -> Result<(), String> + Send + 'static,
{
    let Some(app) = crate::APP_HANDLE.get() else {
        return Err(format!("{step}: the app handle is not initialized"));
    };
    let (reply_tx, reply_rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        let result = MAIN_HOST.with(|slot| match slot.borrow_mut().as_mut() {
            Some(host) => op(host),
            None => Err("the main composition host is not installed".to_string()),
        });
        let _ = reply_tx.send(result);
    })
    .map_err(|error| format!("{step}: cannot dispatch to the UI thread: {error}"))?;
    match reply_rx.recv_timeout(HOST_OP_TIMEOUT) {
        Ok(result) => result.map_err(|error| format!("{step}: {error}")),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(format!(
            "{step}: UI thread did not answer within {HOST_OP_TIMEOUT:?}"
        )),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err(format!("{step}: UI thread dropped the request without a reply"))
        }
    }
}

/// Attach the render-created `visual` under the UI host's `slide_parent`
/// (below `webview_visual`) via the UI thread. Returns `Ok(None)` when `hwnd`
/// is not the hosted main window (windowed fallback and PiP keep their own
/// target/root). Returns `Err` when the host is shutting down, the UI thread
/// does not answer in time, or `AddVisual`/`Commit` fails.
pub(crate) fn attach_video_visual(
    hwnd: usize,
    visual: &IDCompositionVisual,
) -> Result<Option<HostedVideoVisual>, String> {
    let hosted = attach_plan(
        HOSTED_HWND.load(Ordering::SeqCst),
        hwnd,
        ACCEPTING_OPS.load(Ordering::SeqCst),
    )
    .map_err(str::to_string)?;
    if !hosted {
        return Ok(None);
    }
    let mut owned = SendOwnedVisual::new(visual);
    // Cancellation ticket: a timed-out attach stays queued on the event loop
    // and may still run later. If this call already returned an error the
    // closure must NOT attach a visual for a pipeline that was torn down.
    let wanted = Arc::new(AtomicBool::new(true));
    let wanted_ui = Arc::clone(&wanted);
    let result = run_on_ui_thread("attach video visual", move |host| {
        if !wanted_ui.load(Ordering::SeqCst) || !ACCEPTING_OPS.load(Ordering::SeqCst) {
            return Err("attach cancelled before it ran on the UI thread".to_string());
        }
        let visual = owned.take();
        host.attach_video(visual)
    });
    if let Err(error) = result {
        wanted.store(false, Ordering::SeqCst);
        return Err(error);
    }
    log::info!(
        "[composition-host] video visual attached under slide_parent (below webview_visual) hwnd=0x{hwnd:X}"
    );
    Ok(Some(HostedVideoVisual {
        owned: Some(SendOwnedVisual::new(visual)),
    }))
}

thread_local! {
    static MAIN_HOST: RefCell<Option<MainCompositionHost>> = const { RefCell::new(None) };
}

static HOST_FAILURE_LOGGED: AtomicBool = AtomicBool::new(false);
static MODE_LOGGED: AtomicBool = AtomicBool::new(false);

/// Logged on the first provider call (the plugin logger is initialized by then,
/// unlike at registration time before the Tauri builder runs).
fn log_mode_once(mode: WebviewHostMode) {
    if MODE_LOGGED.swap(true, Ordering::SeqCst) {
        return;
    }
    match mode {
        WebviewHostMode::Windowed => log::info!(
            "[composition-host] {WEBVIEW_HOST_ENV}=windowed: main webview stays windowed"
        ),
        WebviewHostMode::Composition => log::info!(
            "[composition-host] DirectComposition host enabled for label '{MAIN_WINDOW_LABEL}'; other windows stay windowed"
        ),
    }
}

fn log_failure_once(error: &str) {
    if !HOST_FAILURE_LOGGED.swap(true, Ordering::SeqCst) {
        log::warn!(
            "[composition-host] DirectComposition host setup failed; falling back to windowed WebView2: {error}"
        );
    }
}

fn install_host(hwnd_isize: isize) -> Result<IUnknown, String> {
    MAIN_HOST.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_some() {
            return Err("main composition host already exists for another webview".to_string());
        }
        let host = MainCompositionHost::create(hwnd_isize)?;
        let visual: IUnknown = call(
            "webview_visual -> IUnknown",
            host.webview_visual.cast(),
        )?;
        *slot = Some(host);
        // Publish the host for the render thread: accept structural ops first,
        // then the HWND (see `attach_plan`; the provider runs before any engine
        // can spawn, so there is no observable half-published window).
        ACCEPTING_OPS.store(true, Ordering::SeqCst);
        HOSTED_HWND.store(hwnd_isize as usize, Ordering::SeqCst);
        log::info!(
            "[composition-host] main webview hosted via DirectComposition hwnd=0x{:X} target_topmost=true",
            hwnd_isize as usize
        );
        Ok(visual)
    })
}

fn request_composition_target(
    mode: WebviewHostMode,
    label: &str,
    hwnd_isize: isize,
) -> Option<tauri_runtime_wry::CompositionVisualTarget> {
    log_mode_once(mode);
    if !should_host_label(mode, label) {
        return None;
    }
    match install_host(hwnd_isize) {
        Ok(visual) => Some(
            tauri_runtime_wry::CompositionVisualTarget::new(visual)
                .with_on_webview_created(commit_after_webview_created),
        ),
        Err(error) => {
            log_failure_once(&error);
            None
        }
    }
}

fn commit_after_webview_created() {
    MAIN_HOST.with(|slot| {
        let slot = slot.borrow();
        let Some(host) = slot.as_ref() else {
            log::warn!("[composition-host] commit callback ran without an installed host");
            return;
        };
        match host.commit() {
            Ok(()) => {
                log::info!("[composition-host] committed host tree after SetRootVisualTarget")
            }
            Err(error) => {
                log::error!("[composition-host] commit after SetRootVisualTarget failed: {error}")
            }
        }
    });
}

/// Exit step 1 (UI thread): stop accepting new video attaches and detach the
/// currently attached render video visual from `slide_parent` + commit, BEFORE
/// the render thread is joined. After this the render thread's pipeline drop
/// sees `ACCEPTING_OPS == false` and skips marshaling, so the UI thread can
/// safely block in `player::teardown_for_exit()` waiting for the join. A second
/// call is a no-op.
pub(crate) fn detach_video_for_exit() {
    ACCEPTING_OPS.store(false, Ordering::SeqCst);
    MAIN_HOST.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(host) = slot.as_mut() else {
            return;
        };
        if host.attached_video.is_none() {
            return;
        }
        match host.detach_attached_video() {
            Ok(()) => log::info!(
                "[composition-host] video visual detached from slide_parent before render-thread join"
            ),
            Err(error) => {
                log::warn!("[composition-host] exit detach of video visual failed: {error}")
            }
        }
    });
}

/// Exit step 3 (UI thread, after the render thread is joined): detach the host
/// tree from the window target, commit, and drop every UI host COM object.
/// Runs on the UI thread; a second call is a no-op.
pub(crate) fn teardown_host() {
    ACCEPTING_OPS.store(false, Ordering::SeqCst);
    HOSTED_HWND.store(0, Ordering::SeqCst);
    MAIN_HOST.with(|slot| {
        let host = slot.borrow_mut().take();
        let Some(mut host) = host else {
            return;
        };
        // Backstop when teardown runs without `detach_video_for_exit` (e.g. a
        // host with no render pipeline is fine; a live attachment must not keep
        // a child reference in the tree we are about to drop).
        if let Err(error) = host.detach_attached_video() {
            log::warn!("[composition-host] teardown detach of video visual failed: {error}");
        }
        if let Err(error) = call("SetRoot(null)", unsafe {
            host.target.SetRoot(None::<&IDCompositionVisual>)
        }) {
            log::warn!("[composition-host] teardown SetRoot(null) failed: {error}");
        }
        if let Err(error) = host.commit() {
            log::warn!("[composition-host] teardown Commit failed: {error}");
        }
        log::info!("[composition-host] host detached from window target");
    });
}

/// Registers the provider with the vendored tauri-runtime-wry. Called once
/// before the Tauri builder runs, so config-defined windows (main) and
/// runtime-created ones (pip) both pass through it.
pub(crate) fn register_provider() {
    let raw = std::env::var(WEBVIEW_HOST_ENV).ok();
    let mode = host_mode_from_env(raw.as_deref());
    let registered =
        tauri_runtime_wry::set_composition_visual_provider(Box::new(move |label, hwnd| {
            request_composition_target(mode, label, hwnd)
        }));
    if !registered {
        log::warn!(
            "[composition-host] provider already registered; keeping the first registration"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_unset_or_empty_defaults_to_composition() {
        assert_eq!(host_mode_from_env(None), WebviewHostMode::Composition);
        assert_eq!(host_mode_from_env(Some("")), WebviewHostMode::Composition);
        assert_eq!(
            host_mode_from_env(Some("   ")),
            WebviewHostMode::Composition
        );
    }

    #[test]
    fn env_windowed_override_is_case_insensitive_and_trimmed() {
        assert_eq!(
            host_mode_from_env(Some("windowed")),
            WebviewHostMode::Windowed
        );
        assert_eq!(
            host_mode_from_env(Some("  WINDOWED ")),
            WebviewHostMode::Windowed
        );
    }

    #[test]
    fn env_composition_and_unknown_values_stay_composition() {
        assert_eq!(
            host_mode_from_env(Some("composition")),
            WebviewHostMode::Composition
        );
        assert_eq!(
            host_mode_from_env(Some("bogus")),
            WebviewHostMode::Composition
        );
    }

    #[test]
    fn only_main_label_is_hosted_in_composition_mode() {
        assert!(should_host_label(WebviewHostMode::Composition, "main"));
        for label in ["pip", "other", "", "Main"] {
            assert!(!should_host_label(WebviewHostMode::Composition, label));
        }
        assert!(!should_host_label(WebviewHostMode::Windowed, "main"));
        assert!(!should_host_label(WebviewHostMode::Windowed, "pip"));
    }

    #[test]
    fn only_the_hosted_main_hwnd_uses_hosted_shape() {
        assert!(matches_host(0x100, 0x100));
        // PiP and any other window stay windowed even while main is hosted.
        assert!(!matches_host(0x100, 0x200));
        // Windowed fallback (`DRPLAY_WEBVIEW_HOST=windowed`), host setup
        // failure, and torn-down host all publish hosted_hwnd = 0.
        assert!(!matches_host(0, 0x100));
        assert!(!matches_host(0, 0));
        // A zero hwnd is never hosted/headless-safe.
        assert!(!matches_host(0x100, 0));
    }

    #[test]
    fn attach_plan_windowed_vs_hosted_vs_shutting_down() {
        // Windowed fallback / PiP: no host involvement, own target/root.
        assert_eq!(attach_plan(0, 0x100, false), Ok(false));
        assert_eq!(attach_plan(0x100, 0x200, true), Ok(false));
        // Hosted main while accepting ops -> attach under slide_parent.
        assert_eq!(attach_plan(0x100, 0x100, true), Ok(true));
        // Hosted main during exit: refuse, never deadlock on the UI thread.
        assert!(attach_plan(0x100, 0x100, false).is_err());
    }

    /// Pure model of `slide_parent`'s child list mirroring the documented
    /// `IDCompositionVisual::AddVisual` insert rule (bottom-to-top order), so
    /// the S2 z-order and attach/detach/retarget/exit lifecycles are unit-tested
    /// without DirectComposition.
    #[derive(Debug, PartialEq, Eq)]
    struct SlideChildren {
        children: Vec<&'static str>,
    }

    impl SlideChildren {
        fn add(
            &mut self,
            child: &'static str,
            insert_above: bool,
            reference: Option<&'static str>,
        ) -> Result<(), String> {
            if self.children.contains(&child) {
                return Err(format!("{child} is already a child of slide_parent"));
            }
            match reference {
                Some(reference) => {
                    let index = self
                        .children
                        .iter()
                        .position(|existing| *existing == reference)
                        .ok_or_else(|| format!("reference {reference} is not a child"))?;
                    // insertAbove = true -> immediately above (after) the
                    // reference in bottom-to-top paint order; false -> below.
                    let at = if insert_above { index + 1 } else { index };
                    self.children.insert(at, child);
                }
                None => {
                    // Docs: with a NULL reference, insertAbove = true puts the
                    // child below all siblings; false puts it above all.
                    if insert_above {
                        self.children.insert(0, child);
                    } else {
                        self.children.push(child);
                    }
                }
            }
            Ok(())
        }

        fn remove(&mut self, child: &'static str) -> Result<(), String> {
            let index = self
                .children
                .iter()
                .position(|existing| *existing == child)
                .ok_or_else(|| format!("{child} is not a child of slide_parent"))?;
            self.children.remove(index);
            Ok(())
        }
    }

    /// S1 tree: `slide_parent.AddVisual(webview_visual, true, None)`.
    fn s1_slide_parent() -> SlideChildren {
        let mut model = SlideChildren { children: Vec::new() };
        model.add("webview_visual", true, None).expect("webview child");
        model
    }

    fn attach_video(model: &mut SlideChildren) -> Result<(), String> {
        model.add(
            "video_visual",
            VIDEO_INSERT_ABOVE_WEBVIEW,
            Some("webview_visual"),
        )
    }

    #[test]
    fn hosted_video_visual_sits_below_webview_visual() {
        let mut model = s1_slide_parent();
        attach_video(&mut model).expect("video attach");
        // Bottom-to-top order: video first, webview above it.
        assert_eq!(model.children, vec!["video_visual", "webview_visual"]);
        assert!(
            !VIDEO_INSERT_ABOVE_WEBVIEW,
            "video must be inserted below webview_visual so WebView2 stays on top"
        );
        assert!(
            attach_video(&mut model).is_err(),
            "a second video visual must not attach while one is live"
        );
    }

    #[test]
    fn retarget_and_exit_detach_video_but_keep_host_tree() {
        let mut model = s1_slide_parent();
        attach_video(&mut model).expect("main attach");
        // main -> pip: detach main video; webview/host tree persists.
        model.remove("video_visual").expect("detach for pip");
        assert_eq!(model.children, vec!["webview_visual"]);
        assert!(model.remove("video_visual").is_err(), "detach is not sticky");
        // pip -> main: reattach under the same slide_parent below webview.
        attach_video(&mut model).expect("reattach on return to main");
        assert_eq!(model.children, vec!["video_visual", "webview_visual"]);
        // exit detach leaves the tree shape that teardown_host then SetRoot(None)s.
        model.remove("video_visual").expect("exit detach");
        assert_eq!(model.children, vec!["webview_visual"]);
    }

    #[test]
    fn add_visual_null_reference_follows_documented_z_order() {
        // Guards the model itself against a wrong reading of the AddVisual docs.
        let mut model = SlideChildren { children: Vec::new() };
        model.add("a", true, None).expect("a");
        model.add("b", true, None).expect("b below all siblings");
        model.add("c", false, None).expect("c above all siblings");
        model.add("below_a", false, Some("a")).expect("below a");
        model.add("above_a", true, Some("a")).expect("above a");
        assert_eq!(
            model.children,
            vec!["b", "below_a", "a", "above_a", "c"]
        );
    }
}
