use std::ffi::{c_int, c_void};
use std::path::Path;
use std::ptr;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use windows::core::Interface;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_RENDER_TARGET, D3D11_CPU_ACCESS_READ, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};

use super::super::super::surface::RetargetOutcome;
use super::super::api::{
    d3d11_render_supported, error_message, MpvD3d11Fbo, MpvD3d11InitParams, MpvOpenglFbo,
    MpvOpenglInitParams, MpvRenderContext, MpvRenderParam, RenderApi,
    MPV_RENDER_API_TYPE_D3D11_C, MPV_RENDER_PARAM_ADVANCED_CONTROL, MPV_RENDER_PARAM_API_TYPE,
    MPV_RENDER_PARAM_D3D11_FBO,
    MPV_RENDER_PARAM_D3D11_INIT_PARAMS, MPV_RENDER_PARAM_FLIP_Y, MPV_RENDER_PARAM_OPENGL_FBO,
    MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, MPV_RENDER_PARAM_SKIP_RENDERING,
    MPV_RENDER_UPDATE_FRAME,
};
use super::super::composition::{FrameStatsOutcome, NativeDevice};
use super::super::gl;
use super::super::gl::GlContext;
use super::super::pipeline::{PresentPipeline, PumpOutcome};
use super::requests;
use super::super::shared::{PixelSample, RenderHost, SharedState};

/// Bound for holding the first frame of a load while the surface cannot
/// present it (see `pump_frames`): a surface that never becomes presentable
/// (the Now Playing overlay is never opened) must degrade to the old
/// skip-render behavior instead of holding the frame — and the video timing
/// — forever. 2s is far above the mount-then-loadfile window of a normal
/// audio -> video switch (the surface mounts before the loadfile even
/// starts) and far below any user-visible stall.
const FIRST_FRAME_HOLD_TIMEOUT: Duration = Duration::from_secs(2);

/// Emit one sync/present cost aggregate every N frames (300 ≈ 5s at 60fps,
/// 12.5s at 24fps): enough to judge the glFinish/present cost on the target
/// GPU without per-frame info log spam.
const COST_LOG_INTERVAL_FRAMES: u32 = 300;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CostSummary {
    frames: u32,
    present_frames: u32,
    render_avg: Duration,
    render_max: Duration,
    sync_avg: Duration,
    sync_max: Duration,
    present_avg: Duration,
    present_max: Duration,
    wait_avg: Duration,
    wait_max: Duration,
    stats_avg: Duration,
    stats_max: Duration,
}

/// One frame's measured stages. Legacy path records `sync` (glFinish); native
/// D3D11 path records `render` (mpv into backbuffer), `present`, `wait` and
/// `stats`; `present`/`wait`/`stats` are `None` when that stage was not run.
#[derive(Debug, Clone, Copy)]
struct CostSample {
    render: Duration,
    sync: Duration,
    present: Option<Duration>,
    wait: Option<Duration>,
    stats: Option<Duration>,
}

/// Rolling window over render/sync/present/wait/stats cost. Pure and GPU-free
/// so its averaging/reset behavior is unit-tested.
struct CostWindow {
    interval_frames: u32,
    frames: u32,
    present_frames: u32,
    wait_frames: u32,
    stats_frames: u32,
    render_total: Duration,
    render_max: Duration,
    sync_total: Duration,
    sync_max: Duration,
    present_total: Duration,
    present_max: Duration,
    wait_total: Duration,
    wait_max: Duration,
    stats_total: Duration,
    stats_max: Duration,
}

impl CostWindow {
    fn new(interval_frames: u32) -> Self {
        Self {
            interval_frames,
            frames: 0,
            present_frames: 0,
            wait_frames: 0,
            stats_frames: 0,
            render_total: Duration::ZERO,
            render_max: Duration::ZERO,
            sync_total: Duration::ZERO,
            sync_max: Duration::ZERO,
            present_total: Duration::ZERO,
            present_max: Duration::ZERO,
            wait_total: Duration::ZERO,
            wait_max: Duration::ZERO,
            stats_total: Duration::ZERO,
            stats_max: Duration::ZERO,
        }
    }

    #[cfg(test)]
    fn record(&mut self, sync: Duration, present: Option<Duration>) -> Option<CostSummary> {
        self.record_sample(CostSample {
            render: Duration::ZERO,
            sync,
            present,
            wait: None,
            stats: None,
        })
    }

    fn record_sample(&mut self, sample: CostSample) -> Option<CostSummary> {
        self.frames += 1;
        self.render_total += sample.render;
        if sample.render > self.render_max {
            self.render_max = sample.render;
        }
        self.sync_total += sample.sync;
        if sample.sync > self.sync_max {
            self.sync_max = sample.sync;
        }
        if let Some(present) = sample.present {
            self.present_frames += 1;
            self.present_total += present;
            if present > self.present_max {
                self.present_max = present;
            }
        }
        if let Some(wait) = sample.wait {
            self.wait_frames += 1;
            self.wait_total += wait;
            if wait > self.wait_max {
                self.wait_max = wait;
            }
        }
        if let Some(stats) = sample.stats {
            self.stats_frames += 1;
            self.stats_total += stats;
            if stats > self.stats_max {
                self.stats_max = stats;
            }
        }
        if self.frames < self.interval_frames.max(1) {
            return None;
        }
        let present_avg = if self.present_frames == 0 {
            Duration::ZERO
        } else {
            self.present_total / self.present_frames
        };
        let wait_avg = if self.wait_frames == 0 {
            Duration::ZERO
        } else {
            self.wait_total / self.wait_frames
        };
        let stats_avg = if self.stats_frames == 0 {
            Duration::ZERO
        } else {
            self.stats_total / self.stats_frames
        };
        let summary = CostSummary {
            frames: self.frames,
            present_frames: self.present_frames,
            render_avg: self.render_total / self.frames,
            render_max: self.render_max,
            sync_avg: self.sync_total / self.frames,
            sync_max: self.sync_max,
            present_avg,
            present_max: self.present_max,
            wait_avg,
            wait_max: self.wait_max,
            stats_avg,
            stats_max: self.stats_max,
        };
        *self = Self::new(self.interval_frames);
        Some(summary)
    }
}

/// The render thread's state: everything GL and every mpv render API call
/// lives here, and is only ever touched on the render thread.
///
/// Field order is load-bearing: `present` drops BEFORE `gl_context` so the
/// interop unregister and the DComp/D3D release happen while the GL context
/// is still current (spec §18 teardown order).
pub(super) struct RenderThreadState {
    pub(super) api: RenderApi,
    pub(super) present: Option<PresentPipeline>,
    pub(super) gl_context: GlContext,
    /// Persistent D3D11 device when the engine uses the native swap-chain
    /// path; lives across retargets so the mpv D3D11 render context (bound to
    /// this device at creation) stays valid while pipelines are rebuilt.
    native_device: Option<NativeDevice>,
    pub(super) render_ctx: *mut MpvRenderContext,
    /// Set by `apply_set_rect` after a size-driven rebuild left the GL FBO and
    /// the DComp surface with no content. The next pump must run one
    /// render+present even without an `MPV_RENDER_UPDATE_FRAME` flag — that is
    /// the whole point (render.h: "The renderer will reconfigure itself every
    /// time the target surface configuration (such as size) is changed", and
    /// "If no new frame is available, the previous frame is redrawn"). Without
    /// it a resize while paused/buffering never repaints and the video area
    /// stays black until the next frame arrives.
    needs_repaint: bool,
    /// Since when the first frame of the current load has been held instead
    /// of skip-rendered (see `pump_frames`). `None` = not holding. The hold
    /// is bounded by `FIRST_FRAME_HOLD_TIMEOUT`; it is cleared as soon as a
    /// frame is presented.
    first_frame_hold_since: Option<Instant>,
    /// Periodic render/sync/present/wait/stats cost aggregate (info level,
    /// every `COST_LOG_INTERVAL_FRAMES` frames).
    cost_window: CostWindow,
    wait_failure_log: FailureLogThrottle,
    stats_failure_log: FailureLogThrottle,
}

