//! Phase 3 S1: UI-thread DirectComposition host for the main WebView2.
//!
//! The main Tauri window's HWND gets a DirectComposition target whose visual
//! tree is `root -> slide_parent -> webview_visual`. `webview_visual` is handed
//! to wry (through the vendored tauri-runtime-wry provider hook) before the
//! main webview is built, so WebView2 creates a composition controller instead
//! of a child HWND. PiP and every other label stay on the windowed path.
//!
//! Threading: every COM object here is created and dropped on the Tauri UI
//! thread (the COM STA), and the global slot is a `thread_local!` because
//! windows-rs interfaces are not `Send`/`Sync`. The hub-less
//! `DCompositionCreateDevice3(None)` device is independent of the render
//! thread's D3D11/DXGI device; S2 wires the video visual into `slide_parent`.
//!
//! Target choice: `CreateTargetForHwnd(hwnd, true)` (topmost slot). Windows
//! allows one topmost and one non-topmost target per HWND, and the existing
//! S3 video path (`player/render/composition/draw.rs`) owns the non-topmost
//! target on the main HWND (`CreateTargetForHwnd(hwnd, false)`). Using the
//! topmost slot keeps the two trees independent in S1 and preserves the
//! windowed layering (webview above video) until S2 merges them.

use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};

use windows::core::{IUnknown, Interface};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice3, IDCompositionDesktopDevice, IDCompositionDevice2,
    IDCompositionTarget, IDCompositionVisual,
};

const WEBVIEW_HOST_ENV: &str = "DRPLAY_WEBVIEW_HOST";
const MAIN_WINDOW_LABEL: &str = "main";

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
    /// Root of the video layer in S2; kept alive now so the tree shape does
    /// not change when S2 attaches the render-thread visual.
    #[allow(dead_code)]
    slide_parent: IDCompositionVisual,
    webview_visual: IDCompositionVisual,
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
        })
    }

    fn commit(&self) -> Result<(), String> {
        call("Commit(host tree)", unsafe { self.device2.Commit() })
    }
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

/// Detaches the host tree from the window target on app exit. Runs on the UI
/// thread; a second call is a no-op.
pub(crate) fn teardown_host() {
    MAIN_HOST.with(|slot| {
        let host = slot.borrow_mut().take();
        let Some(host) = host else {
            return;
        };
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
}
