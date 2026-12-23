use std::ffi::{c_char, c_int, c_ulong, c_void, CStr};
use std::path::Path;

use super::super::engine::EngineError;
use super::super::ffi;

// ---------------------------------------------------------------------------
// mpv render API FFI (render.h + render_gl.h + render_d3d11.h; hand-rolled,
// like ffi.rs). Constants copied from the vendored mpv commit af4a2cd749 headers.
// ---------------------------------------------------------------------------

/// Opaque `mpv_render_context*` (render.h).
#[repr(C)]
pub(crate) struct MpvRenderContext {
    _opaque: [u8; 0],
}

/// `mpv_render_update_fn`: `void (*)(void *cb_ctx)`.
type MpvRenderUpdateFn = unsafe extern "C" fn(*mut c_void);

/// `mpv_render_param` (render.h): `{ enum type; void *data; }` with a
/// zero-type terminator. Pinned by a layout test below.
#[repr(C)]
pub(crate) struct MpvRenderParam {
    pub(super) param_type: c_int,
    pub(super) data: *mut c_void,
}

pub(super) const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
pub(super) const MPV_RENDER_PARAM_OPENGL_INIT_PARAMS: c_int = 2;
pub(super) const MPV_RENDER_PARAM_OPENGL_FBO: c_int = 3;
pub(super) const MPV_RENDER_PARAM_FLIP_Y: c_int = 4;
pub(super) const MPV_RENDER_PARAM_ADVANCED_CONTROL: c_int = 10;
/// render.h revision e76a35ec95: `Type: int*: 0 for rendering (default),
/// 1 for skipping`. A skipped frame still counts as rendered and still needs
/// `report_swap`, so video timing keeps running while the content is hidden.
pub(super) const MPV_RENDER_PARAM_SKIP_RENDERING: c_int = 13;

/// `MPV_RENDER_API_TYPE_D3D11` (render.h): API type string for the D3D11 backend.
#[allow(dead_code)] // pinned by the layout test; runtime passes the CStr form
pub(super) const MPV_RENDER_API_TYPE_D3D11: &str = "d3d11";
/// NUL-terminated form passed to `mpv_render_context_create`.
pub(super) const MPV_RENDER_API_TYPE_D3D11_C: &CStr = c"d3d11";
/// `MPV_RENDER_PARAM_D3D11_INIT_PARAMS = 21` (render.h), for
/// `mpv_render_context_create()`. Type: `mpv_d3d11_init_params*`.
pub(super) const MPV_RENDER_PARAM_D3D11_INIT_PARAMS: c_int = 21;
/// `MPV_RENDER_PARAM_D3D11_FBO = 22` (render.h), for
/// `mpv_render_context_render()`. Type: `mpv_d3d11_fbo*`.
pub(super) const MPV_RENDER_PARAM_D3D11_FBO: c_int = 22;

/// `enum mpv_render_update_flag`: a new frame must be rendered.
pub(super) const MPV_RENDER_UPDATE_FRAME: u64 = 1 << 0;

/// `mpv_opengl_init_params` (render_gl.h).
#[repr(C)]
pub(crate) struct MpvOpenglInitParams {
    pub(super) get_proc_address: unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_void,
    pub(super) get_proc_address_ctx: *mut c_void,
}

/// `mpv_opengl_fbo` (render_gl.h).
#[repr(C)]
pub(crate) struct MpvOpenglFbo {
    pub(super) fbo: c_int,
    pub(super) w: c_int,
    pub(super) h: c_int,
    pub(super) internal_format: c_int,
}

/// `mpv_d3d11_init_params` (render_d3d11.h): `{ void *device; }`.
#[repr(C)]
pub(crate) struct MpvD3d11InitParams {
    /// `ID3D11Device*` used by libmpv for rendering.
    pub(super) device: *mut c_void,
}

/// `mpv_d3d11_fbo` (render_d3d11.h): `{ void *tex; }`. `tex` is an
/// `ID3D11Texture2D*` on the init device, created with `D3D11_USAGE_DEFAULT`
/// and `D3D11_BIND_RENDER_TARGET` — not an RTV.
#[repr(C)]
pub(crate) struct MpvD3d11Fbo {
    pub(super) tex: *mut c_void,
}