impl RenderThreadState {
    pub(super) fn init(
        host: RenderHost,
        dll_path: &Path,
        width: u32,
        height: u32,
        hwnd: Option<usize>,
    ) -> Result<Self, String> {
        let api = RenderApi::load(dll_path).map_err(|load_error| load_error.to_string())?;
        // The GL context is still created on every path: it owns the anchor
        // window/mp_context and services the legacy interop fallback, headless
        // renders and diagnostics readback.
        let gl_context = GlContext::create(width, height)?;
        let mut native_device = None;
        let mut present = None;
        let render_ctx;

        match hwnd {
            None => {
                // Headless engine (S2 tests): GL FBO only.
                render_ctx = create_opengl_render_context(&api, host, &gl_context)?;
            }
            Some(raw_hwnd) => {
                if d3d11_render_supported(api.client_api_version) {
                    // Preferred native path: D3D11 device + composition
                    // swapchain + mpv D3D11 render context. Any failure before
                    // the render context is established tears down the partial
                    // new resources (dropped on this Err path) and falls back
                    // once to the legacy OpenGL interop pipeline, logged once.
                    match init_native_presentation(&api, host, raw_hwnd, width, height) {
                        Ok((device, pipeline, context)) => {
                            native_device = Some(device);
                            present = Some(pipeline);
                            render_ctx = context;
                            log::info!(
                                "[player] native D3D11 render context created (client API 0x{:X}, device D3D11_BGRA hardware)",
                                api.client_api_version
                            );
                        }
                        Err(reason) => {
                            log::warn!(
                                "[player][present] module=player::render/present D3D11 native setup failed (client API 0x{:X}): {reason}; falling back ONCE to the OpenGL WGL_NV_DX_interop path",
                                api.client_api_version
                            );
                            let pipeline =
                                PresentPipeline::new(raw_hwnd, &gl_context, width, height)?;
                            present = Some(pipeline);
                            render_ctx = create_opengl_render_context(&api, host, &gl_context)?;
                        }
                    }
                } else {
                    log::warn!(
                        "[player][present] module=player::render/present libmpv client API 0x{:X} < 2.6 has no D3D11 render backend; using the OpenGL WGL_NV_DX_interop fallback (logged once per engine creation)",
                        api.client_api_version
                    );
                    let pipeline = PresentPipeline::new(raw_hwnd, &gl_context, width, height)?;
                    present = Some(pipeline);
                    render_ctx = create_opengl_render_context(&api, host, &gl_context)?;
                }
            }
        }

        Ok(RenderThreadState {
            api,
            present,
            gl_context,
            native_device,
            render_ctx,
            needs_repaint: false,
            first_frame_hold_since: None,
            cost_window: CostWindow::new(COST_LOG_INTERVAL_FRAMES),
            wait_failure_log: FailureLogThrottle::new(COST_LOG_INTERVAL_FRAMES),
            stats_failure_log: FailureLogThrottle::new(COST_LOG_INTERVAL_FRAMES),
        })
    }

