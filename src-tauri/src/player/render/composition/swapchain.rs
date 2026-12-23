//! D3D11 composition swap-chain presentation (native render path).
//!
//! The swap chain is created on the same `ID3D11Device` that mpv renders with
//! and bound to the existing DirectComposition visual via
//! `SetContent(swapchain)`. Frame flow: `GetBuffer(0)` backbuffer texture ->
//! mpv D3D11 render into it -> release backbuffer ref -> `Present(1, 0)` ->
//! bounded wait on the frame-latency waitable -> `GetFrameStatistics` ->
//! `report_swap` once. No wait/stats/report happens before Present.
//!
//! `GetBuffer(0)` references are acquired per rendered frame and released
//! before Present, so `ResizeBuffers` never has an outstanding backbuffer or
//! RTV reference to wait for; no persistent RTV is created (mpv wraps the
//! texture itself through `MPV_RENDER_PARAM_D3D11_FBO`).

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, Ordering};

use windows::core::{HRESULT, Interface, IUnknown};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::Graphics::DirectComposition::IDCompositionVisual;
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_IGNORE, DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020, DXGI_COLOR_SPACE_TYPE,
    DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R10G10B10A2_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIAdapter, IDXGIDevice, IDXGIFactory2, IDXGIOutput, IDXGISwapChain1, IDXGISwapChain2,
    IDXGISwapChain3, DXGI_FRAME_STATISTICS, DXGI_PRESENT, DXGI_PRESENT_ALLOW_TEARING,
    DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT, DXGI_SWAP_CHAIN_DESC1,
    DXGI_SWAP_CHAIN_FLAG, DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING,
    DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT, DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
    DXGI_USAGE_RENDER_TARGET_OUTPUT,
};
use windows_sys::Win32::Foundation::{
    GetLastError, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::Threading::WaitForSingleObject;

use super::draw::{call, CompositionError};
use crate::player::phase4::{
    self, HdrColorSpacePlan, HdrSwapchainPlan, SwapchainFormatPlan, VrrPresentPlan,
};

/// Two buffers (flip-sequential double buffering) as verified by the spike.
const SWAPCHAIN_BUFFER_COUNT: u32 = 2;
/// Composition content format matching the D3D11 render backend's BGRA path.
/// This is the exact default/off path; HDR10 (R10G10B10A2) is opt-in and
/// UNVERIFIED ON HARDWARE behind `DRPLAY_EXPERIMENTAL_HDR`.
pub(super) const SWAPCHAIN_FORMAT: DXGI_FORMAT = DXGI_FORMAT_B8G8R8A8_UNORM;
const SWAPCHAIN_FORMAT_LABEL: &str = "B8G8R8A8_UNORM";
const HDR10_SWAPCHAIN_FORMAT_LABEL: &str = "R10G10B10A2_UNORM";
const SWAPCHAIN_FLAGS: DXGI_SWAP_CHAIN_FLAG = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
const SWAPCHAIN_MAX_FRAME_LATENCY: u32 = 1;
const PRESENT_SYNC_INTERVAL: u32 = 1;
const PRESENT_FLAGS: DXGI_PRESENT = DXGI_PRESENT(0);

/// One-time warn guard for the HDR10 -> SDR fallback (never per frame).
static HDR_SETUP_FALLBACK_LOGGED: AtomicBool = AtomicBool::new(false);

fn plan_format(plan: &HdrSwapchainPlan) -> (DXGI_FORMAT, &'static str) {
    match plan.format {
        SwapchainFormatPlan::SdrBgra8 => (SWAPCHAIN_FORMAT, SWAPCHAIN_FORMAT_LABEL),
        SwapchainFormatPlan::Hdr10R10G10B10A2 => {
            (DXGI_FORMAT_R10G10B10A2_UNORM, HDR10_SWAPCHAIN_FORMAT_LABEL)
        }
    }
}

fn plan_color_space(plan: &HdrSwapchainPlan) -> Option<DXGI_COLOR_SPACE_TYPE> {
    if !plan.set_color_space {
        return None;
    }
    plan.color_space.map(|space| match space {
        HdrColorSpacePlan::G2084NoneP2020 => DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020,
    })
}

fn swapchain_flags_for(plan: &VrrPresentPlan) -> DXGI_SWAP_CHAIN_FLAG {
    if plan.allow_tearing {
        // UNVERIFIED ON HARDWARE: ALLOW_TEARING on a DComp composition
        // swapchain with a waitable object is not hardware-verified.
        DXGI_SWAP_CHAIN_FLAG(
            SWAPCHAIN_FLAGS.0 | DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING.0,
        )
    } else {
        SWAPCHAIN_FLAGS
    }
}

fn present_flags_for(plan: &VrrPresentPlan) -> DXGI_PRESENT {
    if plan.allow_tearing {
        // UNVERIFIED ON HARDWARE: DXGI_PRESENT_ALLOW_TEARING requires sync 0.
        DXGI_PRESENT_ALLOW_TEARING
    } else {
        PRESENT_FLAGS
    }
}

/// Bounded wait for the frame-latency waitable. The spike measured ~2us on the
/// normal path; 500ms is a hang guard, far above a missed vblank and far below
/// any user-visible stall.
pub(crate) const FRAME_LATENCY_WAIT_TIMEOUT_MS: u32 = 500;

/// `DXGI_ERROR_FRAME_STATISTICS_DISJOINT` (0x887A000B) is returned by
/// `IDXGISwapChain::GetFrameStatistics` on the first call and after
/// `ResizeBuffers`; it means the statistics sample was reset, not a failure.
pub(crate) const DXGI_ERROR_FRAME_STATISTICS_DISJOINT_CODE: u32 = 0x887A000B;

/// Whether an HRESULT from `GetFrameStatistics` is the tolerated disjoint reset.
pub(crate) fn is_disjoint_stats_hr(hr: HRESULT) -> bool {
    hr.0 as u32 == DXGI_ERROR_FRAME_STATISTICS_DISJOINT_CODE
}

/// Outcome of one `IDXGISwapChain::GetFrameStatistics` read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FrameStatsOutcome {
    Sampled {
        present_count: u32,
        sync_refresh_count: u32,
    },
    Disjoint,
    Failed(String),
}

