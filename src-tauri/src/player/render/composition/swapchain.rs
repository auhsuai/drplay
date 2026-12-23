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

use windows::core::{HRESULT, Interface, IUnknown};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::Graphics::DirectComposition::IDCompositionVisual;
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_IGNORE, DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIAdapter, IDXGIDevice, IDXGIFactory2, IDXGIOutput, IDXGISwapChain1, IDXGISwapChain2,
    DXGI_FRAME_STATISTICS, DXGI_PRESENT, DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1,
    DXGI_SWAP_CHAIN_FLAG, DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT,
    DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT,
};
use windows_sys::Win32::Foundation::{
    GetLastError, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::Threading::WaitForSingleObject;

use super::draw::{call, CompositionError};

/// Two buffers (flip-sequential double buffering) as verified by the spike.
const SWAPCHAIN_BUFFER_COUNT: u32 = 2;
/// Composition content format matching the D3D11 render backend's BGRA path.
pub(super) const SWAPCHAIN_FORMAT: DXGI_FORMAT = DXGI_FORMAT_B8G8R8A8_UNORM;
const SWAPCHAIN_FORMAT_LABEL: &str = "B8G8R8A8_UNORM";
const SWAPCHAIN_FLAGS: DXGI_SWAP_CHAIN_FLAG = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
const SWAPCHAIN_MAX_FRAME_LATENCY: u32 = 1;
const PRESENT_SYNC_INTERVAL: u32 = 1;
const PRESENT_FLAGS: DXGI_PRESENT = DXGI_PRESENT(0);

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
            Format: SWAPCHAIN_FORMAT,
            Stereo: Default::default(),
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
            BufferCount: SWAPCHAIN_BUFFER_COUNT,
            Scaling: DXGI_SCALING_STRETCH,
            SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
            AlphaMode: DXGI_ALPHA_MODE_IGNORE,
            Flags: SWAPCHAIN_FLAGS.0 as u32,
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
            format: SWAPCHAIN_FORMAT,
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

    /// Acquire the current backbuffer texture for one rendered frame. The
    /// caller drops it before Present/ResizeBuffers.
    pub(super) fn acquire_backbuffer(&self) -> Result<ID3D11Texture2D, CompositionError> {
        call(
            "IDXGISwapChain::GetBuffer(0)",
            // SAFETY: buffer index 0 is valid for a live swap chain.
            unsafe { self.swapchain.GetBuffer::<ID3D11Texture2D>(0) },
        )
    }

    /// `Present(1, 0)` (vsync-locked). No wait/stats here.
    pub(super) fn present(&self) -> Result<(), CompositionError> {
        // SAFETY: live swap chain on the render thread.
        let hr = unsafe { self.swapchain.Present(PRESENT_SYNC_INTERVAL, PRESENT_FLAGS) };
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
                        self.width, self.height, SWAPCHAIN_FORMAT_LABEL, hr.0 as u32
                    ))
                }
            }
        }
    }

    /// `ResizeBuffers` with the same buffer count/format/waitable flag, then
    /// restore latency 1. No persistent backbuffer/RTV refs exist to release.
    pub(super) fn resize(&mut self, width: u32, height: u32) -> Result<(), CompositionError> {
        let width = width.max(1);
        let height = height.max(1);
        call(
            "ResizeBuffers",
            // SAFETY: live swap chain; flag matches creation (DXGI requires it).
            unsafe {
                self.swapchain.ResizeBuffers(
                    SWAPCHAIN_BUFFER_COUNT,
                    width,
                    height,
                    self.format,
                    SWAPCHAIN_FLAGS,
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

    #[test]
    fn dxgi_frame_statistics_disjoint_code_is_tolerated() {
        assert!(is_disjoint_stats_hr(HRESULT(
            DXGI_ERROR_FRAME_STATISTICS_DISJOINT_CODE as i32
        )));
        assert!(!is_disjoint_stats_hr(HRESULT(0x887A0005_u32 as i32)));
        assert!(!is_disjoint_stats_hr(HRESULT(0)));
    }
}