    /// Diagnostic/test readback for the native D3D11 path (the GL FBO holds no
    /// frame there). Renders the current frame into a private render-target
    /// texture, copies it to a staging texture and returns RGBA8 rows. Only
    /// called from `Request::Sample` (tests/diagnostics), never per frame.
    pub(super) fn sample_pixels_native(&mut self) -> Result<PixelSample, String> {
        let width = self.gl_context.width();
        let height = self.gl_context.height();
        let Some(present) = self.present.as_ref() else {
            return Err("native readback requested without a present pipeline".to_string());
        };
        if !present.is_native() {
            return Err("native readback requested on the legacy interop path".to_string());
        }
        // UNVERIFIED ON HARDWARE: diagnostic readback is BGRA8-only. Refuse
        // the HDR10 R10G10B10A2 swapchain explicitly rather than returning
        // silently wrong RGBA8 colors (HDR readback is not implemented).
        if present.composition.is_hdr_swapchain() {
            return Err(
                "native readback is not implemented for the HDR10 R10G10B10A2 swapchain (BGRA8 only)"
                    .to_string(),
            );
        }
        let device = present.composition.device();
        let context = present.composition.context();
        // UNVERIFIED ON HARDWARE: the BGRA8 -> RGBA8 swizzle below assumes the
        // legacy SDR format; the guard above rejects the HDR10 swapchain.
        let render_target_desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let staging_desc = D3D11_TEXTURE2D_DESC {
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            ..render_target_desc
        };
        let mut render_target = None;
        // SAFETY: descriptor is a live local; out-parameter owned here.
        unsafe { device.CreateTexture2D(&render_target_desc, None, Some(&mut render_target)) }
            .map_err(|error| {
                format!(
                    "native readback CreateTexture2D(render target) failed HRESULT 0x{:08X} ({error})",
                    error.code().0 as u32
                )
            })?;
        let render_target = render_target.ok_or_else(|| {
            "native readback CreateTexture2D returned no render target".to_string()
        })?;
        let mut staging = None;
        // SAFETY: descriptor is a live local; out-parameter owned here.
        unsafe { device.CreateTexture2D(&staging_desc, None, Some(&mut staging)) }.map_err(
            |error| {
                format!(
                    "native readback CreateTexture2D(staging) failed HRESULT 0x{:08X} ({error})",
                    error.code().0 as u32
                )
            },
        )?;
        let staging = staging.ok_or_else(|| {
            "native readback CreateTexture2D returned no staging texture".to_string()
        })?;
        // Redraw the current/previous frame into the private target. This is a
        // render call, so report_swap once afterwards (render.h rule), even
        // though the frame is diagnostic only and never presented.
        let render_result =
            render_frame_d3d11(&self.api, self.render_ctx, Some(render_target.as_raw()), false);
        if render_result.is_ok() {
            // SAFETY: render context valid; one report per render call.
            unsafe { (self.api.report_swap)(self.render_ctx) };
        }
        render_result?;
        // SAFETY: both textures live on the same device with identical desc;
        // immediate context on this thread.
        unsafe { context.CopyResource(&staging, &render_target) };
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: staging texture is CPU-readable; mapped is a live local.
        unsafe { context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)) }.map_err(
            |error| {
                format!(
                    "native readback Map(staging) failed HRESULT 0x{:08X} ({error})",
                    error.code().0 as u32
                )
            },
        )?;
        if mapped.pData.is_null() {
            // SAFETY: paired with the successful Map above.
            unsafe { context.Unmap(&staging, 0) };
            return Err("native readback Map returned a null pointer".to_string());
        }
        let row_bytes = width as usize * 4;
        let mut pixels = vec![0u8; row_bytes * height as usize];
        let pitch = mapped.RowPitch as usize;
        // SAFETY: Map guarantees at least height rows of RowPitch bytes; each
        // row read stays within width*4 bytes of its row; BGRA -> RGBA swap
        // matches PixelSample's documented RGBA8 layout.
        unsafe {
            let source = mapped.pData as *const u8;
            for row in 0..height as usize {
                let source_row = source.add(row * pitch);
                let destination = &mut pixels[row * row_bytes..(row + 1) * row_bytes];
                for x in 0..width as usize {
                    let pixel = source_row.add(x * 4);
                    destination[x * 4] = *pixel.add(2);
                    destination[x * 4 + 1] = *pixel.add(1);
                    destination[x * 4 + 2] = *pixel;
                    destination[x * 4 + 3] = *pixel.add(3);
                }
            }
            context.Unmap(&staging, 0);
        }
        Ok(PixelSample { width, height, pixels })
    }

    /// Presentation order mirrors the NV_DX_interop spec's own sample loop:
    /// `lock -> GL renders -> glFinish -> unlock -> D3D copies` (GL may only
    /// touch the registered texture while locked, and the queued GL writes
    /// must COMPLETE before the hand-off — `glFinish`, not a mere flush, so
    /// the D3D copy can never race unfinished GL rendering).
    /// `mpv_render_context_report_swap` is called exactly once AFTER the
    /// present attempt (or after a skip/headless render), never before sync,
    /// unlock or present: DirectComposition's `Commit` is async and DWM
    /// composes at vblank, so reporting the flip after the successful Commit
    /// is the actual present point libmpv's timing model expects.
    /// Hidden/collapsed frames render with
    /// MPV_RENDER_PARAM_SKIP_RENDERING so playback timing keeps running
    /// without touching the texture — EXCEPT the first frame of a load, which
    /// is HELD instead (see below): a skipped frame counts as rendered
    /// (render.h), so skip-rendering the first frame would lose the video's
    /// first picture before the surface ever shows it. A headless engine (no
    /// composition pipeline, S2 tests) always renders normally — skipping
    /// there would leave the FBO black.
    ///
    /// `first_frame_presented` is whether a frame has already been presented
    /// for the current media load (the render loop passes the shared
    /// one-shot first-frame signal, re-armed on every `loadfile`): it is
    /// what separates "the first frame is still owed" from the steady state
    /// where skip-rendering while hidden is the correct behavior (S3-04).
    ///
    /// A pending `needs_repaint` also drives the pump without an update flag:
    /// render.h documents that a render call after a target-surface change
    /// reconfigures the renderer and redraws the previous frame even when no
    /// new frame is available, which is exactly what repaints a paused frame
    /// after a resize rebuilt the FBO and the DComp surface.
    pub(super) fn pump_frames(&mut self, first_frame_presented: bool) -> PumpOutcome {
        // SAFETY: render context is valid; called on the owning thread with
        // the GL context current.
        let flags = unsafe { (self.api.update)(self.render_ctx) };
        let has_frame = flags & MPV_RENDER_UPDATE_FRAME != 0;
        if !has_frame && !self.needs_repaint {
            return PumpOutcome::default();
        }
        let skip_for_hidden = match self.present.as_ref() {
            None => false, // headless: keep rendering into the FBO (S2 behavior)
            Some(present) => !present.can_present(),
        };
        if skip_for_hidden && !first_frame_presented {
            // Audio -> video, first frame of the load: the surface cannot
            // present yet (hidden, or no rect), and a skip-render here would
            // CONSUME this frame — render.h: "the render API will consider
            // this frame as having been rendered" — so the video's first
            // picture is gone before the surface ever shows it. Hold it
            // instead: return without rendering and keep `needs_repaint`
            // armed, so the next pump renders it once the surface is
            // presentable. `update()` above still runs on every pump and the
            // 250ms safety-net loop keeps calling this, so the loop cannot
            // stall — and the hold is bounded by FIRST_FRAME_HOLD_TIMEOUT,
            // after which the old skip behavior resumes so playback timing
            // keeps running even if the surface never becomes presentable.
            // (Whether the frame truly stays queued while never rendered is
            // undocumented in render.h — the bound plus the frontend
            // video-output watchdog's reload are what make a wrong guess
            // here degrade to the old behavior instead of a wedge.)
            let hold_since = *self
                .first_frame_hold_since
                .get_or_insert_with(Instant::now);
            if hold_since.elapsed() < FIRST_FRAME_HOLD_TIMEOUT {
                self.needs_repaint = true;
                return PumpOutcome::default();
            }
            // Hold expired: fall through to the skip-render below.
            self.first_frame_hold_since = None;
        }
        let mut ops = FrameIo {
            api: &self.api,
            gl_context: &self.gl_context,
            render_ctx: self.render_ctx,
            present: self.present.as_ref(),
        };
        if skip_for_hidden {
            return match run_skip_frame(&mut ops) {
                Ok(()) => PumpOutcome { rendered: true, presented: false },
                Err(message) => {
                    log::error!("[player] {message}");
                    PumpOutcome::default()
                }
            };
        }
        if self.present.is_none() {
            // Headless engine: render into the FBO, nothing to present. The
            // render consumed a frame, so report_swap releases libmpv's flip
            // wait exactly once right after the render call.
            return match run_headless_frame(&mut ops) {
                Ok(()) => PumpOutcome { rendered: true, presented: false },
                Err(message) => {
                    log::error!("[player] {message}");
                    PumpOutcome::default()
                }
            };
        }
        let native_presentation =
            self.present.as_ref().map(PresentPipeline::is_native).unwrap_or(false);
        let attempt = if native_presentation {
            run_d3d11_presented_frame(&mut ops)
        } else {
            if let Err(lock_error) = ops.lock() {
                log::error!(
                    "[player] interop lock failed; skipping this frame instead of touching unlocked storage: {lock_error}"
                );
                // Lock failed so the FBO was never written: skip-render still
                // consumes the frame and needs report_swap once, without finish/
                // unlock/present touching the unlocked storage.
                return match run_skip_frame(&mut ops) {
                    Ok(()) => PumpOutcome { rendered: true, presented: false },
                    Err(message) => {
                        log::error!("[player] {message}");
                        PumpOutcome::default()
                    }
                };
            }
            run_presented_frame(&mut ops)
        };
        if let Some(message) = &attempt.render_error {
            log::error!("[player] {message}");
        }
        if let Some(error) = &attempt.unlock_error {
            log::error!("[player] interop unlock failed: {error}");
        }
        if !attempt.rendered_ok {
            return PumpOutcome { rendered: false, presented: false };
        }
        if let Some(error) = &attempt.wait_error {
            if self.wait_failure_log.on_failure() {
                log::error!(
                    "[player][present] module=player::render/present frame-latency wait failed (consecutive={}): {error}",
                    self.wait_failure_log.failures
                );
            }
        } else if attempt.wait_cost.is_some() {
            self.wait_failure_log.on_success();
        }
        if let Some(error) = &attempt.stats_error {
            if self.stats_failure_log.on_failure() {
                log::error!(
                    "[player][present] module=player::render/present frame statistics failed (consecutive={}): {error}",
                    self.stats_failure_log.failures
                );
            }
        } else if attempt.stats_cost.is_some() {
            self.stats_failure_log.on_success();
        }
        if attempt.stats_disjoint {
            log::debug!(
                "[player][present] module=player::render/present frame statistics reset (DXGI_ERROR_FRAME_STATISTICS_DISJOINT, non-fatal)"
            );
        }
        if let Some(summary) = self.cost_window.record_sample(CostSample {
            render: attempt.render_cost,
            sync: attempt.sync_cost,
            present: attempt.present_cost,
            wait: attempt.wait_cost,
            stats: attempt.stats_cost,
        }) {
            log::info!(
                "[player][present] module=player::render/present path={} render avg_us={} max_us={} sync avg_us={} max_us={} present avg_us={} max_us={} wait avg_us={} max_us={} stats avg_us={} max_us={} frames={} present_frames={}",
                if native_presentation { "native-d3d11" } else { "interop" },
                summary.render_avg.as_micros(),
                summary.render_max.as_micros(),
                summary.sync_avg.as_micros(),
                summary.sync_max.as_micros(),
                summary.present_avg.as_micros(),
                summary.present_max.as_micros(),
                summary.wait_avg.as_micros(),
                summary.wait_max.as_micros(),
                summary.stats_avg.as_micros(),
                summary.stats_max.as_micros(),
                summary.frames,
                summary.present_frames,
            );
        }
        if attempt.presented_ok {
            self.needs_repaint = false;
            self.first_frame_hold_since = None;
            PumpOutcome { rendered: true, presented: true }
        } else {
            // The repaint attempt reached the present stage. Clear the
            // flag ONLY once a frame was actually presented: a failed
            // present must not consume the repaint, or the first frame
            // lost to a transient present failure never gets a second
            // chance. The one exception is the steady state (a frame was
            // already presented for this load): there the old rule holds
            // and the flag is cleared even on a present error, so a
            // persistent failure cannot turn into a per-tick error log —
            // the next rebuild/frame re-arms it.
            if attempt.present_attempted {
                if let Some(present_error) = &attempt.present_error {
                    if first_frame_presented {
                        self.needs_repaint = false;
                    }
                    log::error!(
                        "[player][present] module=player::render/present present failed: {present_error}"
                    );
                }
            }
            PumpOutcome { rendered: true, presented: false }
        }
    }
}

/// Create the mpv render context on the D3D11 backend with the shared device.
/// Called only when the DLL reports client API >= 2.6.
fn create_d3d11_render_context(
    api: &RenderApi,
    host: RenderHost,
    device_raw: *mut c_void,
) -> Result<*mut MpvRenderContext, String> {
    let mut init_params = MpvD3d11InitParams { device: device_raw };
    let advanced: c_int = 1;
    let mut params = [
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_API_TYPE,
            data: MPV_RENDER_API_TYPE_D3D11_C.as_ptr() as *mut c_void,
        },
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_D3D11_INIT_PARAMS,
            data: (&mut init_params as *mut MpvD3d11InitParams).cast(),
        },
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_ADVANCED_CONTROL,
            data: (&advanced as *const c_int).cast_mut().cast(),
        },
        MpvRenderParam { param_type: 0, data: ptr::null_mut() },
    ];
    let mut render_ctx: *mut MpvRenderContext = ptr::null_mut();
    // SAFETY: mpv handle live; params zero-terminated; device_raw is the live
    // ID3D11Device owned by NativeDevice/pipeline; mpv AddRefs it.
    let code = unsafe { (api.create)(&mut render_ctx, host.0, params.as_mut_ptr()) };
    if code < 0 {
        return Err(format!(
            "mpv_render_context_create(d3d11) failed ({}, code {code})",
            error_message(api, code)
        ));
    }
    if render_ctx.is_null() {
        return Err(
            "mpv_render_context_create(d3d11) returned success but no context".to_string(),
        );
    }
    Ok(render_ctx)
}

