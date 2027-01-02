//! Phase 3 S1/S2/S4: UI-thread DirectComposition host for the main WebView2 and
//! the render-thread video visual attached below it.
//!
//! Visual tree (one UI-device target, `CreateTargetForHwnd(main, true)`):
//!
//! ```text
//! target -> root -> [slide_parent -> [video_visual], webview_visual]
//! ```
//!
//! `webview_visual` is handed to wry (through the vendored tauri-runtime-wry
//! provider hook) before the main webview is built, so WebView2 creates a
//! composition controller instead of a child HWND. S2 attaches the render
//! thread's `video_visual` as the sole child of `slide_parent`; `webview_visual`
//! is a SIBLING above `slide_parent` under `root` (bottom-to-top order), so the
//! WebView2 layer always stays on top. S4 animates ONLY `slide_parent`
//! (offsetY in DIP, driven by an `IDCompositionAnimation` on the UI device):
//! the DComp video visual slides while the WebView2 DOM keeps its own WAAPI
//! slide of the panel. Putting `webview_visual` under `slide_parent` would move
//! the whole page and double-translate the DOM. PiP and every other label stay
//! on the windowed path.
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
//!   `RemoveVisual` / initial tree / `SetRootVisualTarget`) and the
//!   `slide_parent` offset/animation (`SetOffsetY` / `SetOffsetY2`); the render
//!   device commits the video visual's own transform, offsets and content
//!   (`SetTransform`/`SetOffset*`/`SetContent`/swapchain present).
//!   DirectComposition applies each device's changes only when that device
//!   commits (`IDCompositionDevice::Commit`; cross-device tree remarks).
//! - S4 slide animation: `IDCompositionDevice2::CreateAnimation` +
//!   `IDCompositionAnimation::AddCubic` segments (a piecewise cubic Hermite
//!   approximation of the CSS cubic-bezier easing) + `End`, applied with
//!   `IDCompositionVisual::SetOffsetY(&animation)` and committed on the UI
//!   device. Per Microsoft Learn `SetOffsetY(IDCompositionAnimation*)`, the
//!   visual makes a copy of the animation and replaces any previous animation,
//!   so rapid toggles simply install a new animation starting at the current
//!   DOM offset. The frontend sends one shared wall-clock epoch deadline
//!   (`begin_time_epoch_ms`); the host converts it to QPC ticks (DComp's clock,
//!   same base as `DCOMPOSITION_FRAME_STATISTICS.currentTime`) and calls
//!   `SetAbsoluteBeginTime`, so the native slide starts on the exact instant of
//!   the DOM WAAPI `startTime`. A late IPC (deadline already in the past) is
//!   sampled mid-curve by DirectComposition per the SetAbsoluteBeginTime docs
//!   ("the beginning of the animation is dropped and sampling starts into the
//!   animation function"), so it catches up to the DOM progress instead of
//!   restarting from zero. `SetOffsetY2` (static value) removes the animation
//!   and snaps. All animation calls run on the UI thread via the
//!   `#[tauri::command]` entry points (`video_host_slide_start` /
//!   `video_host_slide_end`).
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
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use windows::core::{IUnknown, Interface};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice3, IDCompositionAnimation, IDCompositionDesktopDevice,
    IDCompositionDevice2, IDCompositionTarget, IDCompositionVisual,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

const WEBVIEW_HOST_ENV: &str = "DRPLAY_WEBVIEW_HOST";
const MAIN_WINDOW_LABEL: &str = "main";

/// Bound for one marshaled UI-thread host operation. The closure only does a
/// DComp tree mutation + `Commit` (microseconds), so 1s is a hang guard kept
/// well below `RENDER_JOIN_TIMEOUT` (2s) and the 5s retarget timeout.
const HOST_OP_TIMEOUT: Duration = Duration::from_secs(1);

/// Sanity bounds for frontend-supplied slide values (CSS px / ms). The
/// frontend sends DOM-derived values; anything outside these is rejected
/// instead of feeding a huge/NaN value into `AddCubic` (which fails on NaN or
/// infinity and would park the visual far off-screen).
const MAX_SLIDE_OFFSET_DIP: f64 = 100_000.0;
const MAX_SLIDE_DURATION_MS: f64 = 10_000.0;

