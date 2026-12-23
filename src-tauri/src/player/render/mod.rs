//! S2 render core: owns the render thread, the hidden-anchor WGL context
//! (render/gl.rs) and the `mpv_render_context`. Headless by design: frames
//! render into an internal FBO; nothing is presented (S3 adds the
//! D3D11/DComp interop that puts the frame on screen).
//!
//! Threading contract (render.h "Threading" + ADR "Threading Model"):
//! - every `mpv_render_*` call happens on THIS module's render thread, and
//!   that thread calls no other libmpv API;
//! - the update callback only locks + notifies a condvar: no mpv call, no GL
//!   call, no rendering, no blocking work;
//! - teardown order (spec §18): stop flag + notify -> join render thread (it
//!   frees the render context with the GL context current, deletes the GL
//!   objects, then drops WGL/DC/window) -> only then may `mpv_destroy` run.
//!   `engine.rs` runs `RenderSurface::shutdown` from a teardown hook, so this
//!   ordering holds by construction.


mod api;
mod composition;
mod gl;
mod interop;
mod pipeline;
mod shared;
mod surface;
mod thread;

#[cfg(test)]
mod tests;

use std::time::Duration;

pub(crate) use shared::RenderHost;
pub(crate) use surface::RenderSurface;

#[cfg(test)]
pub(crate) use api::{
    MpvD3d11Fbo, MpvD3d11InitParams, MpvOpenglFbo, MpvOpenglInitParams, MpvRenderParam,
};
#[cfg(test)]
pub(crate) use shared::PixelSample;
#[cfg(test)]
pub(crate) use surface::RENDER_THREAD_NAME;
#[cfg(test)]
pub(crate) use thread::requests::needs_size_sync;
#[cfg(test)]
use thread::{failure_outcome, RollbackResult};

/// Initial FBO/texture size. The first real resize arrives from the surface
/// rect pipeline in S3; until then this is the headless target size.
pub(crate) const RENDER_INITIAL_WIDTH: u32 = 1280;
pub(crate) const RENDER_INITIAL_HEIGHT: u32 = 720;

/// Bound for the render context to become ready during engine setup.
pub(crate) const RENDER_READY_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(test)]
mod layout {
    use super::api::{
        d3d11_render_supported, MPV_RENDER_API_TYPE_D3D11, MPV_RENDER_PARAM_D3D11_FBO,
        MPV_RENDER_PARAM_D3D11_INIT_PARAMS,
    };
    use super::*;
    use std::mem::{align_of, offset_of, size_of};

    /// Pins the Rust declarations to the C ABI of render.h/render_gl.h
    /// (x86_64, MSVC: enums are 4-byte ints, pointers 8). A drift here would
    /// corrupt every render API call silently.
    #[test]
    fn render_ffi_layouts_match_the_shipped_headers() {
        // mpv_render_param: type(4 + pad) data(8)
        assert_eq!(size_of::<MpvRenderParam>(), 16);
        assert_eq!(align_of::<MpvRenderParam>(), 8);
        assert_eq!(offset_of!(MpvRenderParam, data), 8);

        // mpv_opengl_init_params: fn pointer(8) ctx(8)
        assert_eq!(size_of::<MpvOpenglInitParams>(), 16);

        // mpv_opengl_fbo: 4 ints
        assert_eq!(size_of::<MpvOpenglFbo>(), 16);
        assert_eq!(offset_of!(MpvOpenglFbo, internal_format), 12);

        // mpv_d3d11_init_params: device pointer
        assert_eq!(size_of::<MpvD3d11InitParams>(), 8);
        assert_eq!(align_of::<MpvD3d11InitParams>(), 8);
        assert_eq!(offset_of!(MpvD3d11InitParams, device), 0);

        // mpv_d3d11_fbo: texture pointer (ID3D11Texture2D*, not an RTV)
        assert_eq!(size_of::<MpvD3d11Fbo>(), 8);
        assert_eq!(align_of::<MpvD3d11Fbo>(), 8);
        assert_eq!(offset_of!(MpvD3d11Fbo, tex), 0);

        // D3D11 render API constants (render.h / render_d3d11.h).
        assert_eq!(MPV_RENDER_API_TYPE_D3D11, "d3d11");
        assert_eq!(MPV_RENDER_PARAM_D3D11_INIT_PARAMS, 21);
        assert_eq!(MPV_RENDER_PARAM_D3D11_FBO, 22);
    }

    /// The D3D11 render backend was added in client API 2.6 (mpv 0.42.0).
    /// The gate must accept 2.6 and newer and reject anything older.
    #[test]
    fn d3d11_render_requires_client_api_2_6_or_newer() {
        assert!(!d3d11_render_supported((2 << 16) | 5));
        assert!(d3d11_render_supported((2 << 16) | 6));
        assert!(d3d11_render_supported((2 << 16) | 7));
        assert!(d3d11_render_supported(crate::player::ffi::API_VERSION_EXPECTED));
    }
}