/// Create the mpv render context on the OpenGL backend with the GL context
/// current (legacy fallback + headless paths).
fn create_opengl_render_context(
    api: &RenderApi,
    host: RenderHost,
    gl_context: &GlContext,
) -> Result<*mut MpvRenderContext, String> {
    let mut init_params = MpvOpenglInitParams {
        get_proc_address: gl::gl_get_proc_address,
        get_proc_address_ctx: gl_context.proc_address_ctx(),
    };
    let advanced: c_int = 1;
    let mut params = [
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_API_TYPE,
            data: c"opengl".as_ptr() as *mut c_void,
        },
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
            data: (&mut init_params as *mut MpvOpenglInitParams).cast(),
        },
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_ADVANCED_CONTROL,
            data: (&advanced as *const c_int).cast_mut().cast(),
        },
        MpvRenderParam { param_type: 0, data: ptr::null_mut() },
    ];
    let mut render_ctx: *mut MpvRenderContext = ptr::null_mut();
    // SAFETY: mpv handle live; params zero-terminated; GL context current on
    // this thread as the OpenGL backend requires.
    let code = unsafe { (api.create)(&mut render_ctx, host.0, params.as_mut_ptr()) };
    if code < 0 {
        return Err(format!(
            "mpv_render_context_create failed ({}, code {code})",
            error_message(api, code)
        ));
    }
    if render_ctx.is_null() {
        return Err("mpv_render_context_create returned success but no context".to_string());
    }
    Ok(render_ctx)
}

/// Build the native pipeline + D3D11 render context for `raw_hwnd`. On any
/// failure the local `NativeDevice` and `PresentPipeline` drop here (partial
/// resources torn down) before the caller falls back to legacy.
fn init_native_presentation(
    api: &RenderApi,
    host: RenderHost,
    raw_hwnd: usize,
    width: u32,
    height: u32,
) -> Result<(NativeDevice, PresentPipeline, *mut MpvRenderContext), String> {
    let device = NativeDevice::create().map_err(|error| error.to_string())?;
    let pipeline = PresentPipeline::new_native(raw_hwnd, &device, width, height)?;
    let render_ctx = create_d3d11_render_context(api, host, device.device_raw())?;
    Ok((device, pipeline, render_ctx))
}

/// One `mpv_render_context_render` call. `skip` = MPV_RENDER_PARAM_SKIP_RENDERING
/// (the FBO target is ignored; render.h: the frame still counts as rendered and
/// the normal report_swap rule applies). FLIP_Y stays 0: no flip is needed
/// anywhere — mpv already writes the frame top-down into the FBO memory, the
/// same row order D3D11/DirectComposition display (gl.rs # Orientation has the
/// full chain).
///
/// Deliberately does NOT call `mpv_render_context_report_swap`: a frame is
/// only flipped after it has been synced, unlocked and presented (see
/// `run_presented_frame` / `run_skip_frame` / `run_headless_frame`).
fn render_frame(
    api: &RenderApi,
    gl_context: &GlContext,
    render_ctx: *mut MpvRenderContext,
    skip: bool,
) -> Result<(), String> {
    let fbo = MpvOpenglFbo {
        fbo: gl_context.framebuffer(),
        w: gl_context.width() as c_int,
        h: gl_context.height() as c_int,
        internal_format: gl::GL_RGBA8 as c_int,
    };
    let flip_y: c_int = 0;
    let skip_flag: c_int = if skip { 1 } else { 0 };
    let mut params = [
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_OPENGL_FBO,
            data: (&fbo as *const MpvOpenglFbo).cast_mut().cast(),
        },
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_FLIP_Y,
            data: (&flip_y as *const c_int).cast_mut().cast(),
        },
        MpvRenderParam {
            param_type: MPV_RENDER_PARAM_SKIP_RENDERING,
            data: (&skip_flag as *const c_int).cast_mut().cast(),
        },
        MpvRenderParam { param_type: 0, data: ptr::null_mut() },
    ];
    // SAFETY: render context valid; params outlive the call; GL current.
    // This call may block up to `video-timing-offset` (default 50ms) to
    // pace frames to the display clock — no lock is held here.
    let code = unsafe { (api.render)(render_ctx, params.as_mut_ptr()) };
    if code < 0 {
        return Err(format!(
            "mpv_render_context_render failed ({}, code {code})",
            error_message(api, code)
        ));
    }
    Ok(())
}

/// One D3D11-backend `mpv_render_context_render` call. `backbuffer_tex` is the
/// swap chain backbuffer `ID3D11Texture2D*` for a real frame; `None` is used
/// only for SKIP_RENDERING (mpv ignores the target then, render.h). FLIP_Y stays
/// 0: mpv writes top-down, same row order D3D11/DirectComposition display.
fn render_frame_d3d11(
    api: &RenderApi,
    render_ctx: *mut MpvRenderContext,
    backbuffer_tex: Option<*mut c_void>,
    skip: bool,
) -> Result<(), String> {
    let mut fbo = MpvD3d11Fbo {
        tex: backbuffer_tex.unwrap_or(ptr::null_mut()),
    };
    let flip_y: c_int = 0;
    let skip_flag: c_int = if skip { 1 } else { 0 };
    let mut params = [
        MpvRenderParam { param_type: 0, data: ptr::null_mut() },
        MpvRenderParam { param_type: 0, data: ptr::null_mut() },
        MpvRenderParam { param_type: 0, data: ptr::null_mut() },
        MpvRenderParam { param_type: 0, data: ptr::null_mut() },
    ];
    let mut count = 0;
    params[count] = MpvRenderParam {
        param_type: MPV_RENDER_PARAM_FLIP_Y,
        data: (&flip_y as *const c_int).cast_mut().cast(),
    };
    count += 1;
    params[count] = MpvRenderParam {
        param_type: MPV_RENDER_PARAM_SKIP_RENDERING,
        data: (&skip_flag as *const c_int).cast_mut().cast(),
    };
    count += 1;
    if backbuffer_tex.is_some() {
        params[count] = MpvRenderParam {
            param_type: MPV_RENDER_PARAM_D3D11_FBO,
            data: (&mut fbo as *mut MpvD3d11Fbo).cast(),
        };
        count += 1;
    }
    params[count] = MpvRenderParam { param_type: 0, data: ptr::null_mut() };
    // SAFETY: render context valid; params array zero-terminated; fbo/tex
    // outlive the call; the texture belongs to the init device (same device).
    let code = unsafe { (api.render)(render_ctx, params.as_mut_ptr()) };
    if code < 0 {
        return Err(format!(
            "mpv_render_context_render(d3d11) failed ({}, code {code})",
            error_message(api, code)
        ));
    }
    Ok(())
}

/// One frame's external GPU/GL/present operations. The ordering logic below is
/// generic over this trait so unit tests can drive it with a recorder and
/// assert the exact sequence (and report_swap count) without a GPU.
trait FrameOps {
    fn lock(&mut self) -> Result<(), String>;
    fn render(&mut self, skip: bool) -> Result<(), String>;
    /// Complete the GL writes and return how long the completion sync took.
    fn finish(&mut self) -> Duration;
    fn unlock(&mut self) -> Result<(), String>;
    fn present(&mut self) -> Result<(), String>;
    fn report_swap(&mut self);
}

/// Real GPU implementation of `FrameOps` bound to the render thread's state.
struct FrameIo<'a> {
    api: &'a RenderApi,
    gl_context: &'a GlContext,
    render_ctx: *mut MpvRenderContext,
    present: Option<&'a PresentPipeline>,
}

impl FrameOps for FrameIo<'_> {
    fn lock(&mut self) -> Result<(), String> {
        match self.present {
            Some(present) => present.lock(),
            None => Err("presentation pipeline unavailable".to_string()),
        }
    }

    fn render(&mut self, skip: bool) -> Result<(), String> {
        if let Some(present) = self.present {
            if present.is_native() {
                if !skip {
                    return Err(
                        "native D3D11 frame requires the swapchain backbuffer path".to_string()
                    );
                }
                return render_frame_d3d11(self.api, self.render_ctx, None, true);
            }
        }
        render_frame(self.api, self.gl_context, self.render_ctx, skip)
    }

    fn finish(&mut self) -> Duration {
        let started = Instant::now();
        self.gl_context.finish();
        started.elapsed()
    }

    fn unlock(&mut self) -> Result<(), String> {
        match self.present {
            Some(present) => present.unlock(),
            None => Err("presentation pipeline unavailable".to_string()),
        }
    }

    fn present(&mut self) -> Result<(), String> {
        match self.present {
            Some(present) => present.present(),
            None => Err("presentation pipeline unavailable".to_string()),
        }
    }

    fn report_swap(&mut self) {
        // SAFETY: render context valid; called on the owning render thread
        // with the GL context current, exactly once per consumed frame.
        unsafe { (self.api.report_swap)(self.render_ctx) };
    }
}