/// One piecewise cubic segment of a CSS easing curve. `begin` is the segment
/// start as a fraction of the total duration; the polynomial in local
/// normalized time `s = u - begin` is `constant + linear*s + quadratic*s^2 +
/// cubic*s^3` (same convention as `IDCompositionAnimation::AddCubic`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct CurveSegment {
    pub begin: f64,
    pub constant: f64,
    pub linear: f64,
    pub quadratic: f64,
    pub cubic: f64,
}

/// Piecewise cubic Hermite approximation of CSS `cubic-bezier(0.4, 0, 0.2, 1)`
/// (open), 8 segments, max error ~0.0015.
const OPEN_CURVE: [CurveSegment; 8] = [
    CurveSegment { begin: 0.0, constant: 0.0, linear: 0.0, quadratic: 1.886364, cubic: 6.909091 },
    CurveSegment { begin: 0.125, constant: 0.042969, linear: 0.795455, quadratic: 5.290100, cubic: 5.902839 },
    CurveSegment { begin: 0.25, constant: 0.236587, linear: 2.394675, quadratic: 5.539395, cubic: -32.125258 },
    CurveSegment { begin: 0.375, constant: 0.559730, linear: 2.273652, quadratic: -5.029012, cubic: 5.223910 },
    CurveSegment { begin: 0.5, constant: 0.775561, linear: 1.261270, quadratic: -2.924716, cubic: 3.560115 },
    CurveSegment { begin: 0.625, constant: 0.894475, linear: 0.696971, quadratic: -1.630382, cubic: 1.662112 },
    CurveSegment { begin: 0.75, constant: 0.959368, linear: 0.367287, quadratic: -1.023499, cubic: 0.869550 },
    CurveSegment { begin: 0.875, constant: 0.990985, linear: 0.152173, quadratic: -0.703852, cubic: 0.507522 },
];

/// Piecewise cubic Hermite approximation of CSS `cubic-bezier(0.4, 0, 1, 1)`
/// (close), 4 segments, max error ~0.0016.
const CLOSE_CURVE: [CurveSegment; 4] = [
    CurveSegment { begin: 0.0, constant: 0.0, linear: 0.0, quadratic: 1.935134, cubic: -1.428438 },
    CurveSegment { begin: 0.25, constant: 0.098627, linear: 0.699735, quadratic: 0.934768, cubic: -0.458798 },
    CurveSegment { begin: 0.5, constant: 0.324815, linear: 1.081094, quadratic: 0.601431, cubic: -0.165908 },
    CurveSegment { begin: 0.75, constant: 0.630085, linear: 1.350702, quadratic: 0.283622, cubic: 0.928820 },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SlideDirection {
    Open,
    Close,
}

fn curve_for(direction: SlideDirection) -> &'static [CurveSegment] {
    match direction {
        SlideDirection::Open => &OPEN_CURVE,
        SlideDirection::Close => &CLOSE_CURVE,
    }
}

/// Validated native slide request (DIP / seconds). `duration_s == 0` means a
/// static snap to `to_dip` (reduced motion / no WAAPI). `begin_time_epoch_ms` is
/// the shared wall-clock deadline (Unix epoch ms) the slide must start at.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct SlideRequest {
    pub direction: SlideDirection,
    pub from_dip: f32,
    pub to_dip: f32,
    pub duration_s: f64,
    pub begin_time_epoch_ms: f64,
}

/// Parse + validate the frontend payload. Pure so it is unit-tested without
/// DirectComposition.
pub(crate) fn parse_slide_request(
    direction: &str,
    from_dip: f64,
    to_dip: f64,
    duration_ms: f64,
    begin_time_epoch_ms: f64,
) -> Result<SlideRequest, String> {
    let direction = match direction.trim().to_ascii_lowercase().as_str() {
        "open" => SlideDirection::Open,
        "close" => SlideDirection::Close,
        other => return Err(format!("invalid slide direction '{other}'")),
    };
    if !from_dip.is_finite() || !to_dip.is_finite() || !duration_ms.is_finite() {
        return Err("slide values must be finite".to_string());
    }
    if !begin_time_epoch_ms.is_finite() || begin_time_epoch_ms <= 0.0 {
        return Err("slide begin time must be a positive finite epoch ms".to_string());
    }
    if from_dip.abs() > MAX_SLIDE_OFFSET_DIP || to_dip.abs() > MAX_SLIDE_OFFSET_DIP {
        return Err("slide offset is out of range".to_string());
    }
    if !(0.0..=MAX_SLIDE_DURATION_MS).contains(&duration_ms) {
        return Err("slide duration is out of range".to_string());
    }
    Ok(SlideRequest {
        direction,
        from_dip: from_dip as f32,
        to_dip: to_dip as f32,
        duration_s: duration_ms / 1000.0,
        begin_time_epoch_ms,
    })
}

