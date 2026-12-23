//! D3D11 device and DirectComposition target/visual/surface creation,
//! presentation and visibility handling.

use std::cell::Cell;
use std::ffi::c_void;

use windows::core::{Interface, IUnknown};
use windows::Win32::Foundation::{HMODULE, HWND, POINT, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_10_1,
    D3D_FEATURE_LEVEL_11_0,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
};
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice3, IDCompositionDesktopDevice, IDCompositionDevice2,
    IDCompositionScaleTransform, IDCompositionSurface, IDCompositionTarget, IDCompositionVisual,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_IGNORE, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{IDXGIAdapter, IDXGIDevice};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use super::geometry::{convert_physical_to_dip, visual_offset_dip};
use super::layout::window_dpi_scale;
use super::swapchain::{attach_to_visual, FrameStatsOutcome, SwapChainPresenter};
use crate::composition_host::{attach_video_visual, HostedVideoVisual};

/// Every failure path of the composition stack, with the exact step that
/// failed. Nothing here falls back silently: an engine that cannot compose
/// fails creation with this error.
#[derive(Debug)]
pub(crate) enum CompositionError {
    /// COM could not be initialized on the render thread.
    Com { detail: String },
    /// One D3D11/DComp call failed; `detail` carries the HRESULT text.
    Call { step: &'static str, detail: String },
}

impl std::fmt::Display for CompositionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CompositionError::Com { detail } => {
                write!(formatter, "libmpv composition: COM initialization failed: {detail}")
            }
            CompositionError::Call { step, detail } => {
                write!(formatter, "libmpv composition: {step} failed: {detail}")
            }
        }
    }
}

impl std::error::Error for CompositionError {}

pub(super) fn call<T>(
    step: &'static str,
    result: windows::core::Result<T>,
) -> Result<T, CompositionError> {
    result.map_err(|error| CompositionError::Call {
        step,
        detail: format!("HRESULT 0x{:08X} ({error})", error.code().0 as u32),
    })
}

/// The hardware D3D11 device/context shared by the composition swap chain, the
/// mpv D3D11 render context and (for native retargets) the replacement swap
/// chain. Created without SINGLETHREADED so d3d11va hardware decoding works
/// and mpv may use the device from its decoder thread (render_d3d11.h).
pub(crate) struct NativeDevice {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
}

impl NativeDevice {
    pub(crate) fn create() -> Result<Self, CompositionError> {
        let levels =
            [D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0];
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        // SAFETY: out-parameters are live locals; feature level array is a
        // slice. BGRA support is requested (standard for composition stacks);
        // the debug layer is deliberately NOT enabled (no debug runtime on end
        // user machines). SINGLETHREADED is deliberately NOT set (d3d11va).
        call(
            "D3D11CreateDevice",
            unsafe {
                D3D11CreateDevice(
                    None::<&IDXGIAdapter>,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE(std::ptr::null_mut()),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
            },
        )?;
        let device = device.ok_or(CompositionError::Call {
            step: "D3D11CreateDevice",
            detail: "no ID3D11Device returned".to_string(),
        })?;
        let context = context.ok_or(CompositionError::Call {
            step: "D3D11CreateDevice",
            detail: "no immediate context returned".to_string(),
        })?;
        Ok(Self { device, context })
    }

    pub(crate) fn device_raw(&self) -> *mut c_void {
        self.device.as_raw()
    }
}

/// COM lifetime guard for the render thread. `CoInitializeEx` must run before
/// the DirectComposition device is created. BOTH S_OK (fresh initialization)
/// and S_FALSE (already initialized on this thread) increment the per-thread
/// COM init count, so both must be paired with `CoUninitialize`; otherwise
/// repeated retargets leak one count each. RPC_E_CHANGED_MODE did not
/// initialize COM (another component owns a different apartment;
/// DirectComposition does not require ours), so it must NOT be uninitialized.
struct ComApartment {
    uninitialize: bool,
}

impl ComApartment {
    fn acquire() -> Result<Self, CompositionError> {
        // SAFETY: plain COM initializer; no reserved argument.
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if result == S_OK || result == S_FALSE {
            return Ok(Self { uninitialize: true });
        }
        if result == RPC_E_CHANGED_MODE {
            log::warn!(
                "[player] COM already initialized in a different apartment; DirectComposition does not require this thread's apartment"
            );
            return Ok(Self { uninitialize: false });
        }
        Err(CompositionError::Com { detail: format!("CoInitializeEx returned 0x{:08X}", result.0 as u32) })
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        if self.uninitialize {
            // SAFETY: paired with the successful CoInitializeEx above, on the
            // same (render) thread.
            unsafe { CoUninitialize() };
        }
    }
}

/// What `Composition::set_visible(true)` must do to the visual content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ShowPlan {
    /// The current surface holds drawn pixels: bind it and commit immediately.
    BindNow,
    /// The current surface is empty: never bind it before a real draw; defer the
    /// `SetContent` to the next successful `present`.
    DeferUntilDrawn,
}