impl NativeFrameOps for FrameIo<'_> {
    fn render(&mut self) -> Result<(), String> {
        let Some(present) = self.present else {
            return Err("presentation pipeline unavailable".to_string());
        };
        let backbuffer = present.acquire_backbuffer()?;
        let raw = backbuffer.as_raw();
        // SAFETY: raw is the live backbuffer texture; mpv submits all work
        // before returning and keeps no reference.
        let result = render_frame_d3d11(self.api, self.render_ctx, Some(raw), false);
        // Release the backbuffer reference BEFORE Present/ResizeBuffers
        // (requirement D: no outstanding backbuffer refs across resize).
        drop(backbuffer);
        if result.is_ok() {
            present.mark_frame_drawn();
        }
        result
    }

    fn present(&mut self) -> Result<(), String> {
        match self.present {
            Some(present) => present.present_swapchain(),
            None => Err("presentation pipeline unavailable".to_string()),
        }
    }

    fn wait_latency(&mut self) -> Result<(), String> {
        match self.present {
            Some(present) => present.wait_frame_latency(),
            None => Err("presentation pipeline unavailable".to_string()),
        }
    }

    fn frame_statistics(&mut self) -> FrameStatsOutcome {
        match self.present {
            Some(present) => present.read_frame_statistics(),
            None => FrameStatsOutcome::Failed(
                "presentation pipeline unavailable".to_string(),
            ),
        }
    }

    fn report_swap(&mut self) {
        FrameOps::report_swap(self);
    }
}

/// Outcome of one visible frame through `run_presented_frame`. `present_cost`
/// is `Some` only when a present attempt was actually made.
struct PresentedFrame {
    rendered_ok: bool,
    presented_ok: bool,
    present_attempted: bool,
    render_error: Option<String>,
    unlock_error: Option<String>,
    present_error: Option<String>,
    wait_error: Option<String>,
    stats_error: Option<String>,
    stats_disjoint: bool,
    render_cost: Duration,
    sync_cost: Duration,
    present_cost: Option<Duration>,
    wait_cost: Option<Duration>,
    stats_cost: Option<Duration>,
}

/// A rendered frame that cannot be presented (hidden/minimized, or interop
/// lock failure fallback): render with SKIP_RENDERING, then report_swap once
/// (render.h: a skipped frame still counts as rendered and still follows the
/// report_swap rule). No GL completion sync, unlock or present runs because
/// nothing was written to the shared texture.
fn run_skip_frame(ops: &mut impl FrameOps) -> Result<(), String> {
    ops.render(true)?;
    ops.report_swap();
    Ok(())
}

/// Headless render (no composition pipeline): render into the FBO, then
/// report_swap once — there is no present attempt, and libmpv's flip wait must
/// still be released exactly as before.
fn run_headless_frame(ops: &mut impl FrameOps) -> Result<(), String> {
    ops.render(false)?;
    ops.report_swap();
    Ok(())
}

/// The visible rendered frame order:
/// lock -> mpv render -> glFinish -> unlock -> DComp present -> report_swap.
///
/// `report_swap` is called exactly once whenever `mpv_render_context_render`
/// succeeded: after `present()` whether it succeeded or failed (so the failed
/// attempt still releases libmpv's flip wait instead of stalling playback),
/// or after a failed unlock when no present attempt could run. It is never
/// called before glFinish/unlock/present, and never twice. A failed render
/// produces neither present nor report_swap.
fn run_presented_frame(ops: &mut impl FrameOps) -> PresentedFrame {
    let (rendered_ok, render_error) = match ops.render(false) {
        Ok(()) => (true, None),
        Err(message) => (false, Some(message)),
    };
    // WHY GL COMPLETION BEFORE UNLOCK — do not downgrade to glFlush:
    // mpv only ENQUEUES GL commands; glFlush merely submits them and returns
    // while the GPU may still be writing the shared interop texture. Unlock
    // hands that texture to D3D, whose CopySubresourceRegion runs next: if the
    // GL writes have not completed the copy reads a torn/partial frame (or
    // black). glFinish guarantees completion before wglDXUnlockObjectsNV. The
    // sync runs after render and before unlock only; the skip/headless paths
    // never reach it.
    let sync_cost = ops.finish();
    let unlocked = ops.unlock();
    let unlock_error = unlocked.err();
    let mut presented_ok = false;
    let mut present_attempted = false;
    let mut present_error = None;
    let mut present_cost = None;
    if rendered_ok && unlock_error.is_none() {
        present_attempted = true;
        let started = Instant::now();
        match ops.present() {
            Ok(()) => presented_ok = true,
            Err(error) => present_error = Some(error),
        }
        present_cost = Some(started.elapsed());
    }
    if rendered_ok {
        ops.report_swap();
    }
    PresentedFrame {
        rendered_ok,
        presented_ok,
        present_attempted,
        render_error,
        unlock_error,
        present_error,
        wait_error: None,
        stats_error: None,
        stats_disjoint: false,
        render_cost: Duration::ZERO,
        sync_cost,
        present_cost,
        wait_cost: None,
        stats_cost: None,
    }
}

/// Per-frame operations of the native D3D11 swap-chain path, in the order the
/// render loop drives them. Generic over a trait so the exact order and the
/// report_swap-once rules are unit-tested without a GPU.
trait NativeFrameOps {
    /// GetBuffer(0) -> mpv renders into the backbuffer -> release backbuffer ref.
    fn render(&mut self) -> Result<(), String>;
    fn present(&mut self) -> Result<(), String>;
    fn wait_latency(&mut self) -> Result<(), String>;
    fn frame_statistics(&mut self) -> FrameStatsOutcome;
    fn report_swap(&mut self);
}

/// Native D3D11 presentation order (Phase 1 Step 2):
/// render into backbuffer -> Present -> bounded frame-latency wait ->
/// GetFrameStatistics -> report_swap once.
fn run_d3d11_presented_frame(ops: &mut impl NativeFrameOps) -> PresentedFrame {
    let started = Instant::now();
    let (rendered_ok, render_error) = match ops.render() {
        Ok(()) => (true, None),
        Err(message) => (false, Some(message)),
    };
    let render_cost = started.elapsed();
    let mut presented_ok = false;
    let mut present_attempted = false;
    let mut present_error = None;
    let mut present_cost = None;
    let mut wait_error = None;
    let mut wait_cost = None;
    let mut stats_error = None;
    let mut stats_disjoint = false;
    let mut stats_cost = None;
    if rendered_ok {
        present_attempted = true;
        let started = Instant::now();
        match ops.present() {
            Ok(()) => presented_ok = true,
            Err(error) => present_error = Some(error),
        }
        present_cost = Some(started.elapsed());
        // Only a successful Present is followed by the wait/stats reads; a
        // failed present attempt still reports one swap below (no wait hang).
        if presented_ok {
            let started = Instant::now();
            if let Err(error) = ops.wait_latency() {
                wait_error = Some(error);
            }
            wait_cost = Some(started.elapsed());
            let started = Instant::now();
            match ops.frame_statistics() {
                FrameStatsOutcome::Sampled { .. } => {}
                FrameStatsOutcome::Disjoint => stats_disjoint = true,
                FrameStatsOutcome::Failed(error) => stats_error = Some(error),
            }
            stats_cost = Some(started.elapsed());
        }
        // Exactly one report_swap after the present attempt (no wait/stats/
        // report before Present; failed render returns above with none).
        ops.report_swap();
    }
    PresentedFrame {
        rendered_ok,
        presented_ok,
        present_attempted,
        render_error,
        unlock_error: None,
        present_error,
        wait_error,
        stats_error,
        stats_disjoint,
        render_cost,
        sync_cost: Duration::ZERO,
        present_cost,
        wait_cost,
        stats_cost,
    }
}

/// Bounded logging for repeated per-frame failures (waitable/stats): log the
/// first failure and then every `interval` failures, reset on success.
struct FailureLogThrottle {
    interval: u32,
    failures: u32,
}

impl FailureLogThrottle {
    fn new(interval: u32) -> Self {
        Self { interval: interval.max(1), failures: 0 }
    }

    fn on_failure(&mut self) -> bool {
        self.failures = self.failures.saturating_add(1);
        self.failures == 1 || self.failures % self.interval == 0
    }

    fn on_success(&mut self) {
        self.failures = 0;
    }
}

impl Drop for RenderThreadState {
    fn drop(&mut self) {
        if !self.render_ctx.is_null() {
            // SAFETY: on the render thread with the GL context current; the
            // engine joined this thread (teardown hook) before mpv_destroy, so
            // freeing here cannot race the core's destruction.
            unsafe { (self.api.free)(self.render_ctx) };
            self.render_ctx = ptr::null_mut();
        }
        // The GlContext drop then deletes the GL objects, drops WGL/DC and
        // destroys the anchor window (spec §18 order).
    }
}

