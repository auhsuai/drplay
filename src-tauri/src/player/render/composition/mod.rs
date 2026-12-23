//! D3D11 + DirectComposition presentation side of the S3 composition bridge
//! (VIDEO-RENDER-ARCHITECTURE-ADR.md, slices S3/S4).
//!
//! Ownership (spec §48): every object here is created, used and destroyed on
//! the RENDER THREAD only — D3D11 device/context, the render-thread
//! DirectComposition device/visual/transform/surface and (in windowed mode)
//! its own target/root, and (via the pipeline in render/mod.rs) the interop
//! device and registration. The Tauri thread never touches any of it; it only
//! writes rect/visibility requests.
//!
//! S2 hosted mode (main window while `composition_host` is active): this
//! module still creates its own DComp device and `video_visual` on the render
//! thread, but creates NO target/root. The visual is inserted under the UI
//! host's `slide_parent` below `webview_visual` by a marshaled UI-thread
//! operation (`composition_host::attach_video_visual`) and removed the same
//! way on drop (`HostedVideoVisual`); the UI device commits the tree shape and
//! this module's device commits the visual's transform/offset/content. PiP,
//! `DRPLAY_WEBVIEW_HOST=windowed`, and host-setup-failure keep the old
//! own-target path (and legacy OpenGL interop also supports hosted mode).
//!
//! Geometry model (documented because it is the part easiest to get wrong):
//! - The frontend rect is PHYSICAL pixels relative to the window's client area.
//! - DirectComposition speaks DIPs: `dip = physical / (GetDpiForWindow / 96)`.
//!   No rounding: DComp takes float offsets/scales and rounding would quantize
//!   every rect to whole DIPs (visible jitter while dragging on a scaled monitor).
//! - DirectComposition maps surface content 1 pixel = 1 DIP, so the visual is
//!   also SCALED by `1 / scale` to display the physical-pixel content at the
//!   right physical size.
//! - mpv renders into the GL FBO top-down (row 0 = TOP, matching D3D/DComp),
//!   so NO vertical flip is applied. The visual offset is the rect origin
//!   scaled to DIP:
//!
//!   ```text
//!   offset_dip = (x / scale, y / scale)
//!   displayed rect = [x/s, x/s + w/s] x [y/s, y/s + h/s]
//!   ```
//!
//!   A 640x360 video at rect (100,50) with scale 1.0 therefore has the visual
//!   offset (100, 50) — the top of the rect — and displays upright.
//!
//! Pixel formats: GL_RGBA8 (memory R,G,B,A on little-endian) is paired with
//! DXGI_FORMAT_R8G8B8A8_UNORM for the interop texture and the DComp surface,
//! so no channel swizzle is needed anywhere. The two textures do NOT have
//! identical extents: DirectComposition hands back a ROW-ALIGNED surface
//! texture that is routinely taller than the interop texture (measured here:
//! 1280x720 interop into a 1280x736 surface, 736 = 23 x 32), which is why
//! `present` copies the intersected region with `CopySubresourceRegion`
//! instead of a whole-texture `CopyResource`. Alpha mode is
//! DXGI_ALPHA_MODE_IGNORE (the video occupies its rect opaquely; the WebView2
//! layer composites ABOVE this visual, so the visual itself needs no alpha).

mod draw;
mod geometry;
mod layout;
mod swapchain;

#[allow(unused_imports)]
pub(crate) use draw::{Composition, CompositionError, NativeDevice};
#[allow(unused_imports)]
pub(crate) use swapchain::{is_disjoint_stats_hr, FrameStatsOutcome};
#[allow(unused_imports)]
pub(crate) use layout::DIP_BASE_DPI;
#[allow(unused_imports)]
pub(crate) use layout::window_dpi_scale;