/// Pure state machine for whether the DComp visual is visible and which
/// surface content may be bound. Kept GPU-free so the ordering rules are
/// unit-tested without DirectComposition:
/// - a fresh/retargeted/resized surface starts undrawn and must never be bound
///   empty (`set_visible(true)` defers the bind until the first real draw);
/// - resizing while visible keeps the old surface bound and marks the
///   replacement pending;
/// - hiding is immediate and clears any pending bind;
/// - a failed bind/commit leaves the pending flag armed for the next present.
pub(super) struct ContentState {
    visible: Cell<bool>,
    /// The current `surface` holds pixels from a completed copy.
    surface_drawn: Cell<bool>,
    /// `surface` must be bound after the next real draw+copy, not before.
    pending_bind: Cell<bool>,
}

impl ContentState {
    pub(super) fn new() -> Self {
        Self {
            visible: Cell::new(false),
            surface_drawn: Cell::new(false),
            pending_bind: Cell::new(false),
        }
    }

    pub(super) fn visible(&self) -> bool {
        self.visible.get()
    }

    pub(super) fn pending_bind(&self) -> bool {
        self.pending_bind.get()
    }

    pub(super) fn plan_show(&self) -> ShowPlan {
        if self.surface_drawn.get() {
            ShowPlan::BindNow
        } else {
            ShowPlan::DeferUntilDrawn
        }
    }

    pub(super) fn on_shown_bound(&self) {
        self.visible.set(true);
        self.pending_bind.set(false);
    }

    pub(super) fn on_shown_deferred(&self) {
        self.visible.set(true);
        self.pending_bind.set(true);
    }

    pub(super) fn on_hidden(&self) {
        self.visible.set(false);
        self.pending_bind.set(false);
    }

    /// A new empty surface replaced the current one. If visible, the OLD
    /// surface stays bound until the replacement has drawn; if hidden, nothing
    /// is bound and the next show must defer too.
    pub(super) fn on_surface_recreated(&self) {
        self.surface_drawn.set(false);
        self.pending_bind.set(self.visible.get());
    }

    /// A real frame copy + EndDraw completed into the current surface.
    pub(super) fn on_drawn_and_copied(&self) {
        self.surface_drawn.set(true);
    }

    /// `SetContent(surface)` + `Commit` for the pending bind both succeeded.
    pub(super) fn on_bind_committed(&self) {
        self.pending_bind.set(false);
    }
}

/// The D3D11 device + DirectComposition visual/surface bound to the target
/// window. Windowed mode: own target (`topmost = false`, video sits BELOW the
/// WebView2 child, ADR "Candidate A"). Hosted mode (S2, main window when the
/// UI composition host is active): NO own target/root; the visual is inserted
/// under the UI host's `slide_parent` below `webview_visual` through the UI
/// thread. Created, used and dropped on the render thread.
enum ContentBackend {
    /// Legacy path: IDCompositionSurface fed by CopySubresourceRegion from a
    /// WGL_NV_DX_interop2-registered texture.
    Surface {
        surface: IDCompositionSurface,
        /// Shared with the GL FBO texture via WGL_NV_DX_interop2.
        interop_texture: Option<ID3D11Texture2D>,
    },
    /// Native D3D11 path: composition swap chain bound to the visual, mpv
    /// renders directly into its backbuffer.
    SwapChain(SwapChainPresenter),
}

pub(crate) struct Composition {
    /// Hosted mode guard (S2): dropping it removes `visual` from the UI host's
    /// `slide_parent` on the UI thread before the render-thread visual/device
    /// and COM apartment drop. Declared FIRST so field drop order detaches
    /// while every render-side object is still alive. `None` in windowed mode.
    #[allow(dead_code)] // drop guard: only its Drop matters
    hosted: Option<HostedVideoVisual>,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    device2: IDCompositionDevice2,
    /// Own target (windowed mode only; must stay alive for the visual tree to
    /// remain bound). `None` in hosted mode: the UI host owns the target/root.
    _target: Option<IDCompositionTarget>,
    visual: IDCompositionVisual,
    scale_transform: IDCompositionScaleTransform,
    backend: ContentBackend,
    _com: ComApartment,
    hwnd: HWND,
    size: (u32, u32),
    rect: (i32, i32, u32, u32),
    dpi_scale: f32,
    offset_dip: (f32, f32),
    /// Visibility + deferred-bind state (see `ContentState`).
    content: ContentState,
    /// MIGRATION-ONLY latch for the empty-overlap warning in `present`: a
    /// `Cell` because `present` takes `&self`. The two sizes are fixed for the
    /// life of the texture pair, so a per-frame warning would be one line per
    /// frame forever.
    copy_overlap_empty_logged: Cell<bool>,
}