/// Apply a frontend rect request on the render thread: resize the GL FBO +
/// interop registration + DComp surface when the size changed, then the DIP
/// offsets. Mirrors the applied values into the shared state (test/diagnostic
/// readback). A failure logs and leaves the pipeline in its last good state —
/// the rect request is retried by the next frontend update.
pub(super) fn apply_set_rect(
    state: &mut RenderThreadState,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    shared: &SharedState,
) {
    let Some(present) = state.present.as_mut() else {
        log::debug!("[player] set_rect {x},{y} {w}x{h}: headless render, nothing to present");
        return;
    };
    if requests::needs_size_sync(present.composition.size(), (w, h)) {
        let from = present.composition.size();
        let native = present.is_native();
        // Why the early return: a failed resize leaves the presentation
        // backend at the OLD size (GL FBO + interop texture on the legacy
        // path, swapchain buffers on the native path). Applying the rect
        // anyway would mismatch geometry; stopping keeps the pipeline
        // internally consistent (mid-playback failure: log, keep last frame,
        // no silent recreate/fallback); the next frontend update retries.
        if let Err(message) = present.refresh_size(&mut state.gl_context, w, h) {
            log::error!(
                "[player][present] module=player::render/present resize from {from:?} to {w}x{h} failed (path={}): {message}; rect not applied, pipeline keeps its last good size/frame",
                if native { "native-d3d11" } else { "interop" }
            );
            return;
        }
        // A size-driven rebuild changed the target surface. When no new frame
        // is flowing (paused / buffering), no update flag will ever drive a
        // present, so the next pump must repaint once off the back of the
        // rebuild (render.h: a render call after a target-size change
        // reconfigures the renderer and redraws the previous frame).
        state.needs_repaint = true;
        log::info!(
            "[player][diag] rect size {from:?} -> ({w}, {h}): {} rebuilt",
            if native {
                "native D3D11 swapchain"
            } else {
                "FBO + interop + DComp surface"
            }
        );
    }
    if let Err(message) = present.set_rect(x, y, w, h) {
        log::error!("[player] composition rect {x},{y} {w}x{h} failed: {message}");
    }
    let mut inner = shared.lock();
    inner.present_scale = Some(present.composition.dpi_scale());
    inner.present_surface_size = Some(present.composition.size());
    inner.present_visual_rect_dip = Some(present.composition.visual_rect_dip());
}

/// Apply a visibility request: `SetContent(surface | null)` + commit.
pub(super) fn apply_set_visible(state: &mut RenderThreadState, visible: bool) {
    let Some(present) = state.present.as_mut() else {
        log::debug!("[player] set_visible({visible}): headless render, nothing to present");
        return;
    };
    if let Err(message) = present.set_visible(visible) {
        log::error!("[player] composition visible={visible} failed: {message}");
    }
    if visible {
        // Defensive and shared with the retarget path: `SetContent` only marks
        // the surface as presentable — it does not itself force a render when
        // playback is paused and no update flag follows. Re-arming the repaint
        // makes the next pump redraw the preserved FBO frame instead of
        // leaving the just-shown surface empty. Harmless on a normal frame
        // (the update flag already drives that pump).
        state.needs_repaint = true;
    }
}

/// What happened to the rollback attempt after a failed retarget create.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::player::render) enum RollbackResult {
    Restored,
    Failed,
}

/// Decide the typed outcome of a failed retarget from the two facts the render
/// thread actually knows. Pure and GPU-free so the table is pinned by a unit
/// test: only a rebuilt OLD target can present video again (`RolledBack`);
/// anything else leaves `state.present = None` (`Detached`).
pub(in crate::player::render) fn failure_outcome(
    old_hwnd: usize,
    rollback: RollbackResult,
) -> RetargetOutcome {
    match (old_hwnd != 0, rollback) {
        (true, RollbackResult::Restored) => RetargetOutcome::RolledBack,
        // A failed rollback (and the no-previous-target case) leaves no
        // pipeline behind: `state.present` is None either way.
        _ => RetargetOutcome::Detached,
    }
}

/// Reset the shared presentation diagnostics that describe the live pipeline's
/// last applied geometry. A retarget drops that pipeline and both outcomes
/// (success and rollback) restart hidden at rect 0,0,0,0, so the old numbers
/// must not survive either branch and describe a tree that no longer exists.
fn clear_present_diagnostics(shared: &SharedState) {
    let mut inner = shared.lock();
    inner.present_surface_size = None;
    inner.present_scale = None;
    inner.present_visual_rect_dip = None;
}

/// Build a pipeline for `hwnd` using the engine's established render backend:
/// native = new composition swap chain on the persistent D3D11 device (the mpv
/// D3D11 render context is bound to that device); legacy = fresh interop
/// pipeline. Backend is fixed at init (fallback only happens pre-context).
/// The pipeline shape (hosted child under the UI host's `slide_parent` for the
/// hosted main HWND, vs own target/root for PiP and windowed fallback) is
/// decided inside `Composition` from the composition host's shared state, so a
/// retarget to/from main and a rollback rebuild the right shape automatically
/// without ever touching the persistent main UI host tree.
fn build_pipeline(
    state: &RenderThreadState,
    hwnd: usize,
    width: u32,
    height: u32,
) -> Result<PresentPipeline, String> {
    match state.native_device.as_ref() {
        Some(device) => PresentPipeline::new_native(hwnd, device, width, height),
        None => {
            log::warn!(
                "[player][present] module=player::render/present retarget pipeline uses the OpenGL WGL_NV_DX_interop fallback path (engine render context is OpenGL)"
            );
            PresentPipeline::new(hwnd, &state.gl_context, width, height)
        }
    }
}