fn hr_error(step: &'static str, hr: HRESULT) -> CompositionError {
    CompositionError::Call {
        step,
        detail: format!("HRESULT 0x{:08X}", hr.0 as u32),
    }
}

/// Owned frame-latency waitable handle; closed on drop (including pipeline
/// teardown and retarget, which drops the old swap chain).
struct FrameLatencyWaitable {
    handle: HANDLE,
}

impl FrameLatencyWaitable {
    fn new(handle: HANDLE) -> Result<Self, CompositionError> {
        if handle.is_invalid() {
            return Err(CompositionError::Call {
                step: "GetFrameLatencyWaitableObject",
                detail: "returned an invalid handle".to_string(),
            });
        }
        Ok(Self { handle })
    }

    /// Bounded wait; never unbounded. Any failure is classified in the error.
    fn wait(&self) -> Result<(), CompositionError> {
        // SAFETY: handle came from GetFrameLatencyWaitableObject and stays
        // open until this value drops on the same render thread.
        let result = unsafe {
            WaitForSingleObject(self.handle.0, FRAME_LATENCY_WAIT_TIMEOUT_MS)
        };
        match result {
            WAIT_OBJECT_0 => Ok(()),
            WAIT_TIMEOUT => Err(CompositionError::Call {
                step: "WaitForSingleObject(frame latency)",
                detail: format!("timed out after {FRAME_LATENCY_WAIT_TIMEOUT_MS}ms"),
            }),
            WAIT_FAILED => {
                // SAFETY: reading this thread's last-error value.
                let code = unsafe { GetLastError() };
                Err(CompositionError::Call {
                    step: "WaitForSingleObject(frame latency)",
                    detail: format!("WAIT_FAILED (win32 error {code})"),
                })
            }
            other => Err(CompositionError::Call {
                step: "WaitForSingleObject(frame latency)",
                detail: format!("unexpected wait result {other}"),
            }),
        }
    }
}

impl Drop for FrameLatencyWaitable {
    fn drop(&mut self) {
        if !self.handle.is_invalid() {
            // SAFETY: handle is owned by this value and closed exactly once.
            if let Err(error) = unsafe { CloseHandle(self.handle) } {
                log::warn!(
                    "[player] module=player::render/swapchain CloseHandle(frame latency waitable) failed: {error}"
                );
            }
        }
    }
}

/// One composition swap chain + its frame-latency waitable.
pub(super) struct SwapChainPresenter {
    swapchain: IDXGISwapChain2,
    waitable: FrameLatencyWaitable,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    format_label: &'static str,
    flags: DXGI_SWAP_CHAIN_FLAG,
    present_plan: VrrPresentPlan,
    unverified_on_hardware: bool,
    disjoint_events: Cell<u32>,
    _last_stats: Cell<Option<DXGI_FRAME_STATISTICS>>,
}