impl Composition {
    /// Legacy path: COM -> D3D11 device/context -> DXGI device -> DComp device
    /// -> target(hwnd, topmost=FALSE) -> visual (with the physical->DIP scale
    /// transform) -> opaque IDCompositionSurface. When `hwnd` is the hosted
    /// main window (S2) the visual is attached under the UI host's
    /// `slide_parent` instead of owning a target/root. Starts hidden (no
    /// content).
    pub(crate) fn create(hwnd: usize, width: u32, height: u32) -> Result<Self, CompositionError> {
        let com = ComApartment::acquire()?;
        let native = NativeDevice::create()?;
        Self::create_inner(
            hwnd,
            width,
            height,
            com,
            native.device,
            native.context,
            false,
        )
    }

    /// Native D3D11 path: reuse the render context's device (same device as
    /// swap chain and mpv init), create the composition swap chain and attach
    /// it to a fresh visual bound to `hwnd` (own target `topmost = false`, or
    /// under the UI host's `slide_parent` when `hwnd` is hosted).
    pub(crate) fn create_native(
        hwnd: usize,
        width: u32,
        height: u32,
        device: &NativeDevice,
    ) -> Result<Self, CompositionError> {
        let com = ComApartment::acquire()?;
        Self::create_inner(
            hwnd,
            width,
            height,
            com,
            device.device.clone(),
            device.context.clone(),
            true,
        )
    }

    fn create_inner(
        hwnd: usize,
        width: u32,
        height: u32,
        com: ComApartment,
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        native: bool,
    ) -> Result<Self, CompositionError> {
        let hwnd_raw = hwnd;
        let hwnd = HWND(hwnd as *mut c_void);
        let dxgi: IDXGIDevice = call("ID3D11Device -> IDXGIDevice", device.cast())?;
        let dxgi_unknown: IUnknown = call("IDXGIDevice -> IUnknown", dxgi.cast())?;
        let dcomp: IDCompositionDesktopDevice =
            call("DCompositionCreateDevice3", unsafe { DCompositionCreateDevice3(&dxgi_unknown) })?;
        let device2: IDCompositionDevice2 =
            call("desktop device -> IDCompositionDevice2", dcomp.cast())?;
        let visual2 = call("CreateVisual", unsafe { device2.CreateVisual() })?;
        let visual: IDCompositionVisual = call("visual -> IDCompositionVisual", visual2.cast())?;
        // S2: if the main window is composition-hosted, attach this visual
        // under the UI host's `slide_parent` (below `webview_visual`) through
        // the UI thread and do NOT create an own target/root. Windowed mode
        // (env windowed, host setup failed, PiP, headless tests) keeps the
        // exact old target(hwnd, topmost=false) -> visual path. A hosted
        // attach failure is returned loud (the caller's fallback rules apply).
        let (target, hosted) = match attach_video_visual(hwnd_raw, &visual).map_err(|detail| {
            CompositionError::Call {
                step: "attach video visual under UI slide_parent",
                detail,
            }
        })? {
            Some(hosted) => (None, Some(hosted)),
            None => {
                // topmost = FALSE is load-bearing (ADR Candidate A / spike
                // evidence): the visual tree renders BELOW the WebView2 child.
                let target =
                    call("CreateTargetForHwnd", unsafe { dcomp.CreateTargetForHwnd(hwnd, false) })?;
                call("visual SetRoot", unsafe { target.SetRoot(&visual) })?;
                (Some(target), None)
            }
        };
        let scale_transform = call("CreateScaleTransform", unsafe { device2.CreateScaleTransform() })?;
        // Physical->DIP content scale (no flip: mpv writes top-down); the
        // center defaults to the content origin, set explicitly so the
        // derivation in the module docs is pinned rather than assumed.
        for (step, result) in [
            ("SetScaleX2", unsafe { scale_transform.SetScaleX2(1.0) }),
            ("SetScaleY2", unsafe { scale_transform.SetScaleY2(1.0) }),
            ("SetCenterX2", unsafe { scale_transform.SetCenterX2(0.0) }),
            ("SetCenterY2", unsafe { scale_transform.SetCenterY2(0.0) }),
        ] {
            call(step, result)?;
        }
        call("visual SetTransform", unsafe { visual.SetTransform(&scale_transform) })?;

        let (backend, size) = if native {
            let presenter = SwapChainPresenter::create(&device, width, height)?;
            // Attach + commit once during setup (validates the swap chain as
            // visual content), then leave the visual hidden: the deferred-bind
            // contract must never show an empty/undrawn surface before the
            // first real frame (same as the legacy CreateSurface path below).
            attach_to_visual(&visual, &presenter)?;
            call("Commit(swapchain attach)", unsafe { device2.Commit() })?;
            call("SetContent(null)", unsafe { visual.SetContent(None::<&IUnknown>) })?;
            call("Commit", unsafe { device2.Commit() })?;
            let size = (presenter.width(), presenter.height());
            let experimental_note = if presenter.unverified_on_hardware() {
                " unverified_on_hardware=true"
            } else {
                ""
            };
            log::info!(
                "[player] module=player::render/swapchain native swapchain created {}x{} buffers=2 format={} effect=FLIP_SEQUENTIAL flags={} max_latency=1{}",
                size.0,
                size.1,
                presenter.format_label(),
                presenter.flags_label(),
                experimental_note
            );
            (ContentBackend::SwapChain(presenter), size)
        } else {
            let surface = call(
                "CreateSurface",
                unsafe {
                    device2.CreateSurface(
                        width,
                        height,
                        DXGI_FORMAT_R8G8B8A8_UNORM,
                        DXGI_ALPHA_MODE_IGNORE,
                    )
                },
            )?;
            call("SetContent(null)", unsafe { visual.SetContent(None::<&IUnknown>) })?;
            call("Commit", unsafe { device2.Commit() })?;
            (
                ContentBackend::Surface { surface, interop_texture: None },
                (width, height),
            )
        };

        Ok(Self {
            hosted,
            device,
            context,
            device2,
            _target: target,
            visual,
            scale_transform,
            backend,
            _com: com,
            hwnd,
            size,
            rect: (0, 0, 0, 0),
            dpi_scale: window_dpi_scale(hwnd),
            offset_dip: (0.0, 0.0),
            content: ContentState::new(),
            copy_overlap_empty_logged: Cell::new(false),
        })
    }