/// Retarget the presentation to a different HWND on the render thread.
///
/// Transaction (the order is load-bearing):
/// 1. Take the old pipeline out of `state` and DROP it completely before
///    creating anything for the new HWND. Legacy: interop object unregisters
///    first (GL context still current), then `wglDXCloseDeviceNV`, then the
///    composition releases its D3D11 device/DComp surface/target/visual and
///    uninitializes COM. Native: the old swapchain, waitable handle, DComp
///    target/visual release while the shared D3D11 device persists in
///    `state.native_device` (the mpv D3D11 render context is bound to it).
///    Nothing of the old tree survives this `drop`, so the visual is never
///    rooted in two DComp target trees at once and repeated main <-> pip
///    switches cannot leak D3D/DComp/interop/swapchain objects. The new
///    pipeline builds a NEW swapchain for the new HWND (never dual targets).
///    S2 hosted mode: a main-hosted pipeline owns no target/root, so its drop
///    removes the video visual from the UI host's `slide_parent` (marshaled
///    to the UI thread, bounded) and commits the UI device; the UI host tree
///    `root -> slide_parent -> webview_visual` keeps living across the
///    retarget. A PiP pipeline stays windowed with its own target on the PiP
///    HWND; returning to main attaches the new video visual under the same
///    `slide_parent` below `webview_visual`. Rollback rebuilds the old HWND
///    through the same `build_pipeline`, so rollback to main re-attaches
///    hosted and rollback to pip recreates the pip target.
/// 2. Create the new pipeline for `hwnd`, start it hidden at rect 0,0,0,0 and
///    clear the shared diagnostics (the old geometry is gone in every
///    outcome).
/// 3. If creation fails, recreate a pipeline for the old HWND (rollback). That
///    tree was emptied in step 1 too, so the rollback never adds a second
///    visual: it either restores exactly one target or leaves none.
///
/// `needs_repaint` is armed on success AND on a successful rollback: the new
/// DComp surface carries no frame. While the pipeline is hidden the pump keeps
/// the flag armed; the first pump after the new owner makes the content
/// visible then redraws the last FBO frame even when playback is paused.
pub(super) fn apply_retarget(
    state: &mut RenderThreadState,
    hwnd: usize,
    reply: mpsc::Sender<RetargetOutcome>,
    shared: &SharedState,
) {
    let gl_width = state.gl_context.width();
    let gl_height = state.gl_context.height();

    // Capture everything needed from the old pipeline BEFORE dropping it.
    let old_present = state.present.take();
    let old_hwnd = old_present.as_ref().map(|p| p.composition.hwnd().0 as usize).unwrap_or(0);
    let old_size = old_present.as_ref().map(|p| p.composition.size()).unwrap_or((gl_width, gl_height));
    // Full, synchronous teardown (unregister -> close device -> release the old
    // target/visual/surface -> CoUninitialize). Only a fully released old tree
    // may be followed by a new pipeline; otherwise both targets would exist.
    drop(old_present);
    // The dropped pipeline's geometry no longer describes anything on screen.
    // Both the success and the rollback branch restart hidden at 0,0,0,0, so
    // this single reset covers both exactly like the former success-only one.
    clear_present_diagnostics(shared);

    let width = if old_size.0 > 0 { old_size.0 } else { gl_width.max(1) };
    let height = if old_size.1 > 0 { old_size.1 } else { gl_height.max(1) };

    match build_pipeline(state, hwnd, width, height) {
        Ok(mut new_present) => {
            // Reset geometry/visibility: hidden until the new owner supplies a rect.
            if let Err(error) = new_present.set_visible(false) {
                log::error!(
                    "[player][present] module=player::render/present retarget hide failed (initial hidden state is already null): {error}"
                );
            }
            if let Err(error) = new_present.set_rect(0, 0, 0, 0) {
                log::error!(
                    "[player][present] module=player::render/present retarget reset rect failed: {error}"
                );
            }
            state.present = Some(new_present);
            // Fresh DComp surface with no content: keep the repaint armed so
            // the last frame is redrawn after the new owner shows it.
            state.needs_repaint = true;
            log::info!("[player] presentation retargeted to hwnd {hwnd}");
            let _ = reply.send(RetargetOutcome::Retargeted);
        }
        Err(create_error) => {
            // Exactly one native end state survives a failed create, decided
            // by `failure_outcome` (single source of truth for the table).
            let outcome;
            log::error!("[player] retarget to {hwnd} failed: {create_error}; attempting rollback to {old_hwnd}");
            if old_hwnd != 0 {
                match build_pipeline(state, old_hwnd, width, height) {
                    Ok(mut rolled_back) => {
                        if let Err(error) = rolled_back.set_visible(false) {
                            log::error!(
                                "[player][present] module=player::render/present rollback hide failed (initial hidden state is already null): {error}"
                            );
                        }
                        if let Err(error) = rolled_back.set_rect(0, 0, 0, 0) {
                            log::error!(
                                "[player][present] module=player::render/present rollback reset rect failed: {error}"
                            );
                        }
                        state.present = Some(rolled_back);
                        // Same contract as the success path: the rolled-back
                        // surface is a fresh, empty one. Arm the repaint so the
                        // replayed geometry/visibility (player/mod.rs restores
                        // them on failure) shows the last frame even if paused.
                        state.needs_repaint = true;
                        log::info!(
                            "[player] presentation rolled back to hwnd {old_hwnd}; the restored surface repaints on the next visible pump"
                        );
                        outcome = failure_outcome(old_hwnd, RollbackResult::Restored);
                    }
                    Err(rollback_error) => {
                        log::error!(
                            "[player] LOUD: retarget to {hwnd} failed AND rollback to {old_hwnd} failed: {rollback_error}; presentation is detached (state.present = None), playback continues without video output"
                        );
                        state.present = None;
                        outcome = failure_outcome(old_hwnd, RollbackResult::Failed);
                    }
                }
            } else {
                log::error!(
                    "[player] LOUD: retarget to {hwnd} failed with no previous target to roll back to: {create_error}; presentation stays detached (state.present = None)"
                );
                state.present = None;
                outcome = failure_outcome(old_hwnd, RollbackResult::Failed);
            }
            let _ = reply.send(outcome);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Op {
        Lock,
        RenderSkip,
        Render,
        Finish,
        Unlock,
        Present,
        ReportSwap,
    }

    struct Recorder {
        ops: Vec<Op>,
        lock_result: Result<(), String>,
        render_result: Result<(), String>,
        unlock_result: Result<(), String>,
        present_result: Result<(), String>,
    }

    impl Recorder {
        fn ok() -> Self {
            Self {
                ops: Vec::new(),
                lock_result: Ok(()),
                render_result: Ok(()),
                unlock_result: Ok(()),
                present_result: Ok(()),
            }
        }

        fn report_swaps(&self) -> usize {
            self.ops.iter().filter(|op| **op == Op::ReportSwap).count()
        }
    }

    impl FrameOps for Recorder {
        fn lock(&mut self) -> Result<(), String> {
            self.ops.push(Op::Lock);
            self.lock_result.clone()
        }

        fn render(&mut self, skip: bool) -> Result<(), String> {
            self.ops.push(if skip { Op::RenderSkip } else { Op::Render });
            self.render_result.clone()
        }

        fn finish(&mut self) -> Duration {
            self.ops.push(Op::Finish);
            Duration::from_micros(5)
        }

        fn unlock(&mut self) -> Result<(), String> {
            self.ops.push(Op::Unlock);
            self.unlock_result.clone()
        }

        fn present(&mut self) -> Result<(), String> {
            self.ops.push(Op::Present);
            self.present_result.clone()
        }

        fn report_swap(&mut self) {
            self.ops.push(Op::ReportSwap);
        }
    }

    #[test]
    fn presented_frame_syncs_then_presents_then_reports_swap_once() {
        let mut recorder = Recorder::ok();
        let result = run_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![Op::Render, Op::Finish, Op::Unlock, Op::Present, Op::ReportSwap]
        );
        assert!(result.rendered_ok);
        assert!(result.presented_ok);
        assert!(result.present_attempted);
        assert_eq!(recorder.report_swaps(), 1);
        assert_eq!(result.sync_cost, Duration::from_micros(5));
    }

    #[test]
    fn failed_present_still_reports_swap_exactly_once_after_the_attempt() {
        let mut recorder = Recorder::ok();
        recorder.present_result = Err("Commit failed".to_string());
        let result = run_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![Op::Render, Op::Finish, Op::Unlock, Op::Present, Op::ReportSwap]
        );
        assert!(result.rendered_ok);
        assert!(!result.presented_ok);
        assert!(result.present_attempted);
        assert_eq!(result.present_error.as_deref(), Some("Commit failed"));
        assert_eq!(recorder.report_swaps(), 1);
    }

    #[test]
    fn failed_unlock_never_presents_but_still_reports_swap_once() {
        let mut recorder = Recorder::ok();
        recorder.unlock_result = Err("unlock failed".to_string());
        let result = run_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![Op::Render, Op::Finish, Op::Unlock, Op::ReportSwap]
        );
        assert!(result.rendered_ok);
        assert!(!result.presented_ok);
        assert!(!result.present_attempted);
        assert_eq!(result.unlock_error.as_deref(), Some("unlock failed"));
        assert_eq!(recorder.report_swaps(), 1);
    }

    #[test]
    fn failed_render_never_presents_or_reports_swap() {
        let mut recorder = Recorder::ok();
        recorder.render_result = Err("render failed".to_string());
        let result = run_presented_frame(&mut recorder);
        assert_eq!(recorder.ops, vec![Op::Render, Op::Finish, Op::Unlock]);
        assert!(!result.rendered_ok);
        assert!(!result.presented_ok);
        assert!(!result.present_attempted);
        assert_eq!(recorder.report_swaps(), 0);
    }

    #[test]
    fn skip_and_headless_paths_report_swap_without_finish_or_present() {
        let mut recorder = Recorder::ok();
        assert!(run_skip_frame(&mut recorder).is_ok());
        assert_eq!(recorder.ops, vec![Op::RenderSkip, Op::ReportSwap]);

        let mut recorder = Recorder::ok();
        assert!(run_headless_frame(&mut recorder).is_ok());
        assert_eq!(recorder.ops, vec![Op::Render, Op::ReportSwap]);

        let mut recorder = Recorder::ok();
        recorder.render_result = Err("skip render failed".to_string());
        assert!(run_skip_frame(&mut recorder).is_err());
        assert_eq!(recorder.ops, vec![Op::RenderSkip]);
        assert_eq!(recorder.report_swaps(), 0);
    }

    #[test]
    fn lock_failure_falls_back_to_skip_render_then_reports_swap_once() {
        let mut recorder = Recorder::ok();
        recorder.lock_result = Err("lock failed".to_string());
        assert!(recorder.lock().is_err());
        assert!(run_skip_frame(&mut recorder).is_ok());
        assert_eq!(recorder.ops, vec![Op::Lock, Op::RenderSkip, Op::ReportSwap]);
        assert_eq!(recorder.report_swaps(), 1);
    }

    #[test]
    fn cost_window_aggregates_avg_and_max_and_resets_each_interval() {
        let mut window = CostWindow::new(3);
        assert!(window
            .record(Duration::from_micros(2), Some(Duration::from_micros(10)))
            .is_none());
        assert!(window
            .record(Duration::from_micros(4), Some(Duration::from_micros(20)))
            .is_none());
        let summary = window
            .record(Duration::from_micros(6), Some(Duration::from_micros(30)))
            .expect("the interval boundary must emit one aggregate");
        assert_eq!(summary.frames, 3);
        assert_eq!(summary.present_frames, 3);
        assert_eq!(summary.sync_avg, Duration::from_micros(4));
        assert_eq!(summary.sync_max, Duration::from_micros(6));
        assert_eq!(summary.present_avg, Duration::from_micros(20));
        assert_eq!(summary.present_max, Duration::from_micros(30));

        assert!(window
            .record(Duration::from_micros(1), Some(Duration::from_micros(1)))
            .is_none());
    }

    #[test]
    fn cost_window_counts_a_frame_without_a_present_attempt() {
        let mut window = CostWindow::new(2);
        assert!(window.record(Duration::from_micros(10), None).is_none());
        let summary = window
            .record(Duration::from_micros(30), Some(Duration::from_micros(50)))
            .expect("the second frame must emit the aggregate");
        assert_eq!(summary.frames, 2);
        assert_eq!(summary.present_frames, 1);
        assert_eq!(summary.sync_avg, Duration::from_micros(20));
        assert_eq!(summary.sync_max, Duration::from_micros(30));
        assert_eq!(summary.present_avg, Duration::from_micros(50));
        assert_eq!(summary.present_max, Duration::from_micros(50));
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum NativeOp {
        Render,
        Present,
        Wait,
        Stats,
        ReportSwap,
    }

    struct NativeRecorder {
        ops: Vec<NativeOp>,
        render_result: Result<(), String>,
        present_result: Result<(), String>,
        wait_result: Result<(), String>,
        stats_result: FrameStatsOutcome,
    }

    impl NativeRecorder {
        fn ok() -> Self {
            Self {
                ops: Vec::new(),
                render_result: Ok(()),
                present_result: Ok(()),
                wait_result: Ok(()),
                stats_result: FrameStatsOutcome::Sampled {
                    present_count: 1,
                    sync_refresh_count: 1,
                },
            }
        }

        fn report_swaps(&self) -> usize {
            self.ops.iter().filter(|op| **op == NativeOp::ReportSwap).count()
        }
    }

    impl NativeFrameOps for NativeRecorder {
        fn render(&mut self) -> Result<(), String> {
            self.ops.push(NativeOp::Render);
            self.render_result.clone()
        }

        fn present(&mut self) -> Result<(), String> {
            self.ops.push(NativeOp::Present);
            self.present_result.clone()
        }

        fn wait_latency(&mut self) -> Result<(), String> {
            self.ops.push(NativeOp::Wait);
            self.wait_result.clone()
        }

        fn frame_statistics(&mut self) -> FrameStatsOutcome {
            self.ops.push(NativeOp::Stats);
            self.stats_result.clone()
        }

        fn report_swap(&mut self) {
            self.ops.push(NativeOp::ReportSwap);
        }
    }

    #[test]
    fn d3d11_presented_frame_renders_then_presents_waits_reads_stats_then_reports_swap_once() {
        let mut recorder = NativeRecorder::ok();
        let result = run_d3d11_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![
                NativeOp::Render,
                NativeOp::Present,
                NativeOp::Wait,
                NativeOp::Stats,
                NativeOp::ReportSwap
            ]
        );
        assert!(result.rendered_ok);
        assert!(result.presented_ok);
        assert!(result.present_attempted);
        assert!(result.wait_error.is_none());
        assert!(result.stats_error.is_none());
        assert_eq!(recorder.report_swaps(), 1);
        assert!(result.present_cost.is_some());
        assert!(result.wait_cost.is_some());
        assert!(result.stats_cost.is_some());
    }

    #[test]
    fn d3d11_failed_render_never_presents_waits_reads_stats_or_reports_swap() {
        let mut recorder = NativeRecorder::ok();
        recorder.render_result = Err("d3d11 render failed".to_string());
        let result = run_d3d11_presented_frame(&mut recorder);
        assert_eq!(recorder.ops, vec![NativeOp::Render]);
        assert!(!result.rendered_ok);
        assert!(!result.presented_ok);
        assert!(!result.present_attempted);
        assert_eq!(result.render_error.as_deref(), Some("d3d11 render failed"));
        assert_eq!(recorder.report_swaps(), 0);
    }

    #[test]
    fn d3d11_failed_present_reports_swap_once_and_skips_wait_and_stats() {
        let mut recorder = NativeRecorder::ok();
        recorder.present_result = Err("Present failed 0x887A0001".to_string());
        let result = run_d3d11_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![NativeOp::Render, NativeOp::Present, NativeOp::ReportSwap]
        );
        assert!(result.rendered_ok);
        assert!(!result.presented_ok);
        assert!(result.present_attempted);
        assert_eq!(
            result.present_error.as_deref(),
            Some("Present failed 0x887A0001")
        );
        assert!(result.wait_error.is_none());
        assert!(result.stats_error.is_none());
        assert!(result.wait_cost.is_none());
        assert!(result.stats_cost.is_none());
        assert_eq!(recorder.report_swaps(), 1);
    }

    #[test]
    fn d3d11_wait_failure_is_nonfatal_still_reads_stats_and_reports_swap_once() {
        let mut recorder = NativeRecorder::ok();
        recorder.wait_result = Err("frame latency wait timed out after 500ms".to_string());
        let result = run_d3d11_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![
                NativeOp::Render,
                NativeOp::Present,
                NativeOp::Wait,
                NativeOp::Stats,
                NativeOp::ReportSwap
            ]
        );
        assert!(result.rendered_ok);
        assert!(result.presented_ok);
        assert_eq!(
            result.wait_error.as_deref(),
            Some("frame latency wait timed out after 500ms")
        );
        assert!(result.stats_error.is_none());
        assert_eq!(recorder.report_swaps(), 1);
    }

    #[test]
    fn d3d11_stats_failure_is_nonfatal_and_still_reports_swap_once() {
        let mut recorder = NativeRecorder::ok();
        recorder.stats_result = FrameStatsOutcome::Failed("GetFrameStatistics 0x887A0005".to_string());
        let result = run_d3d11_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![
                NativeOp::Render,
                NativeOp::Present,
                NativeOp::Wait,
                NativeOp::Stats,
                NativeOp::ReportSwap
            ]
        );
        assert!(result.rendered_ok);
        assert!(result.presented_ok);
        assert!(result.wait_error.is_none());
        assert_eq!(
            result.stats_error.as_deref(),
            Some("GetFrameStatistics 0x887A0005")
        );
        assert_eq!(recorder.report_swaps(), 1);
    }

    #[test]
    fn d3d11_disjoint_frame_statistics_is_tolerated_without_error() {
        let mut recorder = NativeRecorder::ok();
        recorder.stats_result = FrameStatsOutcome::Disjoint;
        let result = run_d3d11_presented_frame(&mut recorder);
        assert_eq!(
            recorder.ops,
            vec![
                NativeOp::Render,
                NativeOp::Present,
                NativeOp::Wait,
                NativeOp::Stats,
                NativeOp::ReportSwap
            ]
        );
        assert!(result.rendered_ok);
        assert!(result.presented_ok);
        assert!(result.stats_error.is_none());
        assert!(result.stats_disjoint);
        assert_eq!(recorder.report_swaps(), 1);
    }

    #[test]
    fn cost_window_aggregates_native_render_wait_and_stats_costs() {
        let mut window = CostWindow::new(3);
        assert!(window
            .record_sample(CostSample {
                render: Duration::from_micros(100),
                sync: Duration::ZERO,
                present: Some(Duration::from_micros(10)),
                wait: Some(Duration::from_micros(2)),
                stats: Some(Duration::from_micros(4)),
            })
            .is_none());
        assert!(window
            .record_sample(CostSample {
                render: Duration::from_micros(300),
                sync: Duration::ZERO,
                present: Some(Duration::from_micros(30)),
                wait: None,
                stats: None,
            })
            .is_none());
        let summary = window
            .record_sample(CostSample {
                render: Duration::from_micros(200),
                sync: Duration::ZERO,
                present: None,
                wait: None,
                stats: None,
            })
            .expect("third frame emits the aggregate");
        assert_eq!(summary.frames, 3);
        assert_eq!(summary.present_frames, 2);
        assert_eq!(summary.render_avg, Duration::from_micros(200));
        assert_eq!(summary.render_max, Duration::from_micros(300));
        assert_eq!(summary.wait_avg, Duration::from_micros(2));
        assert_eq!(summary.wait_max, Duration::from_micros(2));
        assert_eq!(summary.stats_avg, Duration::from_micros(4));
        assert_eq!(summary.stats_max, Duration::from_micros(4));
    }

    #[test]
    fn failure_log_throttle_logs_first_then_every_interval_until_success() {
        let mut throttle = FailureLogThrottle::new(3);
        let mut logged_at = Vec::new();
        for _ in 1..=7 {
            if throttle.on_failure() {
                logged_at.push(throttle.failures);
            }
        }
        assert_eq!(
            logged_at,
            vec![1, 3, 6],
            "repeated per-frame failures must be throttled, not logged every frame"
        );
        throttle.on_success();
        assert!(throttle.on_failure(), "success resets the throttle");
        assert_eq!(throttle.failures, 1);
    }
}