/// Current wall-clock time as Unix epoch milliseconds (same clock as the
/// frontend's `performance.timeOrigin + performance.now()`).
fn system_epoch_ms() -> Result<f64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs_f64() * 1000.0)
        .map_err(|error| format!("system clock is before the unix epoch: {error}"))
}

/// Current QPC ticks + frequency. DComp's `SetAbsoluteBeginTime` works in
/// these ticks (the same clock as `DCOMPOSITION_FRAME_STATISTICS.currentTime`).
fn query_performance_now() -> Result<(i64, i64), String> {
    let mut counter = 0i64;
    let mut frequency = 0i64;
    call("QueryPerformanceCounter", unsafe {
        QueryPerformanceCounter(&mut counter)
    })?;
    call("QueryPerformanceFrequency", unsafe {
        QueryPerformanceFrequency(&mut frequency)
    })?;
    Ok((counter, frequency))
}

/// Map a wall-clock epoch deadline to QPC ticks. Pure (unit-tested without
/// DirectComposition): a deadline in the past maps to a past QPC tick, which
/// makes DComp sample the animation mid-curve (late IPC catch-up).
fn qpc_begin_from_epoch(
    now_epoch_ms: f64,
    begin_time_epoch_ms: f64,
    qpc_now: i64,
    qpc_freq: i64,
) -> Result<i64, String> {
    if !now_epoch_ms.is_finite() || !begin_time_epoch_ms.is_finite() {
        return Err("epoch times must be finite".to_string());
    }
    if qpc_freq <= 0 {
        return Err(format!("invalid QPC frequency {qpc_freq}"));
    }
    let delta_ms = begin_time_epoch_ms - now_epoch_ms;
    if !delta_ms.is_finite() {
        return Err("slide begin time delta is not finite".to_string());
    }
    let delta_ticks = (delta_ms * qpc_freq as f64 / 1000.0).round();
    if !delta_ticks.is_finite()
        || delta_ticks < i64::MIN as f64
        || delta_ticks > i64::MAX as f64
    {
        return Err("slide begin time is out of range for QPC".to_string());
    }
    qpc_now
        .checked_add(delta_ticks as i64)
        .ok_or_else(|| "slide begin time overflows QPC ticks".to_string())
}

/// Last slide state of the UI host (pure part, unit-tested). `offset_y` is the
/// logical target/current offset of `slide_parent` in DIP; `animating` is true
/// while a DComp animation owns the property.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct SlideState {
    offset_y: f32,
    animating: bool,
}

impl SlideState {
    fn on_start(&mut self, to_dip: f32, animated: bool) {
        self.offset_y = to_dip;
        self.animating = animated;
    }

    fn on_snap(&mut self, to_dip: f32) {
        self.offset_y = to_dip;
        self.animating = false;
    }