    pub(crate) fn is_native(&self) -> bool {
        matches!(self.backend, ContentBackend::SwapChain(_))
    }

    /// True only on the opt-in, UNVERIFIED ON HARDWARE HDR10 swapchain path.
    /// Used to refuse the BGRA8-only diagnostic readback instead of returning
    /// silently wrong colors.
    pub(crate) fn is_hdr_swapchain(&self) -> bool {
        match &self.backend {
            ContentBackend::SwapChain(presenter) => presenter.is_hdr(),
            ContentBackend::Surface { .. } => false,
        }
    }

    pub(crate) fn device(&self) -> &ID3D11Device {
        &self.device
    }

    pub(crate) fn context(&self) -> &ID3D11DeviceContext {
        &self.context
    }

    /// Raw `ID3D11Device*` for `wglDXOpenDeviceNV`.
    pub(crate) fn device_raw(&self) -> *mut c_void {
        self.device.as_raw()
    }

    /// Create the D3D11 texture the GL FBO texture is registered against
    /// (D3D11_USAGE_DEFAULT is the one usage WGL_NV_DX_interop allows).
    pub(crate) fn create_d3d_texture(
        &self,
        width: u32,
        height: u32,
    ) -> Result<ID3D11Texture2D, CompositionError> {
        let description = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_R8G8B8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut texture: Option<ID3D11Texture2D> = None;
        call(
            "CreateTexture2D",
            // SAFETY: description is a live local; the out-parameter is owned here.
            unsafe { self.device.CreateTexture2D(&description, None, Some(&mut texture)) },
        )?;
        texture.ok_or(CompositionError::Call {
            step: "CreateTexture2D",
            detail: "no ID3D11Texture2D returned".to_string(),
        })
    }

    /// (Re)create the interop texture for a size change. The old texture is
    /// released here; the caller MUST have unregistered the interop object
    /// first (the pipeline in render/mod.rs owns that order).
    pub(crate) fn replace_interop_texture(
        &mut self,
        width: u32,
        height: u32,
    ) -> Result<(), CompositionError> {
        let texture = self.create_d3d_texture(width, height)?;
        match &mut self.backend {
            ContentBackend::Surface { interop_texture, .. } => {
                *interop_texture = Some(texture);
                Ok(())
            }
            ContentBackend::SwapChain(_) => Err(CompositionError::Call {
                step: "replace_interop_texture",
                detail: "not on the legacy interop surface path".to_string(),
            }),
        }
    }

