use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;

use super::composition::{Composition, FrameStatsOutcome, NativeDevice};
use super::gl::GlContext;
use super::interop::{InteropApi, InteropDevice, InteropObject};

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/// Legacy WGL_NV_DX_interop2 resources (only present on the fallback path).
/// Field order is load-bearing for teardown: the interop object is unregistered
/// first (while the GL context is still current and the device handle alive),
/// then the interop device closes (`wglDXCloseDeviceNV`), then `Composition`
/// releases the D3D11/DComp objects and uninitializes COM.
struct LegacyInterop {
    object: Option<InteropObject>,
    device: InteropDevice,
}

/// The presentation pipeline for ONE window: a DirectComposition stack plus
/// either the native D3D11 composition swap chain (Phase 1 Step 2, preferred)
/// or the legacy IDCompositionSurface + WGL_NV_DX_interop2 bridge (fallback).
///
/// Teardown order: legacy interop resources drop before `composition`; the GL
/// context itself is dropped after the pipeline (`RenderThreadState` field
/// order). `Composition` drops its S2 hosted guard first, which detaches the
/// video visual from the UI host's `slide_parent` on the UI thread (bounded).
/// `apply_retarget` drops the whole old pipeline before creating the new one,
/// so the old visual can never remain rooted in the old DComp target/tree
/// while the new pipeline is being created. The main UI host tree itself is
/// never touched by a retarget: main <-> PiP only detaches/attaches the video
/// visual under the persistent `slide_parent`.
pub(super) struct PresentPipeline {
    legacy: Option<LegacyInterop>,
    pub(super) composition: Composition,
}

impl PresentPipeline {
    /// Legacy path: composition stack + open interop device + register the GL
    /// FBO texture against a fresh D3D11 texture.
    pub(super) fn new(
        hwnd: usize,
        gl: &GlContext,
        width: u32,
        height: u32,
    ) -> Result<Self, String> {
        let mut composition =
            Composition::create(hwnd, width, height).map_err(|e| e.to_string())?;
        let api = InteropApi::load().map_err(|e| e.to_string())?;
        let device =
            InteropDevice::open(api, composition.device_raw()).map_err(|e| e.to_string())?;
        composition
            .replace_interop_texture(width, height)
            .map_err(|e| e.to_string())?;
        let object = device
            .register(gl.texture(), composition.interop_texture_raw())
            .map_err(|e| e.to_string())?;
        log::info!("[player] interop registered (GL texture {}, {width}x{height})", gl.texture());
        Ok(Self {
            legacy: Some(LegacyInterop {
                object: Some(object),
                device,
            }),
            composition,
        })
    }

    /// Native D3D11 path: create a composition swap chain on the shared device
    /// (the same device mpv renders with) and attach it to a visual bound to
    /// `hwnd`. Retargets call this again: the old swapchain/visual/waitable are
    /// already released, the device persists.
    pub(super) fn new_native(
        hwnd: usize,
        device: &NativeDevice,
        width: u32,
        height: u32,
    ) -> Result<Self, String> {
        let composition =
            Composition::create_native(hwnd, width, height, device).map_err(|e| e.to_string())?;
        Ok(Self {
            legacy: None,
            composition,
        })
    }

    pub(super) fn is_native(&self) -> bool {
        self.legacy.is_none()
    }

    /// A frame may be presented only with a visible content and a
    /// non-collapsed rect; the legacy path additionally needs a registered
    /// interop object.
    pub(super) fn can_present(&self) -> bool {
        let (_, _, w, h) = self.composition.rect();
        let interop_ready = self
            .legacy
            .as_ref()
            .map(|legacy| {
                legacy
                    .object
                    .as_ref()
                    .map(InteropObject::is_registered)
                    .unwrap_or(false)
            })
            .unwrap_or(self.is_native());
        w > 0 && h > 0 && self.composition.visible() && interop_ready
    }

    pub(super) fn lock(&self) -> Result<(), String> {
        match self.legacy.as_ref().and_then(|legacy| legacy.object.as_ref()) {
            Some(object) => {
                object.lock().map_err(|e| e.to_string())?;
                Ok(())
            }
            None if self.is_native() => {
                Err("interop lock unavailable on the native D3D11 path".to_string())
            }
            None => Err("interop object is not registered".to_string()),
        }
    }

    pub(super) fn unlock(&self) -> Result<(), String> {
        match self.legacy.as_ref().and_then(|legacy| legacy.object.as_ref()) {
            Some(object) => {
                object.unlock().map_err(|e| e.to_string())?;
                Ok(())
            }
            None if self.is_native() => {
                Err("interop unlock unavailable on the native D3D11 path".to_string())
            }
            None => Err("interop object is not registered".to_string()),
        }
    }

    /// Size change:
    /// - legacy: unregister -> reallocate GL FBO storage -> new D3D texture ->
    ///   re-register (then `set_rect` recreates the DComp surface);
    /// - native: resize the GL diagnostic FBO, then `ResizeBuffers` on the
    ///   same swap chain (waitable flag kept, latency restored).
    pub(super) fn refresh_size(
        &mut self,
        gl: &mut GlContext,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        if self.is_native() {
            gl.resize(width, height)?;
            self.composition
                .resize_swapchain(width, height)
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        let Self { legacy, composition } = self;
        let Some(legacy) = legacy.as_mut() else {
            return Err("interop object is not registered".to_string());
        };
        if let Some(object) = legacy.object.as_mut() {
            object.unregister();
        }
        gl.resize(width, height)?;
        // The old D3D texture is released here, after the unregister above.
        composition
            .replace_interop_texture(width, height)
            .map_err(|e| e.to_string())?;
        let object = legacy
            .device
            .register(gl.texture(), composition.interop_texture_raw())
            .map_err(|e| e.to_string())?;
        legacy.object = Some(object);
        Ok(())
    }

    pub(super) fn set_rect(&mut self, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
        self.composition.set_rect(x, y, w, h).map_err(|e| e.to_string())
    }

    pub(super) fn set_visible(&mut self, visible: bool) -> Result<(), String> {
        self.composition.set_visible(visible).map_err(|e| e.to_string())
    }

    pub(super) fn present(&self) -> Result<(), String> {
        self.composition.present().map_err(|e| e.to_string())
    }

    // --- Native D3D11 swap-chain frame path --------------------------------

    pub(super) fn acquire_backbuffer(&self) -> Result<ID3D11Texture2D, String> {
        self.composition
            .acquire_backbuffer()
            .map_err(|e| e.to_string())
    }

    pub(super) fn mark_frame_drawn(&self) {
        self.composition.mark_frame_drawn();
    }

    pub(super) fn present_swapchain(&self) -> Result<(), String> {
        self.composition
            .present_swapchain()
            .map_err(|e| e.to_string())
    }

    pub(super) fn wait_frame_latency(&self) -> Result<(), String> {
        self.composition
            .wait_frame_latency()
            .map_err(|e| e.to_string())
    }

    pub(super) fn read_frame_statistics(&self) -> FrameStatsOutcome {
        self.composition.read_frame_statistics()
    }
}

/// Outcome of one update cycle: `rendered` = mpv produced a frame (even a
/// skipped one), `presented` = that frame reached DirectComposition.
#[derive(Clone, Copy, Default)]
pub(super) struct PumpOutcome {
    pub(super) rendered: bool,
    pub(super) presented: bool,
}