/// Whether a libmpv client API version provides the D3D11 render backend.
/// The backend landed in client API 2.6 (mpv 0.42.0); the floor lives in ffi.rs.
pub(super) fn d3d11_render_supported(client_api_version: c_ulong) -> bool {
    client_api_version >= ffi::API_VERSION_D3D11_MIN
}

/// The `mpv_render_*` symbols of one loaded libmpv DLL. Loaded separately
/// from `ffi::Api` (same DLL, refcounted) so this slice touches no S1 file
/// outside engine.rs.
pub(super) struct RenderApi {
    pub(super) create: unsafe extern "C" fn(
        *mut *mut MpvRenderContext,
        *mut ffi::MpvHandle,
        *mut MpvRenderParam,
    ) -> c_int,
    pub(super) set_update_callback:
        unsafe extern "C" fn(*mut MpvRenderContext, Option<MpvRenderUpdateFn>, *mut c_void),
    pub(super) update: unsafe extern "C" fn(*mut MpvRenderContext) -> u64,
    pub(super) render: unsafe extern "C" fn(*mut MpvRenderContext, *mut MpvRenderParam) -> c_int,
    pub(super) report_swap: unsafe extern "C" fn(*mut MpvRenderContext),
    pub(super) free: unsafe extern "C" fn(*mut MpvRenderContext),
    pub(super) error_string: unsafe extern "C" fn(c_int) -> *const c_char,
    /// Client API version reported by this DLL (guards the D3D11 backend).
    pub(super) client_api_version: c_ulong,
    /// Owning loader handle; dropped last so the pointers above stay valid.
    #[allow(dead_code)]
    _library: libloading::Library,
}

impl RenderApi {
    /// Load the DLL (already mapped by the engine's own `ffi::Api`; this only
    /// bumps the module refcount) and resolve the render symbols. Failures
    /// name the exact symbol.
    pub(super) fn load(path: &Path) -> Result<Self, EngineError> {
        // SAFETY: `Library::new` just maps the DLL image; every symbol is
        // signature-checked against the vendored render.h below.
        let library = unsafe { libloading::Library::new(path) }.map_err(|load_error| {
            EngineError::Load { path: path.to_path_buf(), message: load_error.to_string() }
        })?;
        macro_rules! resolve {
            ($name:literal, $type:ty) => {
                *unsafe { library.get::<$type>(concat!($name, "\0").as_bytes()) }.map_err(
                    |symbol_error| EngineError::Symbol {
                        name: $name.to_string(),
                        message: symbol_error.to_string(),
                    },
                )?
            };
        }
        let client_api_version_fn: unsafe extern "C" fn() -> c_ulong = resolve!(
            "mpv_client_api_version",
            unsafe extern "C" fn() -> c_ulong
        );
        // SAFETY: plain extern getter, no preconditions.
        let client_api_version = unsafe { client_api_version_fn() };
        Ok(RenderApi {
            create: resolve!(
                "mpv_render_context_create",
                unsafe extern "C" fn(
                    *mut *mut MpvRenderContext,
                    *mut ffi::MpvHandle,
                    *mut MpvRenderParam,
                ) -> c_int
            ),
            set_update_callback: resolve!(
                "mpv_render_context_set_update_callback",
                unsafe extern "C" fn(
                    *mut MpvRenderContext,
                    Option<MpvRenderUpdateFn>,
                    *mut c_void
                )
            ),
            update: resolve!(
                "mpv_render_context_update",
                unsafe extern "C" fn(*mut MpvRenderContext) -> u64
            ),
            render: resolve!(
                "mpv_render_context_render",
                unsafe extern "C" fn(*mut MpvRenderContext, *mut MpvRenderParam) -> c_int
            ),
            report_swap: resolve!(
                "mpv_render_context_report_swap",
                unsafe extern "C" fn(*mut MpvRenderContext)
            ),
            free: resolve!(
                "mpv_render_context_free",
                unsafe extern "C" fn(*mut MpvRenderContext)
            ),
            error_string: resolve!(
                "mpv_error_string",
                unsafe extern "C" fn(c_int) -> *const c_char
            ),
            client_api_version,
            _library: library,
        })
    }
}

pub(super) fn error_message(api: &RenderApi, code: c_int) -> String {
    // SAFETY: plain extern getter; the returned string is static.
    let pointer = unsafe { (api.error_string)(code) };
    if pointer.is_null() {
        return format!("unknown error {code}");
    }
    unsafe { CStr::from_ptr(pointer) }.to_string_lossy().into_owned()
}