    /// Raw `ID3D11Texture2D*` of the current interop texture (registered with
    /// the GL texture by the pipeline).
    pub(crate) fn interop_texture_raw(&self) -> *mut c_void {
        match &self.backend {
            ContentBackend::Surface { interop_texture, .. } => interop_texture
                .as_ref()
                .map(Interface::as_raw)
                .unwrap_or(std::ptr::null_mut()),
            ContentBackend::SwapChain(_) => std::ptr::null_mut(),
        }
    }

    /// Native path: acquire `GetBuffer(0)` for one rendered frame.
    pub(crate) fn acquire_backbuffer(&self) -> Result<ID3D11Texture2D, CompositionError> {
        match &self.backend {
            ContentBackend::SwapChain(presenter) => presenter.acquire_backbuffer(),
            ContentBackend::Surface { .. } => Err(CompositionError::Call {
                step: "GetBuffer(0)",
                detail: "not on the native swapchain path".to_string(),
            }),
        }
    }

    /// Native path: mark the backbuffer as drawn after a successful mpv
    /// render (the frame is real content even before Present).
    pub(crate) fn mark_frame_drawn(&self) {
        if self.is_native() {
            self.content.on_drawn_and_copied();
        }
    }

    /// Native path: `Present(1, 0)` by default (the Prepared experimental VRR
    /// plan would use `Present(0, ALLOW_TEARING)`, UNVERIFIED ON HARDWARE),
    /// then perform the deferred visual bind (`SetContent(swapchain)` +
    /// Commit) if the swap chain was not yet bound.
    pub(crate) fn present_swapchain(&self) -> Result<(), CompositionError> {
        let ContentBackend::SwapChain(presenter) = &self.backend else {
            return Err(CompositionError::Call {
                step: "Present",
                detail: "not on the native swapchain path".to_string(),
            });
        };
        presenter.present()?;
        if self.content.pending_bind() {
            attach_to_visual(&self.visual, presenter)?;
            call("Commit(bind swapchain)", unsafe { self.device2.Commit() })?;
            self.content.on_bind_committed();
        }
        Ok(())
    }

    pub(crate) fn wait_frame_latency(&self) -> Result<(), CompositionError> {
        match &self.backend {
            ContentBackend::SwapChain(presenter) => presenter.wait_latency(),
            ContentBackend::Surface { .. } => Err(CompositionError::Call {
                step: "WaitForSingleObject(frame latency)",
                detail: "not on the native swapchain path".to_string(),
            }),
        }
    }

    pub(crate) fn read_frame_statistics(&self) -> FrameStatsOutcome {
        match &self.backend {
            ContentBackend::SwapChain(presenter) => presenter.frame_statistics(),
            ContentBackend::Surface { .. } => FrameStatsOutcome::Failed(
                "GetFrameStatistics: not on the native swapchain path".to_string(),
            ),
        }
    }