    /// A window resize/DPI change only needs a UI commit when a slide animation
    /// is running or a non-zero resting/closed offset would go stale.
    fn needs_reset_on_layout_change(&self) -> bool {
        self.animating || self.offset_y != 0.0
    }
}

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
    /// Sole parent of the render-thread video visual. S4 animates this visual
    /// (offsetY in DIP) to slide the DComp video together with the DOM panel;
    /// the WebView2 visual is a sibling above it and does NOT move.
    slide_parent: IDCompositionVisual,
    webview_visual: IDCompositionVisual,
    /// UI-side reference to the render-thread video visual currently inserted
    /// under `slide_parent` (`None` = detached). Kept as a COM reference so the
    /// host can remove it on exit/teardown even after the render pipeline drops
    /// its own reference.
    attached_video: Option<IDCompositionVisual>,
    slide: SlideState,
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
        // Bottom-to-top order under root: [slide_parent, webview_visual].
        // insertAbove=true with a NULL reference inserts below all siblings,
        // so slide_parent goes first and webview_visual is inserted above it.
        call("root.AddVisual(slide_parent)", unsafe {
            root.AddVisual(&slide_parent, true, None::<&IDCompositionVisual>)
        })?;
        call("root.AddVisual(webview above slide_parent)", unsafe {
            root.AddVisual(
                &webview_visual,
                true,
                Some(&slide_parent),
            )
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
            slide: SlideState::default(),
        })
    }

    fn commit(&self) -> Result<(), String> {
        call("Commit(host tree)", unsafe { self.device2.Commit() })
    }

    /// Build the DComp animation for `request` on the host's UI device. Each
    /// curve segment is converted from normalized time to the animation's local
    /// seconds and from easing value (0..1) to DIP:
    /// `value(s) = (from + delta*d) + (delta*c/T)s + (delta*b/T^2)s^2 +
    /// (delta*a/T^3)s^3`.
    fn build_slide_animation(
        &self,
        request: SlideRequest,
        begin_qpc: i64,
    ) -> Result<IDCompositionAnimation, String> {
        let animation = call("CreateAnimation(slide_parent)", unsafe {
            self.device2.CreateAnimation()
        })?;
        let total = request.duration_s;
        let from = f64::from(request.from_dip);
        let delta = f64::from(request.to_dip) - from;
        for segment in curve_for(request.direction) {
            let begin = segment.begin * total;
            let constant = (from + delta * segment.constant) as f32;
            let linear = (delta * segment.linear / total) as f32;
            let quadratic = (delta * segment.quadratic / (total * total)) as f32;
            let cubic = (delta * segment.cubic / (total * total * total)) as f32;
            call("AddCubic(slide_parent)", unsafe {
                animation.AddCubic(begin, constant, linear, quadratic, cubic)
            })?;
        }
        call("End(slide_parent)", unsafe {
            animation.End(total, request.to_dip)
        })?;
        call("SetAbsoluteBeginTime(slide_parent)", unsafe {
            animation.SetAbsoluteBeginTime(begin_qpc)
        })?;
        Ok(animation)
    }

    /// Start (or replace) the `slide_parent` offsetY animation and commit the
    /// UI device. `SetOffsetY(animation)` copies the animation and replaces any
    /// previous animation, so a rapid toggle atomically supersedes the old one.
    fn slide_start(&mut self, request: SlideRequest) -> Result<(), String> {
        if request.duration_s <= 0.0 {
            return self.slide_snap(request.to_dip);
        }
        let (qpc_now, qpc_freq) = query_performance_now()?;
        let begin_qpc = qpc_begin_from_epoch(
            system_epoch_ms()?,
            request.begin_time_epoch_ms,
            qpc_now,
            qpc_freq,
        )?;
        let animation = self.build_slide_animation(request, begin_qpc)?;
        call("slide_parent.SetOffsetY(animation)", unsafe {
            self.slide_parent.SetOffsetY(&animation)
        })?;
        if let Err(error) = self.commit() {
            // Best-effort release so a failed start cannot leave a stale
            // offset parked on slide_parent while the frontend falls back.
            let _ = self.slide_snap(0.0);
            return Err(error);
        }
        self.slide.on_start(request.to_dip, true);
        Ok(())
    }

    /// Snap `slide_parent` offsetY to a static value (removes any animation)
    /// and commit the UI device.
    fn slide_snap(&mut self, offset_dip: f32) -> Result<(), String> {
        call("slide_parent.SetOffsetY2", unsafe {
            self.slide_parent.SetOffsetY2(offset_dip)
        })?;
        self.commit()?;
        self.slide.on_snap(offset_dip);
        Ok(())
    }

    /// Reset the slide offset to resting (0) when the window layout changed or
    /// a new visual is attached/detached. No-op when already at rest.
    fn reset_slide_if_needed(&mut self) -> Result<(), String> {
        if !self.slide.needs_reset_on_layout_change() {
            return Ok(());
        }
        self.slide_snap(0.0)
    }

    /// Insert the render-thread video visual as the sole child of
    /// `slide_parent` and commit the UI device. Takes ownership of `visual`
    /// (the host keeps one reference while attached). Also resets any leftover
    /// slide offset so a reattached (retarget) visual starts at rest.
    fn attach_video(&mut self, visual: IDCompositionVisual) -> Result<(), String> {
        if self.attached_video.is_some() {
            return Err("a video visual is already attached to slide_parent".to_string());
        }
        call("slide_parent.AddVisual(video)", unsafe {
            self.slide_parent
                .AddVisual(&visual, true, None::<&IDCompositionVisual>)
        })?;
        // Reset in the same commit: SetOffsetY2 removes any animation. A
        // failure here is rolled back with the tree mutation below.
        let reset = call("slide_parent.SetOffsetY2(reset)", unsafe {
            self.slide_parent.SetOffsetY2(0.0)
        });
        if let Err(error) = reset {
            let _ = call("slide_parent.RemoveVisual(video rollback)", unsafe {
                self.slide_parent.RemoveVisual(&visual)
            });
            let _ = self.commit();
            return Err(error);
        }
        if let Err(error) = self.commit() {
            // Roll the tree mutation back best-effort: a failed commit must not
            // leave the host claiming an attached visual.
            let _ = call("slide_parent.RemoveVisual(video rollback)", unsafe {
                self.slide_parent.RemoveVisual(&visual)
            });
            let _ = self.commit();
            return Err(error);
        }
        self.slide.on_snap(0.0);
        self.attached_video = Some(visual);
        Ok(())
    }

    /// Remove `visual` from `slide_parent`, reset the slide offset and commit
    /// the UI device. Idempotent when already detached (exit may have removed
    /// it first).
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
        let reset = call("slide_parent.SetOffsetY2(reset)", unsafe {
            self.slide_parent.SetOffsetY2(0.0)
        });
        self.attached_video = None;
        removed?;
        reset?;
        self.commit()?;
        self.slide.on_snap(0.0);
        Ok(())
    }

    /// Remove whichever video visual is currently attached (exit/teardown
    /// backstop) and reset the slide offset. Best-effort: logs never fail the
    /// caller.
    fn detach_attached_video(&mut self) -> Result<(), String> {
        let visual = self.attached_video.take();
        let had_video = visual.is_some();
        let needs_reset = self.slide.needs_reset_on_layout_change();
        if let Some(visual) = visual {
            call("slide_parent.RemoveVisual(video)", unsafe {
                self.slide_parent.RemoveVisual(&visual)
            })?;
        }
        if had_video || needs_reset {
            call("slide_parent.SetOffsetY2(reset)", unsafe {
                self.slide_parent.SetOffsetY2(0.0)
            })?;
            self.commit()?;
            self.slide.on_snap(0.0);
        }
        Ok(())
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
        "[composition-host] video visual attached under slide_parent (webview_visual sibling above) hwnd=0x{hwnd:X}"
    );
    Ok(Some(HostedVideoVisual {
        owned: Some(SendOwnedVisual::new(visual)),
    }))
}