impl SwapChainPresenter {
    pub(super) fn create(
        device: &ID3D11Device,
        width: u32,
        height: u32,
    ) -> Result<Self, CompositionError> {
        let width = width.max(1);
        let height = height.max(1);
        // OFF-by-default plans: when both Phase 4 switches are off (or the
        // capability was auto-skipped) these are the exact legacy values:
        // B8G8R8A8_UNORM, FRAME_LATENCY_WAITABLE_OBJECT, Present(1, 0).
        let hdr_plan = phase4::hdr_swapchain_plan();
        let vrr_plan = phase4::vrr_present_plan();
        let flags = swapchain_flags_for(&vrr_plan);
        let (format, format_label) = plan_format(&hdr_plan);
        let color_space = plan_color_space(&hdr_plan);
        let unverified_on_hardware =
            hdr_plan.unverified_on_hardware || vrr_plan.unverified_on_hardware;
        match Self::create_with_format(
            device,
            width,
            height,
            format,
            format_label,
            flags,
            color_space,
            vrr_plan,
            unverified_on_hardware,
        ) {
            Ok(presenter) => Ok(presenter),
            // UNVERIFIED ON HARDWARE: an HDR10 setup failure (create, cast to
            // IDXGISwapChain3, CheckColorSpaceSupport, SetColorSpace1) falls
            // back once to the exact SDR BGRA8 path instead of leaving a
            // blank/broken window or panicking.
            Err(error) if color_space.is_some() => {
                if !HDR_SETUP_FALLBACK_LOGGED.swap(true, Ordering::Relaxed) {
                    log::warn!(
                        "[player][phase4] module=player::render/swapchain HDR10 swapchain setup failed; falling back to SDR B8G8R8A8_UNORM error={error} unverified_on_hardware=true"
                    );
                }
                Self::create_with_format(
                    device,
                    width,
                    height,
                    SWAPCHAIN_FORMAT,
                    SWAPCHAIN_FORMAT_LABEL,
                    flags,
                    None,
                    vrr_plan,
                    vrr_plan.unverified_on_hardware,
                )
            }
            Err(error) => Err(error),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn create_with_format(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        format: DXGI_FORMAT,
        format_label: &'static str,
        flags: DXGI_SWAP_CHAIN_FLAG,
        color_space: Option<DXGI_COLOR_SPACE_TYPE>,
        present_plan: VrrPresentPlan,
        unverified_on_hardware: bool,
    ) -> Result<Self, CompositionError> {
        let dxgi: IDXGIDevice =
            call("ID3D11Device -> IDXGIDevice", device.cast())?;
        let adapter: IDXGIAdapter =
            call("IDXGIDevice::GetAdapter", unsafe { dxgi.GetAdapter() })?;
        let factory: IDXGIFactory2 = call(
            "IDXGIAdapter::GetParent(IDXGIFactory2)",
            unsafe { adapter.GetParent() },
        )?;
        let device_unknown: IUnknown =
            call("ID3D11Device -> IUnknown", device.cast())?;
        let description = DXGI_SWAP_CHAIN_DESC1 {
            Width: width,
            Height: height,
            Format: format,
            Stereo: Default::default(),
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
            BufferCount: SWAPCHAIN_BUFFER_COUNT,
            Scaling: DXGI_SCALING_STRETCH,
            SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
            AlphaMode: DXGI_ALPHA_MODE_IGNORE,
            Flags: flags.0 as u32,
        };
        let swapchain1: IDXGISwapChain1 = call(
            "CreateSwapChainForComposition",
            // SAFETY: desc and device are live; restrict-to-output is None.
            unsafe {
                factory.CreateSwapChainForComposition(
                    &device_unknown,
                    &description,
                    None::<&IDXGIOutput>,
                )
            },
        )?;
        if let Some(color_space) = color_space {
            // UNVERIFIED ON HARDWARE: HDR10 swapchain color-space tagging.
            // Only run when the Prepared HDR plan is active; default/off path
            // never reaches this block (no IDXGISwapChain3 calls).
            let swapchain3: IDXGISwapChain3 = call(
                "IDXGISwapChain1 -> IDXGISwapChain3",
                swapchain1.cast(),
            )?;
            let support = call(
                "IDXGISwapChain3::CheckColorSpaceSupport",
                // SAFETY: live swapchain; query is side-effect free.
                unsafe { swapchain3.CheckColorSpaceSupport(color_space) },
            )?;
            if support & (DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT.0 as u32) == 0 {
                return Err(CompositionError::Call {
                    step: "CheckColorSpaceSupport",
                    detail: format!(
                        "color space {color_space:?} lacks PRESENT support (support=0x{support:08X})"
                    ),
                });
            }
            call(
                "IDXGISwapChain3::SetColorSpace1",
                // SAFETY: live swapchain; color space support checked above.
                unsafe { swapchain3.SetColorSpace1(color_space) },
            )?;
        }
        let swapchain: IDXGISwapChain2 = call(
            "IDXGISwapChain1 -> IDXGISwapChain2",
            swapchain1.cast(),
        )?;
        call(
            "SetMaximumFrameLatency",
            // SAFETY: swapchain was created with the waitable-object flag.
            unsafe { swapchain.SetMaximumFrameLatency(SWAPCHAIN_MAX_FRAME_LATENCY) },
        )?;
        // SAFETY: flag set above; returned handle is owned by us and closed on drop.
        let handle = unsafe { swapchain.GetFrameLatencyWaitableObject() };
        let waitable = FrameLatencyWaitable::new(handle)?;
        Ok(Self {
            swapchain,
            waitable,
            width,
            height,
            format,
            format_label,
            flags,
            present_plan,
            unverified_on_hardware,
            disjoint_events: Cell::new(0),
            _last_stats: Cell::new(None),
        })
    }

    pub(super) fn swapchain(&self) -> &IDXGISwapChain2 {
        &self.swapchain
    }

    pub(super) fn width(&self) -> u32 {
        self.width
    }

    pub(super) fn height(&self) -> u32 {
        self.height
    }

    pub(super) fn format_label(&self) -> &'static str {
        self.format_label
    }

    pub(super) fn flags_label(&self) -> &'static str {
        if self.flags.0 & DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING.0 != 0 {
            "FRAME_LATENCY_WAITABLE_OBJECT|ALLOW_TEARING"
        } else {
            "FRAME_LATENCY_WAITABLE_OBJECT"
        }
    }