    /// BeginDraw -> CopySubresourceRegion(interop texture -> surface texture)
    /// -> EndDraw -> Commit. Only the region the two textures share is
    /// copied (why that is not a plain `CopyResource` is spelled out at the
    /// call).
    pub(crate) fn present(&self) -> Result<(), CompositionError> {
        let ContentBackend::Surface { surface, interop_texture } = &self.backend else {
            return Err(CompositionError::Call {
                step: "present",
                detail: "not on the legacy interop surface path".to_string(),
            });
        };
        let Some(source) = interop_texture.as_ref() else {
            return Err(CompositionError::Call {
                step: "present",
                detail: "no interop texture".to_string(),
            });
        };
        let mut update_offset = POINT { x: 0, y: 0 };
        let update_texture: ID3D11Texture2D = call(
            "BeginDraw",
            // SAFETY: None = full-surface update; update_offset is a live local.
            unsafe { surface.BeginDraw(None, &mut update_offset) },
        )?;
        // CopySubresourceRegion has no failure return; a removed device
        // surfaces at EndDraw/Commit below.
        //
        // WHY A REGION AND NOT `CopyResource`: CopyResource requires
        // IDENTICAL dimensions and identical formats. DirectComposition
        // hands back a row-aligned surface texture, so the destination is
        // routinely TALLER than the interop texture drawn from — measured
        // on this machine as a 1280x720 interop texture into a 1280x736
        // surface texture (736 = 23 x 32, the alignment DComp applies).
        // With mismatched extents CopyResource is undefined behaviour, and
        // the debug layer is deliberately not enabled, so the driver
        // silently produces an ALL-ZERO surface: video on screen is black
        // while every source-side readback is perfect. Do not "simplify"
        // this back into CopyResource.
        //
        // The region comes from the two live descriptors rather than from
        // hardcoded numbers, so it stays correct whether the destination
        // is taller, the same size, or smaller — a mismatch cannot creep
        // back in when DirectComposition changes its alignment.
        let mut source_description = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: `source_description` is a live local and GetDesc only
        // writes the struct through this pointer.
        unsafe { source.GetDesc(&mut source_description) };
        let mut destination_description = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: `update_texture` is the live BeginDraw result and
        // `destination_description` is a live local.
        unsafe { update_texture.GetDesc(&mut destination_description) };
        // The top-left region both textures actually have. An empty
        // intersection is NOT handed to D3D: `right == left` /
        // `bottom == top` is not a box the runtime accepts.
        //
        // HONOR `update_offset`: DComp's BeginDraw contract (Microsoft Learn,
        // IDCompositionSurface::BeginDraw remarks) says the retrieved offset is
        // not necessarily the update rectangle's top-left and "the application
        // must transform its rendering primitives to draw within a rectangle of
        // the same width and height as the input rectangle, but at the given
        // offset". Atlas packing can therefore hand back a non-zero offset;
        // copying to (0,0) would misplace (or clip away) the frame on small
        // surfaces.
        let offset_x = update_offset.x.max(0) as u32;
        let offset_y = update_offset.y.max(0) as u32;
        let width = source_description
            .Width
            .min(destination_description.Width.saturating_sub(offset_x));
        let height = source_description
            .Height
            .min(destination_description.Height.saturating_sub(offset_y));
        let copied = width > 0 && height > 0;
        if !copied {
            if !self.copy_overlap_empty_logged.get() {
                self.copy_overlap_empty_logged.set(true);
                log::warn!(
                     "[player] interop/surface overlap is empty; skipping the frame copy \
                     (interop {}x{}, surface {}x{}, offset {},{})",

                    source_description.Width,
                    source_description.Height,
                    destination_description.Width,
                    destination_description.Height,
                    offset_x,
                    offset_y,
                );
            }
        } else {
            // Rows past the source height are left untouched: they are
            // outside the surface's logical size, nothing reads them back,
            // and DXGI_ALPHA_MODE_IGNORE means they cannot interact with
            // the video rows above.
            let region = D3D11_BOX {
                left: 0,
                top: 0,
                front: 0,
                right: width,
                bottom: height,
                back: 1,
            };
            // SAFETY: both textures are live ID3D11 textures owned by this
            // render thread with the same format; the box is non-empty and
            // inside both extents; the destination (offset_x, offset_y) plus
            // the box size is inside the update texture by the min() above (the
            // offset comes from DComp and is honored as its contract requires);
            // subresource 0 is the whole texture of each (MipLevels = 1,
            // ArraySize = 1); `region` is a live local borrowed for the
            // duration of the call.
            unsafe {
                self.context.CopySubresourceRegion(
                    &update_texture,
                    0,
                    offset_x,
                    offset_y,
                    0,
                    source,
                    0,
                    Some(&region as *const D3D11_BOX),
                )
            };
        }
        call("EndDraw", unsafe { surface.EndDraw() })?;
        // Only a real copy makes the surface drawable content: an empty-overlap
        // frame must not mark it drawn or bind it.
        if copied {
            self.content.on_drawn_and_copied();
        }
        // Deferred content swap: after a resize the visual still points at the
        // previous surface (holding the last real frame), and a fresh/retargeted
        // surface has nothing bound at all. Bind the replacement only after this
        // real draw+copy completed — binding an EMPTY surface + Commit before any
        // present is what produced the transparent/black flash.
        let bind_pending = copied && self.content.pending_bind();
        if bind_pending {
            call("SetContent(surface after present)", unsafe {
                self.visual.SetContent(surface)
            })?;
        }
        call("Commit", unsafe { self.device2.Commit() })?;
        // Cleared only after Commit succeeds: a failed swap must be retried by
        // the next present instead of leaving the visual unbound forever.
        if bind_pending {
            self.content.on_bind_committed();
        }
        Ok(())
    }