/// S4: start (or replace) the native DComp slide of `slide_parent` on the UI
/// thread. Returns `Ok(true)` when the composition host handled the slide
/// (frontend freezes per-frame rect tracking and uses the resting base rect),
/// `Ok(false)` when there is no host (windowed fallback / PiP / torn down) or
/// the DComp animation failed (frontend falls back to per-frame rect tracking).
/// Synchronous Tauri commands run on the UI thread, where `MAIN_HOST` lives.
#[tauri::command]
pub fn video_host_slide_start(
    direction: String,
    from_dip: f64,
    to_dip: f64,
    duration_ms: f64,
    begin_time_epoch_ms: f64,
) -> Result<bool, String> {
    let request = parse_slide_request(
        &direction,
        from_dip,
        to_dip,
        duration_ms,
        begin_time_epoch_ms,
    )?;
    let handled = MAIN_HOST.with(|slot| match slot.borrow_mut().as_mut() {
        Some(host) => match host.slide_start(request) {
            Ok(()) => true,
            Err(error) => {
                log::warn!(
                    "[composition-host] slide start failed, falling back to DOM rect tracking: {error}"
                );
                // The failed start may have installed an animation on the
                // slide_parent property before the commit failed; release it
                // best-effort so the fallback base rect is not double-offset.
                if let Err(reset_error) = host.slide_snap(0.0) {
                    log::warn!("[composition-host] slide reset after failed start failed: {reset_error}");
                }
                false
            }
        },
        None => false,
    });
    Ok(handled)
}