    pub(super) fn unverified_on_hardware(&self) -> bool {
        self.unverified_on_hardware
    }

    pub(super) fn is_hdr(&self) -> bool {
        self.format == DXGI_FORMAT_R10G10B10A2_UNORM
    }

    /// Acquire the current backbuffer texture for one rendered frame. The
    /// caller drops it before Present/ResizeBuffers.
    pub(super) fn acquire_backbuffer(&self) -> Result<ID3D11Texture2D, CompositionError> {
        call(
            "IDXGISwapChain::GetBuffer(0)",
            // SAFETY: buffer index 0 is valid for a live swap chain.
            unsafe { self.swapchain.GetBuffer::<ID3D11Texture2D>(0) },
        )
    }

    /// `Present(1, 0)` (vsync-locked) by default. The Prepared experimental
    /// VRR plan uses `Present(0, DXGI_PRESENT_ALLOW_TEARING)` and is
    /// UNVERIFIED ON HARDWARE; audio-master sync stays unchanged either way.
    /// No wait/stats here.
    pub(super) fn present(&self) -> Result<(), CompositionError> {
        let sync_interval = if self.present_plan.allow_tearing {
            self.present_plan.sync_interval
        } else {
            PRESENT_SYNC_INTERVAL
        };
        let flags = present_flags_for(&self.present_plan);
        // SAFETY: live swap chain on the render thread.
        let hr = unsafe { self.swapchain.Present(sync_interval, flags) };
        if hr.is_ok() {
            Ok(())
        } else {
            Err(hr_error("IDXGISwapChain::Present", hr))
        }
    }

    pub(super) fn wait_latency(&self) -> Result<(), CompositionError> {
        self.waitable.wait()
    }

    /// Read frame statistics; disjoint is a non-fatal reset, other failures are
    /// returned classified (caller throttles logging, playback unaffected).
    pub(super) fn frame_statistics(&self) -> FrameStatsOutcome {
        let mut stats = DXGI_FRAME_STATISTICS::default();
        // SAFETY: stats is a live local out-parameter.
        match unsafe { self.swapchain.GetFrameStatistics(&mut stats) } {
            Ok(()) => {
                self._last_stats.set(Some(stats));
                FrameStatsOutcome::Sampled {
                    present_count: stats.PresentCount,
                    sync_refresh_count: stats.SyncRefreshCount,
                }
            }
            Err(error) => {
                let hr = error.code();
                if is_disjoint_stats_hr(hr) {
                    self.disjoint_events.set(self.disjoint_events.get().saturating_add(1));
                    self._last_stats.set(None);
                    FrameStatsOutcome::Disjoint
                } else {
                    FrameStatsOutcome::Failed(format!(
                        "module=player::render/swapchain step=GetFrameStatistics rect={}x{} format={} HRESULT 0x{:08X} ({error})",
                        self.width, self.height, self.format_label, hr.0 as u32
                    ))
                }
            }
        }
    }