    /// Apply a client-area rect (physical px). Size changes recreate the DComp
    /// surface (a regular IDCompositionSurface cannot be resized); every call
    /// re-applies the DIP scale + offsets and commits.
    pub(crate) fn set_rect(
        &mut self,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
    ) -> Result<(), CompositionError> {
        self.rect = (x, y, w, h);
        if w == 0 || h == 0 {
            // Collapsed rect (minimized window / pre-layout read): keep the
            // surface as-is; the pipeline skips presenting until a real size
            // returns.
            return Ok(());
        }
        if (w, h) != self.size {
            self.resize_content(w, h)?;
        }
        self.dpi_scale = window_dpi_scale(self.hwnd);
        let scale = self.dpi_scale;
        let inverse = 1.0 / scale;
        let (offset_x, offset_y) = visual_offset_dip(x, y, scale);
        for (step, result) in [
            ("SetScaleX2", unsafe { self.scale_transform.SetScaleX2(inverse) }),
            ("SetScaleY2", unsafe { self.scale_transform.SetScaleY2(inverse) }),
            ("SetOffsetX2", unsafe { self.visual.SetOffsetX2(offset_x) }),
            ("SetOffsetY2", unsafe { self.visual.SetOffsetY2(offset_y) }),
        ] {
            call(step, result)?;
        }
        call("Commit", unsafe { self.device2.Commit() })?;
        self.offset_dip = (offset_x, offset_y);
        Ok(())
    }

    /// Show/hide the content (`SetContent(surface | NULL)`). Showing a surface
    /// that has never drawn (fresh, retargeted, resized) defers the bind to
    /// `present` after its first real draw instead of binding an empty surface.
    pub(crate) fn set_visible(&mut self, visible: bool) -> Result<(), CompositionError> {
        if visible == self.content.visible() {
            return Ok(());
        }
        if visible {
            match self.content.plan_show() {
                ShowPlan::BindNow => {
                    match &self.backend {
                        ContentBackend::Surface { surface, .. } => {
                            call("SetContent(surface)", unsafe {
                                self.visual.SetContent(surface)
                            })?;
                        }
                        ContentBackend::SwapChain(presenter) => {
                            call("SetContent(swapchain)", unsafe {
                                self.visual.SetContent(presenter.swapchain())
                            })?;
                        }
                    }
                    call("Commit", unsafe { self.device2.Commit() })?;
                    self.content.on_shown_bound();
                }
                ShowPlan::DeferUntilDrawn => {
                    // No drawn pixels yet: leave the visual content as-is and
                    // let the next successful present bind it atomically.
                    self.content.on_shown_deferred();
                    log::info!(
                        "[player] composition content visible=true (deferred until first frame draw)"
                    );
                    return Ok(());
                }
            }
        } else {
            call("SetContent(null)", unsafe {
                self.visual.SetContent(None::<&IUnknown>)
            })?;
            call("Commit", unsafe { self.device2.Commit() })?;
            self.content.on_hidden();
        }
        log::info!("[player] composition content visible={visible}");
        Ok(())
    }

    /// Resize the content backend. Legacy surface path creates a new empty
    /// IDCompositionSurface; native path calls `ResizeBuffers` on the SAME
    /// swap chain object (the visual keeps it bound), keeps the waitable flag,
    /// restores latency 1 and arms the deferred-rebind state. A failure leaves
    /// the last good frame/size in place (fail-loud, no silent recreate).
    fn resize_content(&mut self, width: u32, height: u32) -> Result<(), CompositionError> {
        match &mut self.backend {
            ContentBackend::Surface { surface, .. } => {
                let new_surface = call(
                    "CreateSurface(resize)",
                    // SAFETY: live DComp device; dimensions are validated > 0 here.
                    unsafe {
                        self.device2.CreateSurface(
                            width,
                            height,
                            DXGI_FORMAT_R8G8B8A8_UNORM,
                            DXGI_ALPHA_MODE_IGNORE,
                        )
                    },
                )?;
                // Deliberately NOT `SetContent(new)+Commit` here: the new surface is
                // still EMPTY, and binding it now would blank the video for at least
                // one composition frame (the transparent/black flash seen at small
                // sizes during drags). While visible the old surface stays bound and
                // `present` binds the replacement after its first draw; while hidden
                // nothing is bound and the next show defers too.
                self.content.on_surface_recreated();
                *surface = new_surface;
                self.size = (width, height);
                log::info!("[player] composition surface recreated {width}x{height}");
                Ok(())
            }
            ContentBackend::SwapChain(presenter) => {
                presenter.resize(width, height)?;
                self.content.on_surface_recreated();
                self.size = (presenter.width(), presenter.height());
                log::info!(
                    "[player] composition swapchain resized {}x{} (same swapchain, waitable flag kept)",
                    self.size.0,
                    self.size.1
                );
                Ok(())
            }
        }
    }