/// S4: snap `slide_parent` offsetY to `offset_dip` (DIP) and remove any
/// running animation. Returns whether the composition host handled it;
/// `Ok(false)` is a safe no-op when no host exists.
#[tauri::command]
pub fn video_host_slide_end(offset_dip: f64) -> Result<bool, String> {
    if !offset_dip.is_finite() || offset_dip.abs() > MAX_SLIDE_OFFSET_DIP {
        return Err("slide offset is out of range".to_string());
    }
    let handled = MAIN_HOST.with(|slot| match slot.borrow_mut().as_mut() {
        Some(host) => match host.slide_snap(offset_dip as f32) {
            Ok(()) => true,
            Err(error) => {
                log::warn!("[composition-host] slide end snap failed: {error}");
                false
            }
        },
        None => false,
    });
    Ok(handled)
}

/// S4: reset the slide offset to resting on a main-window resize/DPI change.
/// No-op when the host is absent or already at rest (the common case).
pub(crate) fn reset_slide_for_layout_change() {
    MAIN_HOST.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(host) = slot.as_mut() else {
            return;
        };
        if let Err(error) = host.reset_slide_if_needed() {
            log::warn!("[composition-host] slide reset after layout change failed: {error}");
        }
    });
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
        match host.detach_attached_video() {
            Ok(()) => log::info!(
                "[composition-host] video visual detached / slide animation stopped before render-thread join"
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
        // Stop any slide animation/offset even when no video visual was attached.
        if let Err(error) = call("slide_parent.SetOffsetY2(reset)", unsafe {
            host.slide_parent.SetOffsetY2(0.0)
        }) {
            log::warn!("[composition-host] teardown slide reset failed: {error}");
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

    /// Pure model of the DComp tree mirroring the documented
    /// `IDCompositionVisual::AddVisual` insert rule (bottom-to-top order), so
    /// the S4 tree shape (root -> [slide_parent -> [video], webview]) and the
    /// attach/detach/retarget/exit lifecycles are unit-tested without
    /// DirectComposition.
    #[derive(Debug, Default, PartialEq, Eq)]
    struct VisualChildren {
        children: Vec<&'static str>,
    }

    impl VisualChildren {
        fn add(
            &mut self,
            child: &'static str,
            insert_above: bool,
            reference: Option<&'static str>,
        ) -> Result<(), String> {
            if self.children.contains(&child) {
                return Err(format!("{child} is already a child"));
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
                .ok_or_else(|| format!("{child} is not a child"))?;
            self.children.remove(index);
            Ok(())
        }
    }

    #[derive(Debug, Default, PartialEq, Eq)]
    struct HostTree {
        root: VisualChildren,
        slide_parent: VisualChildren,
    }

    /// Mirrors `MainCompositionHost::create`'s tree: root children
    /// [slide_parent, webview_visual] (webview above), slide_parent empty.
    fn s4_tree() -> HostTree {
        let mut tree = HostTree::default();
        tree.root
            .add("slide_parent", true, None)
            .expect("slide_parent");
        tree.root
            .add("webview_visual", true, Some("slide_parent"))
            .expect("webview_visual");
        tree
    }

    fn attach_video(tree: &mut HostTree) -> Result<(), String> {
        tree.slide_parent.add("video_visual", true, None)
    }

    #[test]
    fn s4_tree_keeps_webview_as_sibling_above_slide_parent() {
        let mut tree = s4_tree();
        assert_eq!(
            tree.root.children,
            vec!["slide_parent", "webview_visual"],
            "webview must stay a sibling ABOVE slide_parent so animating slide_parent never moves the WebView page"
        );
        assert!(
            tree.slide_parent.children.is_empty(),
            "slide_parent must not contain webview_visual"
        );

        attach_video(&mut tree).expect("video attach");
        assert_eq!(tree.slide_parent.children, vec!["video_visual"]);
        assert_eq!(
            tree.root.children,
            vec!["slide_parent", "webview_visual"],
            "root z-order unchanged by video attach; video paints below the WebView2 visual"
        );
        assert!(
            attach_video(&mut tree).is_err(),
            "slide_parent holds at most one render video visual"
        );
    }

    #[test]
    fn retarget_and_exit_detach_video_but_keep_host_tree() {
        let mut tree = s4_tree();
        attach_video(&mut tree).expect("main attach");
        // main -> pip: detach main video; webview/host tree persists.
        tree.slide_parent
            .remove("video_visual")
            .expect("detach for pip");
        assert!(tree.slide_parent.children.is_empty());
        assert_eq!(tree.root.children, vec!["slide_parent", "webview_visual"]);
        assert!(
            tree.slide_parent.remove("video_visual").is_err(),
            "detach is not sticky"
        );
        // pip -> main: reattach under the same slide_parent; webview untouched.
        attach_video(&mut tree).expect("reattach on return to main");
        assert_eq!(tree.slide_parent.children, vec!["video_visual"]);
        assert_eq!(tree.root.children, vec!["slide_parent", "webview_visual"]);
        // exit detach leaves the tree shape that teardown_host then SetRoot(None)s.
        tree.slide_parent
            .remove("video_visual")
            .expect("exit detach");
        assert!(tree.slide_parent.children.is_empty());
    }

    #[test]
    fn add_visual_null_reference_follows_documented_z_order() {
        // Guards the model itself against a wrong reading of the AddVisual docs.
        let mut model = VisualChildren::default();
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

    // -----------------------------------------------------------------------
    // S4 slide curve / request / state (pure; no DirectComposition)
    // -----------------------------------------------------------------------

    /// Evaluate a CSS cubic-bezier easing at x (numerically solves the
    /// parameter u for the x coordinate, then returns y).
    fn css_cubic_bezier(x1: f64, y1: f64, x2: f64, y2: f64, x: f64) -> f64 {
        let bx = |u: f64| 3.0 * (1.0 - u) * (1.0 - u) * u * x1 + 3.0 * (1.0 - u) * u * u * x2 + u * u * u;
        let by = |u: f64| 3.0 * (1.0 - u) * (1.0 - u) * u * y1 + 3.0 * (1.0 - u) * u * u * y2 + u * u * u;
        let (mut lo, mut hi) = (0.0, 1.0);
        for _ in 0..60 {
            let mid = (lo + hi) / 2.0;
            if bx(mid) < x {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        by((lo + hi) / 2.0)
    }

    fn eval_curve(direction: SlideDirection, u: f64) -> f64 {
        let segments = curve_for(direction);
        let segment = segments
            .iter()
            .rev()
            .find(|segment| u >= segment.begin)
            .expect("curve has a segment at 0");
        let s = u - segment.begin;
        segment.constant
            + segment.linear * s
            + segment.quadratic * s * s
            + segment.cubic * s * s * s
    }

    #[test]
    fn slide_curves_approximate_css_cubic_bezier_and_are_ordered() {
        for (direction, (x1, y1, x2, y2), tolerance) in [
            (SlideDirection::Open, (0.4, 0.0, 0.2, 1.0), 0.003),
            (SlideDirection::Close, (0.4, 0.0, 1.0, 1.0), 0.003),
        ] {
            let segments = curve_for(direction);
            assert_eq!(segments[0].begin, 0.0);
            assert_eq!(segments[0].constant, 0.0);
            for pair in segments.windows(2) {
                assert!(pair[1].begin > pair[0].begin, "begin offsets strictly increase");
            }
            let mut max_error = 0.0f64;
            for i in 0..=200 {
                let u = f64::from(i) / 200.0;
                let expected = css_cubic_bezier(x1, y1, x2, y2, u);
                let actual = eval_curve(direction, u);
                max_error = max_error.max((actual - expected).abs());
            }
            assert!(
                max_error < tolerance,
                "{direction:?} curve max error {max_error} >= {tolerance}"
            );
            // End samples are effectively 0 and 1 (End() pins the exact final
            // value for the real animation).
            assert!(eval_curve(direction, 0.0).abs() < 1e-3);
            assert!((eval_curve(direction, 1.0) - 1.0).abs() < 1e-2);
        }
    }

    #[test]
    fn parse_slide_request_accepts_valid_payloads_and_snaps() {
        let open = parse_slide_request("open", 768.0, 0.0, 280.0, 1_700_000_000_000.0)
            .expect("open request");
        assert_eq!(
            open,
            SlideRequest {
                direction: SlideDirection::Open,
                from_dip: 768.0,
                to_dip: 0.0,
                duration_s: 0.28,
                begin_time_epoch_ms: 1_700_000_000_000.0,
            }
        );
        let snap = parse_slide_request("CLOSE", 0.0, 120.5, 0.0, 1_700_000_000_000.0)
            .expect("snap request");
        assert_eq!(snap.direction, SlideDirection::Close);
        assert_eq!(snap.duration_s, 0.0);
        assert_eq!(snap.to_dip, 120.5);
        assert_eq!(snap.begin_time_epoch_ms, 1_700_000_000_000.0);
    }

    #[test]
    fn parse_slide_request_rejects_invalid_values() {
        for bad in [
            parse_slide_request("sideways", 0.0, 0.0, 280.0, 1_700_000_000_000.0),
            parse_slide_request("open", f64::NAN, 0.0, 280.0, 1_700_000_000_000.0),
            parse_slide_request("open", 0.0, f64::INFINITY, 280.0, 1_700_000_000_000.0),
            parse_slide_request("open", 0.0, 0.0, f64::NAN, 1_700_000_000_000.0),
            parse_slide_request("open", 0.0, 0.0, -1.0, 1_700_000_000_000.0),
            parse_slide_request("open", 0.0, 0.0, MAX_SLIDE_DURATION_MS + 1.0, 1_700_000_000_000.0),
            parse_slide_request("open", MAX_SLIDE_OFFSET_DIP + 1.0, 0.0, 280.0, 1_700_000_000_000.0),
            parse_slide_request("open", 0.0, 0.0, 280.0, f64::NAN),
            parse_slide_request("open", 0.0, 0.0, 280.0, f64::INFINITY),
            parse_slide_request("open", 0.0, 0.0, 280.0, 0.0),
            parse_slide_request("open", 0.0, 0.0, 280.0, -1.0),
        ] {
            assert!(bad.is_err(), "invalid slide request must be rejected");
        }
    }

    #[test]
    fn qpc_begin_from_epoch_maps_future_and_past_deadlines() {
        // 10 MHz QPC (100ns ticks), common on Windows.
        let freq = 10_000_000i64;
        let qpc_now = 50_000_000i64;
        let now_epoch = 1_700_000_000_000.0;

        // Deadline 33.333ms in the future -> 333_333 ticks ahead.
        let future =
            qpc_begin_from_epoch(now_epoch, now_epoch + 1000.0 / 30.0, qpc_now, freq)
                .expect("future deadline");
        assert_eq!(future, qpc_now + 333_333);

        // Late IPC: the deadline is already 100ms in the past -> QPC begin
        // time in the past, so DirectComposition samples mid-animation.
        let past = qpc_begin_from_epoch(now_epoch, now_epoch - 100.0, qpc_now, freq)
            .expect("past deadline");
        assert_eq!(past, qpc_now - 1_000_000);

        // Same instant -> no offset.
        let exact = qpc_begin_from_epoch(now_epoch, now_epoch, qpc_now, freq)
            .expect("exact deadline");
        assert_eq!(exact, qpc_now);
    }

    #[test]
    fn qpc_begin_from_epoch_rejects_invalid_inputs() {
        assert!(qpc_begin_from_epoch(f64::NAN, 1.0, 0, 10_000_000).is_err());
        assert!(qpc_begin_from_epoch(1.0, f64::INFINITY, 0, 10_000_000).is_err());
        assert!(qpc_begin_from_epoch(1.0, 2.0, 0, 0).is_err());
        assert!(qpc_begin_from_epoch(1.0, 2.0, 0, -1).is_err());
        assert!(qpc_begin_from_epoch(1.0, f64::MAX, 0, 10_000_000).is_err());
    }

    #[test]
    fn slide_state_replaces_on_rapid_start_and_snaps_clear_animation() {
        let mut state = SlideState::default();
        assert!(!state.needs_reset_on_layout_change());

        // open: animate from viewport height to 0.
        state.on_start(0.0, true);
        assert_eq!(state.offset_y, 0.0);
        assert!(state.animating);
        assert!(state.needs_reset_on_layout_change());

        // rapid close mid-open: new animation replaces old one, target = height.
        state.on_start(768.0, true);
        assert_eq!(state.offset_y, 768.0);
        assert!(state.animating);

        // finish/cancel snaps and clears animation.
        state.on_snap(768.0);
        assert!(!state.animating);
        assert_eq!(state.offset_y, 768.0);
        assert!(state.needs_reset_on_layout_change(), "closed offset is non-zero");

        // reduced-motion/no-WAAPI instant start: snap target without animation.
        state.on_start(0.0, false);
        assert!(!state.animating);
        assert!(!state.needs_reset_on_layout_change(), "open rest is 0");

        // layout reset returns to rest 0.
        state.on_start(768.0, true);
        state.on_snap(0.0);
        assert!(!state.needs_reset_on_layout_change());
    }
}