    /// `ResizeBuffers` with the same buffer count/format/flags (including
    /// ALLOW_TEARING when the Prepared experimental VRR plan is active), then
    /// restore latency 1. No persistent backbuffer/RTV refs exist to release.
    pub(super) fn resize(&mut self, width: u32, height: u32) -> Result<(), CompositionError> {
        let width = width.max(1);
        let height = height.max(1);
        call(
            "ResizeBuffers",
            // SAFETY: live swap chain; flags match creation (DXGI requires it).
            unsafe {
                self.swapchain.ResizeBuffers(
                    SWAPCHAIN_BUFFER_COUNT,
                    width,
                    height,
                    self.format,
                    self.flags,
                )
            },
        )?;
        call(
            "SetMaximumFrameLatency(resize)",
            // SAFETY: waitable flag preserved above.
            unsafe { self.swapchain.SetMaximumFrameLatency(SWAPCHAIN_MAX_FRAME_LATENCY) },
        )?;
        self.width = width;
        self.height = height;
        self._last_stats.set(None);
        Ok(())
    }
}

/// Attach the swap chain to the visual and commit (setup validation step).
pub(super) fn attach_to_visual(
    visual: &IDCompositionVisual,
    presenter: &SwapChainPresenter,
) -> Result<(), CompositionError> {
    call(
        "SetContent(swapchain)",
        // SAFETY: both are live DComp/DXGI objects on the render thread.
        unsafe { visual.SetContent(presenter.swapchain()) },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::player::phase4::FeatureDecision;

    #[test]
    fn dxgi_frame_statistics_disjoint_code_is_tolerated() {
        assert!(is_disjoint_stats_hr(HRESULT(
            DXGI_ERROR_FRAME_STATISTICS_DISJOINT_CODE as i32
        )));
        assert!(!is_disjoint_stats_hr(HRESULT(0x887A0005_u32 as i32)));
        assert!(!is_disjoint_stats_hr(HRESULT(0)));
    }

    #[test]
    fn default_plans_match_the_legacy_swapchain_constants() {
        let hdr = HdrSwapchainPlan::default();
        assert_eq!(
            plan_format(&hdr),
            (SWAPCHAIN_FORMAT, SWAPCHAIN_FORMAT_LABEL)
        );
        assert_eq!(SWAPCHAIN_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM);
        assert_eq!(plan_color_space(&hdr), None);

        let vrr = VrrPresentPlan::default();
        assert_eq!(vrr.sync_interval, PRESENT_SYNC_INTERVAL);
        assert_eq!(vrr.sync_interval, 1);
        assert_eq!(swapchain_flags_for(&vrr), SWAPCHAIN_FLAGS);
        assert_eq!(swapchain_flags_for(&vrr), DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT);
        assert_eq!(present_flags_for(&vrr), PRESENT_FLAGS);
        assert_eq!(present_flags_for(&vrr), DXGI_PRESENT(0));
    }

    #[test]
    fn prepared_plans_select_hdr10_and_allow_tearing() {
        let hdr = HdrSwapchainPlan::for_decision(&FeatureDecision::Prepared);
        assert_eq!(
            plan_format(&hdr),
            (DXGI_FORMAT_R10G10B10A2_UNORM, "R10G10B10A2_UNORM")
        );
        assert_eq!(
            plan_color_space(&hdr),
            Some(DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020)
        );

        let vrr = VrrPresentPlan::for_decision(&FeatureDecision::Prepared);
        assert_eq!(vrr.sync_interval, 0);
        assert_eq!(
            swapchain_flags_for(&vrr),
            DXGI_SWAP_CHAIN_FLAG(
                DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT.0
                    | DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING.0
            )
        );
        assert_eq!(present_flags_for(&vrr), DXGI_PRESENT_ALLOW_TEARING);

        // Auto-skipped/disabled always keep the legacy constants.
        let skipped = VrrPresentPlan::for_decision(&FeatureDecision::AutoSkipped("test"));
        assert_eq!(swapchain_flags_for(&skipped), SWAPCHAIN_FLAGS);
        assert_eq!(present_flags_for(&skipped), PRESENT_FLAGS);
    }
}