    /// Native path resize entry used by `PresentPipeline::refresh_size` (the
    /// legacy path resizes its GL/interop pair and lets `set_rect` recreate the
    /// DComp surface).
    pub(crate) fn resize_swapchain(
        &mut self,
        width: u32,
        height: u32,
    ) -> Result<(), CompositionError> {
        if !self.is_native() {
            return Err(CompositionError::Call {
                step: "ResizeBuffers",
                detail: "not on the native swapchain path".to_string(),
            });
        }
        self.resize_content(width, height)
    }

    /// Frame the frontend asked for (physical px; zero size = collapsed).
    pub(crate) fn rect(&self) -> (i32, i32, u32, u32) {
        self.rect
    }

    /// Surface size currently allocated (physical px).
    pub(crate) fn size(&self) -> (u32, u32) {
        self.size
    }

    pub(crate) fn visible(&self) -> bool {
        self.content.visible()
    }

    /// The HWND this composition target is bound to (raw Win32 handle).
    pub(crate) fn hwnd(&self) -> HWND {
        self.hwnd
    }

    pub(crate) fn dpi_scale(&self) -> f32 {
        self.dpi_scale
    }

    #[allow(dead_code)] // read-only diagnostic accessor (S3 tests / diagnostics)
    pub(crate) fn offset_dip(&self) -> (f32, f32) {
        self.offset_dip
    }

    /// The logical visual rect in DIP (what the scale display actually
    /// occupies): `(x, y, w, h) / scale`.
    pub(crate) fn visual_rect_dip(&self) -> (f32, f32, f32, f32) {
        let (x, y, w, h) = self.rect;
        let scale = self.dpi_scale;
        (
            convert_physical_to_dip(x as f32, scale),
            convert_physical_to_dip(y as f32, scale),
            convert_physical_to_dip(w as f32, scale),
            convert_physical_to_dip(h as f32, scale),
        )
    }
}

#[cfg(test)]
mod content_state_tests {
    use super::{ContentState, ShowPlan};

    #[test]
    fn visible_before_first_draw_defers_binding_until_a_real_draw() {
        let state = ContentState::new();
        assert!(!state.visible());
        assert!(!state.pending_bind());

        assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
        state.on_shown_deferred();
        assert!(state.visible());
        assert!(
            state.pending_bind(),
            "showing an empty surface must leave the bind pending, never bind it"
        );

        state.on_drawn_and_copied();
        assert!(state.pending_bind(), "the first real draw binds the deferred surface");
        state.on_bind_committed();
        assert!(!state.pending_bind());

        state.on_hidden();
        assert!(!state.visible());
        assert!(!state.pending_bind());
        assert_eq!(state.plan_show(), ShowPlan::BindNow);
        state.on_shown_bound();
        assert!(state.visible());
        assert!(!state.pending_bind());
    }

    #[test]
    fn resize_while_visible_keeps_the_new_surface_pending_until_drawn() {
        let state = ContentState::new();
        state.on_shown_deferred();
        state.on_drawn_and_copied();
        state.on_bind_committed();

        state.on_surface_recreated();
        assert!(state.visible());
        assert!(state.pending_bind());
        assert_eq!(
            state.plan_show(),
            ShowPlan::DeferUntilDrawn,
            "the replacement surface is empty until its first draw"
        );
        state.on_drawn_and_copied();
        state.on_bind_committed();
        assert!(!state.pending_bind());
    }

    #[test]
    fn retarget_fresh_surface_visible_before_draw_never_binds() {
        let state = ContentState::new();
        assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
        state.on_shown_deferred();
        assert!(state.visible());
        assert!(state.pending_bind());
    }

    #[test]
    fn resize_while_hidden_does_not_arm_a_pending_bind() {
        let state = ContentState::new();
        state.on_shown_deferred();
        state.on_drawn_and_copied();
        state.on_bind_committed();
        state.on_hidden();

        state.on_surface_recreated();
        assert!(!state.visible());
        assert!(!state.pending_bind());
        assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
    }

    #[test]
    fn failed_bind_or_show_does_not_wedge_or_claim_success() {
        let state = ContentState::new();
        // A failed `set_visible` commit leaves the surface hidden, so a retry still works.
        assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
        assert!(!state.visible());

        state.on_shown_deferred();
        state.on_drawn_and_copied();
        assert!(state.pending_bind());
        // Bind fails: `on_bind_committed` is not called, so the pending bind stays armed.
        assert!(state.pending_bind());
        state.on_bind_committed();
        assert!(!state.pending_bind());
        assert!(state.visible());
    }
}
