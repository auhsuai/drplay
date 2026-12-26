# DrPlay video presentation code dump (read-only snapshot, 2026-12-23)

## File inventory (path | lines)
src-tauri/src/player/render/composition/mod.rs | 50
src-tauri/src/player/render/composition/draw.rs | 744
src-tauri/src/player/render/composition/geometry.rs | 123
src-tauri/src/player/render/composition/layout.rs | 21
src-tauri/src/player/render/interop.rs | 290
src-tauri/src/player/render/pipeline.rs | 135
src-tauri/src/player/render/surface.rs | 336
src-tauri/src/player/render/shared.rs | 141
src-tauri/src/player/render/api.rs | 147
src-tauri/src/player/render/mod.rs | 76
src-tauri/src/player/render/thread/present.rs | 969
src-tauri/src/player/render/thread/loop.rs | 196
src-tauri/src/player/render/thread/requests.rs | 63
src-tauri/src/player/render/gl.rs | 385
src-tauri/src/player/surface.rs | 377
src-tauri/src/player/pacing.rs | 570
src-tauri/src/player/options.rs | 261
src-tauri/src/player/stats.rs | 336
src-tauri/src/player/mod.rs | 49
src-tauri/src/video_host.rs | 305
src-tauri/src/lib.rs | 526
src-tauri/src/memory.rs | 237
src-tauri/src/pip_window.rs | 52
src-tauri/src/pip_window_aspect.rs | 52
src-tauri/src/webview_keys.rs | 328
scripts/fetch-mpv.mjs | 582
src/ui/NowPlaying/hooks/useVideoSurfaceGeometry.ts | 223
src/ui/NowPlayingOverlay.tsx | 247
src/ui/NowPlaying/NowPlayingView.tsx | 192
src/ui/NowPlaying/components/VideoSurface.tsx | 236
src/ui/NowPlaying/components/videoHostHole.ts | 33
src/lib/videoHost.ts | 246
src/lib/pipWindow.ts | 29
src/ui/PipWindowView.tsx | 421
src/ui/PipWindow/usePipViewLifecycle.ts | 16
src/ui/PipWindow/usePipWindowBridge.ts | 346
src-tauri/tauri.conf.json | 49
src-tauri/Cargo.toml | 177


================================================================
FILE: src-tauri/src/player/render/composition/mod.rs (50 lines)
================================================================
   1: //! D3D11 + DirectComposition presentation side of the S3 composition bridge
   2: //! (VIDEO-RENDER-ARCHITECTURE-ADR.md, slices S3/S4).
   3: //!
   4: //! Ownership (spec Â§48): every object here is created, used and destroyed on
   5: //! the RENDER THREAD only â€” D3D11 device/context, the DirectComposition
   6: //! device/target/visual/transform/surface, and (via the pipeline in
   7: //! render/mod.rs) the interop device and registration. The Tauri thread never
   8: //! touches any of it; it only writes rect/visibility requests.
   9: //!
  10: //! Geometry model (documented because it is the part easiest to get wrong):
  11: //! - The frontend rect is PHYSICAL pixels relative to the window's client area.
  12: //! - DirectComposition speaks DIPs: `dip = physical / (GetDpiForWindow / 96)`.
  13: //!   No rounding: DComp takes float offsets/scales and rounding would quantize
  14: //!   every rect to whole DIPs (visible jitter while dragging on a scaled monitor).
  15: //! - DirectComposition maps surface content 1 pixel = 1 DIP, so the visual is
  16: //!   also SCALED by `1 / scale` to display the physical-pixel content at the
  17: //!   right physical size.
  18: //! - mpv renders into the GL FBO top-down (row 0 = TOP, matching D3D/DComp),
  19: //!   so NO vertical flip is applied. The visual offset is the rect origin
  20: //!   scaled to DIP:
  21: //!
  22: //!   ```text
  23: //!   offset_dip = (x / scale, y / scale)
  24: //!   displayed rect = [x/s, x/s + w/s] x [y/s, y/s + h/s]
  25: //!   ```
  26: //!
  27: //!   A 640x360 video at rect (100,50) with scale 1.0 therefore has the visual
  28: //!   offset (100, 50) â€” the top of the rect â€” and displays upright.
  29: //!
  30: //! Pixel formats: GL_RGBA8 (memory R,G,B,A on little-endian) is paired with
  31: //! DXGI_FORMAT_R8G8B8A8_UNORM for the interop texture and the DComp surface,
  32: //! so no channel swizzle is needed anywhere. The two textures do NOT have
  33: //! identical extents: DirectComposition hands back a ROW-ALIGNED surface
  34: //! texture that is routinely taller than the interop texture (measured here:
  35: //! 1280x720 interop into a 1280x736 surface, 736 = 23 x 32), which is why
  36: //! `present` copies the intersected region with `CopySubresourceRegion`
  37: //! instead of a whole-texture `CopyResource`. Alpha mode is
  38: //! DXGI_ALPHA_MODE_IGNORE (the video occupies its rect opaquely; the WebView2
  39: //! layer composites ABOVE this visual, so the visual itself needs no alpha).
  40: 
  41: mod draw;
  42: mod geometry;
  43: mod layout;
  44: 
  45: #[allow(unused_imports)]
  46: pub(crate) use draw::{Composition, CompositionError};
  47: #[allow(unused_imports)]
  48: pub(crate) use layout::DIP_BASE_DPI;
  49: #[allow(unused_imports)]
  50: pub(crate) use layout::window_dpi_scale;

================================================================
FILE: src-tauri/src/player/render/composition/draw.rs (744 lines)
================================================================
   1: //! D3D11 device and DirectComposition target/visual/surface creation,
   2: //! presentation and visibility handling.
   3: 
   4: use std::cell::Cell;
   5: use std::ffi::c_void;
   6: 
   7: use windows::core::{Interface, IUnknown};
   8: use windows::Win32::Foundation::{HMODULE, HWND, POINT, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
   9: use windows::Win32::Graphics::Direct3D::{
  10:     D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_10_1,
  11:     D3D_FEATURE_LEVEL_11_0,
  12: };
  13: use windows::Win32::Graphics::Direct3D11::{
  14:     D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX,
  15:     D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
  16: };
  17: use windows::Win32::Graphics::DirectComposition::{
  18:     DCompositionCreateDevice3, IDCompositionDesktopDevice, IDCompositionDevice2,
  19:     IDCompositionScaleTransform, IDCompositionSurface, IDCompositionTarget, IDCompositionVisual,
  20: };
  21: use windows::Win32::Graphics::Dxgi::Common::{
  22:     DXGI_ALPHA_MODE_IGNORE, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_SAMPLE_DESC,
  23: };
  24: use windows::Win32::Graphics::Dxgi::{IDXGIAdapter, IDXGIDevice};
  25: use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
  26: 
  27: use super::geometry::{convert_physical_to_dip, visual_offset_dip};
  28: use super::layout::window_dpi_scale;
  29: 
  30: /// Every failure path of the composition stack, with the exact step that
  31: /// failed. Nothing here falls back silently: an engine that cannot compose
  32: /// fails creation with this error.
  33: #[derive(Debug)]
  34: pub(crate) enum CompositionError {
  35:     /// COM could not be initialized on the render thread.
  36:     Com { detail: String },
  37:     /// One D3D11/DComp call failed; `detail` carries the HRESULT text.
  38:     Call { step: &'static str, detail: String },
  39: }
  40: 
  41: impl std::fmt::Display for CompositionError {
  42:     fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
  43:         match self {
  44:             CompositionError::Com { detail } => {
  45:                 write!(formatter, "libmpv composition: COM initialization failed: {detail}")
  46:             }
  47:             CompositionError::Call { step, detail } => {
  48:                 write!(formatter, "libmpv composition: {step} failed: {detail}")
  49:             }
  50:         }
  51:     }
  52: }
  53: 
  54: impl std::error::Error for CompositionError {}
  55: 
  56: fn call<T>(
  57:     step: &'static str,
  58:     result: windows::core::Result<T>,
  59: ) -> Result<T, CompositionError> {
  60:     result.map_err(|error| CompositionError::Call { step, detail: format!("{error}") })
  61: }
  62: 
  63: /// COM lifetime guard for the render thread. `CoInitializeEx` must run before
  64: /// the DirectComposition device is created. BOTH S_OK (fresh initialization)
  65: /// and S_FALSE (already initialized on this thread) increment the per-thread
  66: /// COM init count, so both must be paired with `CoUninitialize`; otherwise
  67: /// repeated retargets leak one count each. RPC_E_CHANGED_MODE did not
  68: /// initialize COM (another component owns a different apartment;
  69: /// DirectComposition does not require ours), so it must NOT be uninitialized.
  70: struct ComApartment {
  71:     uninitialize: bool,
  72: }
  73: 
  74: impl ComApartment {
  75:     fn acquire() -> Result<Self, CompositionError> {
  76:         // SAFETY: plain COM initializer; no reserved argument.
  77:         let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
  78:         if result == S_OK || result == S_FALSE {
  79:             return Ok(Self { uninitialize: true });
  80:         }
  81:         if result == RPC_E_CHANGED_MODE {
  82:             log::warn!(
  83:                 "[player] COM already initialized in a different apartment; DirectComposition does not require this thread's apartment"
  84:             );
  85:             return Ok(Self { uninitialize: false });
  86:         }
  87:         Err(CompositionError::Com { detail: format!("CoInitializeEx returned 0x{:08X}", result.0 as u32) })
  88:     }
  89: }
  90: 
  91: impl Drop for ComApartment {
  92:     fn drop(&mut self) {
  93:         if self.uninitialize {
  94:             // SAFETY: paired with the successful CoInitializeEx above, on the
  95:             // same (render) thread.
  96:             unsafe { CoUninitialize() };
  97:         }
  98:     }
  99: }
 100: 
 101: /// What `Composition::set_visible(true)` must do to the visual content.
 102: #[derive(Debug, Clone, Copy, PartialEq, Eq)]
 103: pub(super) enum ShowPlan {
 104:     /// The current surface holds drawn pixels: bind it and commit immediately.
 105:     BindNow,
 106:     /// The current surface is empty: never bind it before a real draw; defer the
 107:     /// `SetContent` to the next successful `present`.
 108:     DeferUntilDrawn,
 109: }
 110: 
 111: /// Pure state machine for whether the DComp visual is visible and which
 112: /// surface content may be bound. Kept GPU-free so the ordering rules are
 113: /// unit-tested without DirectComposition:
 114: /// - a fresh/retargeted/resized surface starts undrawn and must never be bound
 115: ///   empty (`set_visible(true)` defers the bind until the first real draw);
 116: /// - resizing while visible keeps the old surface bound and marks the
 117: ///   replacement pending;
 118: /// - hiding is immediate and clears any pending bind;
 119: /// - a failed bind/commit leaves the pending flag armed for the next present.
 120: pub(super) struct ContentState {
 121:     visible: Cell<bool>,
 122:     /// The current `surface` holds pixels from a completed copy.
 123:     surface_drawn: Cell<bool>,
 124:     /// `surface` must be bound after the next real draw+copy, not before.
 125:     pending_bind: Cell<bool>,
 126: }
 127: 
 128: impl ContentState {
 129:     pub(super) fn new() -> Self {
 130:         Self {
 131:             visible: Cell::new(false),
 132:             surface_drawn: Cell::new(false),
 133:             pending_bind: Cell::new(false),
 134:         }
 135:     }
 136: 
 137:     pub(super) fn visible(&self) -> bool {
 138:         self.visible.get()
 139:     }
 140: 
 141:     pub(super) fn pending_bind(&self) -> bool {
 142:         self.pending_bind.get()
 143:     }
 144: 
 145:     pub(super) fn plan_show(&self) -> ShowPlan {
 146:         if self.surface_drawn.get() {
 147:             ShowPlan::BindNow
 148:         } else {
 149:             ShowPlan::DeferUntilDrawn
 150:         }
 151:     }
 152: 
 153:     pub(super) fn on_shown_bound(&self) {
 154:         self.visible.set(true);
 155:         self.pending_bind.set(false);
 156:     }
 157: 
 158:     pub(super) fn on_shown_deferred(&self) {
 159:         self.visible.set(true);
 160:         self.pending_bind.set(true);
 161:     }
 162: 
 163:     pub(super) fn on_hidden(&self) {
 164:         self.visible.set(false);
 165:         self.pending_bind.set(false);
 166:     }
 167: 
 168:     /// A new empty surface replaced the current one. If visible, the OLD
 169:     /// surface stays bound until the replacement has drawn; if hidden, nothing
 170:     /// is bound and the next show must defer too.
 171:     pub(super) fn on_surface_recreated(&self) {
 172:         self.surface_drawn.set(false);
 173:         self.pending_bind.set(self.visible.get());
 174:     }
 175: 
 176:     /// A real frame copy + EndDraw completed into the current surface.
 177:     pub(super) fn on_drawn_and_copied(&self) {
 178:         self.surface_drawn.set(true);
 179:     }
 180: 
 181:     /// `SetContent(surface)` + `Commit` for the pending bind both succeeded.
 182:     pub(super) fn on_bind_committed(&self) {
 183:         self.pending_bind.set(false);
 184:     }
 185: }
 186: 
 187: /// The D3D11 device + DirectComposition target/visual/surface bound to the
 188: /// main window with `topmost = false` (video sits BELOW the WebView2 child,
 189: /// ADR "Candidate A"). Created, used and dropped on the render thread.
 190: pub(crate) struct Composition {
 191:     device: ID3D11Device,
 192:     context: ID3D11DeviceContext,
 193:     device2: IDCompositionDevice2,
 194:     /// The target must stay alive for the visual tree to remain bound.
 195:     _target: IDCompositionTarget,
 196:     visual: IDCompositionVisual,
 197:     scale_transform: IDCompositionScaleTransform,
 198:     surface: IDCompositionSurface,
 199:     /// Shared with the GL FBO texture via WGL_NV_DX_interop2. Replaced on
 200:     /// every size change (unregister -> GL realloc -> new texture -> register,
 201:     /// driven by the pipeline in render/mod.rs).
 202:     interop_texture: Option<ID3D11Texture2D>,
 203:     _com: ComApartment,
 204:     hwnd: HWND,
 205:     size: (u32, u32),
 206:     rect: (i32, i32, u32, u32),
 207:     dpi_scale: f32,
 208:     offset_dip: (f32, f32),
 209:     /// Visibility + deferred-bind state (see `ContentState`).
 210:     content: ContentState,
 211:     /// MIGRATION-ONLY latch for the empty-overlap warning in `present`: a
 212:     /// `Cell` because `present` takes `&self`. The two sizes are fixed for the
 213:     /// life of the texture pair, so a per-frame warning would be one line per
 214:     /// frame forever.
 215:     copy_overlap_empty_logged: Cell<bool>,
 216: }
 217: 
 218: impl Composition {
 219:     /// Create the whole stack: COM -> D3D11 device/context -> DXGI device ->
 220:     /// DComp device -> target(hwnd, topmost=FALSE) -> visual (with the
 221:     /// physical->DIP scale transform) -> opaque surface. Starts hidden (no
 222:     /// content) â€” the frontend
 223:     /// decides visibility.
 224:     pub(crate) fn create(hwnd: usize, width: u32, height: u32) -> Result<Self, CompositionError> {
 225:         let com = ComApartment::acquire()?;
 226:         let hwnd = HWND(hwnd as *mut c_void);
 227:         let levels =
 228:             [D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0];
 229:         let mut device: Option<ID3D11Device> = None;
 230:         let mut context: Option<ID3D11DeviceContext> = None;
 231:         // SAFETY: out-parameters are live locals; feature level array is a
 232:         // slice. BGRA support is requested (standard for composition stacks);
 233:         // the debug layer is deliberately NOT enabled (no debug runtime on end
 234:         // user machines).
 235:         call(
 236:             "D3D11CreateDevice",
 237:             unsafe {
 238:                 D3D11CreateDevice(
 239:                     None::<&IDXGIAdapter>,
 240:                     D3D_DRIVER_TYPE_HARDWARE,
 241:                     HMODULE(std::ptr::null_mut()),
 242:                     D3D11_CREATE_DEVICE_BGRA_SUPPORT,
 243:                     Some(&levels),
 244:                     D3D11_SDK_VERSION,
 245:                     Some(&mut device),
 246:                     None,
 247:                     Some(&mut context),
 248:                 )
 249:             },
 250:         )?;
 251:         let device = device.ok_or(CompositionError::Call {
 252:             step: "D3D11CreateDevice",
 253:             detail: "no ID3D11Device returned".to_string(),
 254:         })?;
 255:         let context = context.ok_or(CompositionError::Call {
 256:             step: "D3D11CreateDevice",
 257:             detail: "no immediate context returned".to_string(),
 258:         })?;
 259:         let dxgi: IDXGIDevice = call("ID3D11Device -> IDXGIDevice", device.cast())?;
 260:         let dxgi_unknown: IUnknown = call("IDXGIDevice -> IUnknown", dxgi.cast())?;
 261:         let dcomp: IDCompositionDesktopDevice =
 262:             call("DCompositionCreateDevice3", unsafe { DCompositionCreateDevice3(&dxgi_unknown) })?;
 263:         let device2: IDCompositionDevice2 =
 264:             call("desktop device -> IDCompositionDevice2", dcomp.cast())?;
 265:         // topmost = FALSE is load-bearing (ADR Candidate A / spike evidence):
 266:         // the visual tree renders BELOW the WebView2 child window.
 267:         let target = call("CreateTargetForHwnd", unsafe { dcomp.CreateTargetForHwnd(hwnd, false) })?;
 268:         let visual2 = call("CreateVisual", unsafe { device2.CreateVisual() })?;
 269:         let visual: IDCompositionVisual = call("visual -> IDCompositionVisual", visual2.cast())?;
 270:         call("visual SetRoot", unsafe { target.SetRoot(&visual) })?;
 271:         let scale_transform = call("CreateScaleTransform", unsafe { device2.CreateScaleTransform() })?;
 272:         // Physical->DIP content scale (no flip: the FBO is top-down); the
 273:         // center defaults to the content origin, set explicitly so the
 274:         // derivation in the module docs is pinned rather than assumed.
 275:         for (step, result) in [
 276:             ("SetScaleX2", unsafe { scale_transform.SetScaleX2(1.0) }),
 277:             ("SetScaleY2", unsafe { scale_transform.SetScaleY2(1.0) }),
 278:             ("SetCenterX2", unsafe { scale_transform.SetCenterX2(0.0) }),
 279:             ("SetCenterY2", unsafe { scale_transform.SetCenterY2(0.0) }),
 280:         ] {
 281:             call(step, result)?;
 282:         }
 283:         call("visual SetTransform", unsafe { visual.SetTransform(&scale_transform) })?;
 284:         let surface = call(
 285:             "CreateSurface",
 286:             unsafe {
 287:                 device2.CreateSurface(
 288:                     width,
 289:                     height,
 290:                     DXGI_FORMAT_R8G8B8A8_UNORM,
 291:                     DXGI_ALPHA_MODE_IGNORE,
 292:                 )
 293:             },
 294:         )?;
 295:         call("SetContent(null)", unsafe { visual.SetContent(None::<&IUnknown>) })?;
 296:         call("Commit", unsafe { device2.Commit() })?;
 297:         Ok(Self {
 298:             device,
 299:             context,
 300:             device2,
 301:             _target: target,
 302:             visual,
 303:             scale_transform,
 304:             surface,
 305:             interop_texture: None,
 306:             _com: com,
 307:             hwnd,
 308:             size: (width, height),
 309:             rect: (0, 0, 0, 0),
 310:             dpi_scale: window_dpi_scale(hwnd),
 311:             offset_dip: (0.0, 0.0),
 312:             content: ContentState::new(),
 313:             copy_overlap_empty_logged: Cell::new(false),
 314:         })
 315:     }
 316: 
 317:     /// Raw `ID3D11Device*` for `wglDXOpenDeviceNV`.
 318:     pub(crate) fn device_raw(&self) -> *mut c_void {
 319:         self.device.as_raw()
 320:     }
 321: 
 322:     /// Create the D3D11 texture the GL FBO texture is registered against
 323:     /// (D3D11_USAGE_DEFAULT is the one usage WGL_NV_DX_interop allows).
 324:     pub(crate) fn create_d3d_texture(
 325:         &self,
 326:         width: u32,
 327:         height: u32,
 328:     ) -> Result<ID3D11Texture2D, CompositionError> {
 329:         let description = D3D11_TEXTURE2D_DESC {
 330:             Width: width,
 331:             Height: height,
 332:             MipLevels: 1,
 333:             ArraySize: 1,
 334:             Format: DXGI_FORMAT_R8G8B8A8_UNORM,
 335:             SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
 336:             Usage: D3D11_USAGE_DEFAULT,
 337:             BindFlags: 0,
 338:             CPUAccessFlags: 0,
 339:             MiscFlags: 0,
 340:         };
 341:         let mut texture: Option<ID3D11Texture2D> = None;
 342:         call(
 343:             "CreateTexture2D",
 344:             // SAFETY: description is a live local; the out-parameter is owned here.
 345:             unsafe { self.device.CreateTexture2D(&description, None, Some(&mut texture)) },
 346:         )?;
 347:         texture.ok_or(CompositionError::Call {
 348:             step: "CreateTexture2D",
 349:             detail: "no ID3D11Texture2D returned".to_string(),
 350:         })
 351:     }
 352: 
 353:     /// (Re)create the interop texture for a size change. The old texture is
 354:     /// released here; the caller MUST have unregistered the interop object
 355:     /// first (the pipeline in render/mod.rs owns that order).
 356:     pub(crate) fn replace_interop_texture(
 357:         &mut self,
 358:         width: u32,
 359:         height: u32,
 360:     ) -> Result<(), CompositionError> {
 361:         let texture = self.create_d3d_texture(width, height)?;
 362:         self.interop_texture = Some(texture);
 363:         Ok(())
 364:     }
 365: 
 366:     /// Raw `ID3D11Texture2D*` of the current interop texture (registered with
 367:     /// the GL texture by the pipeline).
 368:     pub(crate) fn interop_texture_raw(&self) -> *mut c_void {
 369:         self.interop_texture.as_ref().map(Interface::as_raw).unwrap_or(std::ptr::null_mut())
 370:     }
 371: 
 372:     /// BeginDraw -> CopySubresourceRegion(interop texture -> surface texture)
 373:     /// -> EndDraw -> Commit. Only the region the two textures share is
 374:     /// copied (why that is not a plain `CopyResource` is spelled out at the
 375:     /// call).
 376:     pub(crate) fn present(&self) -> Result<(), CompositionError> {
 377:         let Some(source) = self.interop_texture.as_ref() else {
 378:             return Err(CompositionError::Call {
 379:                 step: "present",
 380:                 detail: "no interop texture".to_string(),
 381:             });
 382:         };
 383:         let mut update_offset = POINT { x: 0, y: 0 };
 384:         let update_texture: ID3D11Texture2D = call(
 385:             "BeginDraw",
 386:             // SAFETY: None = full-surface update; update_offset is a live local.
 387:             unsafe { self.surface.BeginDraw(None, &mut update_offset) },
 388:         )?;
 389:         // CopySubresourceRegion has no failure return; a removed device
 390:         // surfaces at EndDraw/Commit below.
 391:         //
 392:         // WHY A REGION AND NOT `CopyResource`: CopyResource requires
 393:         // IDENTICAL dimensions and identical formats. DirectComposition
 394:         // hands back a row-aligned surface texture, so the destination is
 395:         // routinely TALLER than the interop texture drawn from â€” measured
 396:         // on this machine as a 1280x720 interop texture into a 1280x736
 397:         // surface texture (736 = 23 x 32, the alignment DComp applies).
 398:         // With mismatched extents CopyResource is undefined behaviour, and
 399:         // the debug layer is deliberately not enabled, so the driver
 400:         // silently produces an ALL-ZERO surface: video on screen is black
 401:         // while every source-side readback is perfect. Do not "simplify"
 402:         // this back into CopyResource.
 403:         //
 404:         // The region comes from the two live descriptors rather than from
 405:         // hardcoded numbers, so it stays correct whether the destination
 406:         // is taller, the same size, or smaller â€” a mismatch cannot creep
 407:         // back in when DirectComposition changes its alignment.
 408:         let mut source_description = D3D11_TEXTURE2D_DESC::default();
 409:         // SAFETY: `source_description` is a live local and GetDesc only
 410:         // writes the struct through this pointer.
 411:         unsafe { source.GetDesc(&mut source_description) };
 412:         let mut destination_description = D3D11_TEXTURE2D_DESC::default();
 413:         // SAFETY: `update_texture` is the live BeginDraw result and
 414:         // `destination_description` is a live local.
 415:         unsafe { update_texture.GetDesc(&mut destination_description) };
 416:         // The top-left region both textures actually have. An empty
 417:         // intersection is NOT handed to D3D: `right == left` /
 418:         // `bottom == top` is not a box the runtime accepts.
 419:         //
 420:         // HONOR `update_offset`: DComp's BeginDraw contract (Microsoft Learn,
 421:         // IDCompositionSurface::BeginDraw remarks) says the retrieved offset is
 422:         // not necessarily the update rectangle's top-left and "the application
 423:         // must transform its rendering primitives to draw within a rectangle of
 424:         // the same width and height as the input rectangle, but at the given
 425:         // offset". Atlas packing can therefore hand back a non-zero offset;
 426:         // copying to (0,0) would misplace (or clip away) the frame on small
 427:         // surfaces.
 428:         let offset_x = update_offset.x.max(0) as u32;
 429:         let offset_y = update_offset.y.max(0) as u32;
 430:         let width = source_description
 431:             .Width
 432:             .min(destination_description.Width.saturating_sub(offset_x));
 433:         let height = source_description
 434:             .Height
 435:             .min(destination_description.Height.saturating_sub(offset_y));
 436:         let copied = width > 0 && height > 0;
 437:         if !copied {
 438:             if !self.copy_overlap_empty_logged.get() {
 439:                 self.copy_overlap_empty_logged.set(true);
 440:                 log::warn!(
 441:                      "[player] interop/surface overlap is empty; skipping the frame copy \
 442:                      (interop {}x{}, surface {}x{}, offset {},{})",
 443: 
 444:                     source_description.Width,
 445:                     source_description.Height,
 446:                     destination_description.Width,
 447:                     destination_description.Height,
 448:                     offset_x,
 449:                     offset_y,
 450:                 );
 451:             }
 452:         } else {
 453:             // Rows past the source height are left untouched: they are
 454:             // outside the surface's logical size, nothing reads them back,
 455:             // and DXGI_ALPHA_MODE_IGNORE means they cannot interact with
 456:             // the video rows above.
 457:             let region = D3D11_BOX {
 458:                 left: 0,
 459:                 top: 0,
 460:                 front: 0,
 461:                 right: width,
 462:                 bottom: height,
 463:                 back: 1,
 464:             };
 465:             // SAFETY: both textures are live ID3D11 textures owned by this
 466:             // render thread with the same format; the box is non-empty and
 467:             // inside both extents; the destination (offset_x, offset_y) plus
 468:             // the box size is inside the update texture by the min() above (the
 469:             // offset comes from DComp and is honored as its contract requires);
 470:             // subresource 0 is the whole texture of each (MipLevels = 1,
 471:             // ArraySize = 1); `region` is a live local borrowed for the
 472:             // duration of the call.
 473:             unsafe {
 474:                 self.context.CopySubresourceRegion(
 475:                     &update_texture,
 476:                     0,
 477:                     offset_x,
 478:                     offset_y,
 479:                     0,
 480:                     source,
 481:                     0,
 482:                     Some(&region as *const D3D11_BOX),
 483:                 )
 484:             };
 485:         }
 486:         call("EndDraw", unsafe { self.surface.EndDraw() })?;
 487:         // Only a real copy makes the surface drawable content: an empty-overlap
 488:         // frame must not mark it drawn or bind it.
 489:         if copied {
 490:             self.content.on_drawn_and_copied();
 491:         }
 492:         // Deferred content swap: after a resize the visual still points at the
 493:         // previous surface (holding the last real frame), and a fresh/retargeted
 494:         // surface has nothing bound at all. Bind the replacement only after this
 495:         // real draw+copy completed â€” binding an EMPTY surface + Commit before any
 496:         // present is what produced the transparent/black flash.
 497:         let bind_pending = copied && self.content.pending_bind();
 498:         if bind_pending {
 499:             call("SetContent(surface after present)", unsafe {
 500:                 self.visual.SetContent(&self.surface)
 501:             })?;
 502:         }
 503:         call("Commit", unsafe { self.device2.Commit() })?;
 504:         // Cleared only after Commit succeeds: a failed swap must be retried by
 505:         // the next present instead of leaving the visual unbound forever.
 506:         if bind_pending {
 507:             self.content.on_bind_committed();
 508:         }
 509:         Ok(())
 510:     }
 511: 
 512:     /// Apply a client-area rect (physical px). Size changes recreate the DComp
 513:     /// surface (a regular IDCompositionSurface cannot be resized); every call
 514:     /// re-applies the DIP scale + offsets and commits.
 515:     pub(crate) fn set_rect(
 516:         &mut self,
 517:         x: i32,
 518:         y: i32,
 519:         w: u32,
 520:         h: u32,
 521:     ) -> Result<(), CompositionError> {
 522:         self.rect = (x, y, w, h);
 523:         if w == 0 || h == 0 {
 524:             // Collapsed rect (minimized window / pre-layout read): keep the
 525:             // surface as-is; the pipeline skips presenting until a real size
 526:             // returns.
 527:             return Ok(());
 528:         }
 529:         if (w, h) != self.size {
 530:             self.recreate_surface(w, h)?;
 531:         }
 532:         self.dpi_scale = window_dpi_scale(self.hwnd);
 533:         let scale = self.dpi_scale;
 534:         let inverse = 1.0 / scale;
 535:         let (offset_x, offset_y) = visual_offset_dip(x, y, scale);
 536:         for (step, result) in [
 537:             ("SetScaleX2", unsafe { self.scale_transform.SetScaleX2(inverse) }),
 538:             ("SetScaleY2", unsafe { self.scale_transform.SetScaleY2(inverse) }),
 539:             ("SetOffsetX2", unsafe { self.visual.SetOffsetX2(offset_x) }),
 540:             ("SetOffsetY2", unsafe { self.visual.SetOffsetY2(offset_y) }),
 541:         ] {
 542:             call(step, result)?;
 543:         }
 544:         call("Commit", unsafe { self.device2.Commit() })?;
 545:         self.offset_dip = (offset_x, offset_y);
 546:         Ok(())
 547:     }
 548: 
 549:     /// Show/hide the content (`SetContent(surface | NULL)`). Showing a surface
 550:     /// that has never drawn (fresh, retargeted, resized) defers the bind to
 551:     /// `present` after its first real draw instead of binding an empty surface.
 552:     pub(crate) fn set_visible(&mut self, visible: bool) -> Result<(), CompositionError> {
 553:         if visible == self.content.visible() {
 554:             return Ok(());
 555:         }
 556:         if visible {
 557:             match self.content.plan_show() {
 558:                 ShowPlan::BindNow => {
 559:                     call("SetContent(surface)", unsafe {
 560:                         self.visual.SetContent(&self.surface)
 561:                     })?;
 562:                     call("Commit", unsafe { self.device2.Commit() })?;
 563:                     self.content.on_shown_bound();
 564:                 }
 565:                 ShowPlan::DeferUntilDrawn => {
 566:                     // No drawn pixels yet: leave the visual content as-is and
 567:                     // let the next successful present bind it atomically.
 568:                     self.content.on_shown_deferred();
 569:                     log::info!(
 570:                         "[player] composition content visible=true (deferred until first frame draw)"
 571:                     );
 572:                     return Ok(());
 573:                 }
 574:             }
 575:         } else {
 576:             call("SetContent(null)", unsafe {
 577:                 self.visual.SetContent(None::<&IUnknown>)
 578:             })?;
 579:             call("Commit", unsafe { self.device2.Commit() })?;
 580:             self.content.on_hidden();
 581:         }
 582:         log::info!("[player] composition content visible={visible}");
 583:         Ok(())
 584:     }
 585: 
 586:     fn recreate_surface(&mut self, width: u32, height: u32) -> Result<(), CompositionError> {
 587:         let surface = call(
 588:             "CreateSurface(resize)",
 589:             unsafe {
 590:                 self.device2.CreateSurface(
 591:                     width,
 592:                     height,
 593:                     DXGI_FORMAT_R8G8B8A8_UNORM,
 594:                     DXGI_ALPHA_MODE_IGNORE,
 595:                 )
 596:             },
 597:         )?;
 598:         // Deliberately NOT `SetContent(new)+Commit` here: the new surface is
 599:         // still EMPTY, and binding it now would blank the video for at least
 600:         // one composition frame (the transparent/black flash seen at small
 601:         // sizes during drags). While visible the old surface stays bound and
 602:         // `present` binds the replacement after its first draw; while hidden
 603:         // nothing is bound and the next show defers too.
 604:         self.content.on_surface_recreated();
 605:         self.surface = surface;
 606:         self.size = (width, height);
 607:         log::info!("[player] composition surface recreated {width}x{height}");
 608:         Ok(())
 609:     }
 610: 
 611:     /// Frame the frontend asked for (physical px; zero size = collapsed).
 612:     pub(crate) fn rect(&self) -> (i32, i32, u32, u32) {
 613:         self.rect
 614:     }
 615: 
 616:     /// Surface size currently allocated (physical px).
 617:     pub(crate) fn size(&self) -> (u32, u32) {
 618:         self.size
 619:     }
 620: 
 621:     pub(crate) fn visible(&self) -> bool {
 622:         self.content.visible()
 623:     }
 624: 
 625:     /// The HWND this composition target is bound to (raw Win32 handle).
 626:     pub(crate) fn hwnd(&self) -> HWND {
 627:         self.hwnd
 628:     }
 629: 
 630:     pub(crate) fn dpi_scale(&self) -> f32 {
 631:         self.dpi_scale
 632:     }
 633: 
 634:     #[allow(dead_code)] // read-only diagnostic accessor (S3 tests / diagnostics)
 635:     pub(crate) fn offset_dip(&self) -> (f32, f32) {
 636:         self.offset_dip
 637:     }
 638: 
 639:     /// The logical visual rect in DIP (what the scale display actually
 640:     /// occupies): `(x, y, w, h) / scale`.
 641:     pub(crate) fn visual_rect_dip(&self) -> (f32, f32, f32, f32) {
 642:         let (x, y, w, h) = self.rect;
 643:         let scale = self.dpi_scale;
 644:         (
 645:             convert_physical_to_dip(x as f32, scale),
 646:             convert_physical_to_dip(y as f32, scale),
 647:             convert_physical_to_dip(w as f32, scale),
 648:             convert_physical_to_dip(h as f32, scale),
 649:         )
 650:     }
 651: }
 652: 
 653: #[cfg(test)]
 654: mod content_state_tests {
 655:     use super::{ContentState, ShowPlan};
 656: 
 657:     #[test]
 658:     fn visible_before_first_draw_defers_binding_until_a_real_draw() {
 659:         let state = ContentState::new();
 660:         assert!(!state.visible());
 661:         assert!(!state.pending_bind());
 662: 
 663:         assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
 664:         state.on_shown_deferred();
 665:         assert!(state.visible());
 666:         assert!(
 667:             state.pending_bind(),
 668:             "showing an empty surface must leave the bind pending, never bind it"
 669:         );
 670: 
 671:         state.on_drawn_and_copied();
 672:         assert!(state.pending_bind(), "the first real draw binds the deferred surface");
 673:         state.on_bind_committed();
 674:         assert!(!state.pending_bind());
 675: 
 676:         state.on_hidden();
 677:         assert!(!state.visible());
 678:         assert!(!state.pending_bind());
 679:         assert_eq!(state.plan_show(), ShowPlan::BindNow);
 680:         state.on_shown_bound();
 681:         assert!(state.visible());
 682:         assert!(!state.pending_bind());
 683:     }
 684: 
 685:     #[test]
 686:     fn resize_while_visible_keeps_the_new_surface_pending_until_drawn() {
 687:         let state = ContentState::new();
 688:         state.on_shown_deferred();
 689:         state.on_drawn_and_copied();
 690:         state.on_bind_committed();
 691: 
 692:         state.on_surface_recreated();
 693:         assert!(state.visible());
 694:         assert!(state.pending_bind());
 695:         assert_eq!(
 696:             state.plan_show(),
 697:             ShowPlan::DeferUntilDrawn,
 698:             "the replacement surface is empty until its first draw"
 699:         );
 700:         state.on_drawn_and_copied();
 701:         state.on_bind_committed();
 702:         assert!(!state.pending_bind());
 703:     }
 704: 
 705:     #[test]
 706:     fn retarget_fresh_surface_visible_before_draw_never_binds() {
 707:         let state = ContentState::new();
 708:         assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
 709:         state.on_shown_deferred();
 710:         assert!(state.visible());
 711:         assert!(state.pending_bind());
 712:     }
 713: 
 714:     #[test]
 715:     fn resize_while_hidden_does_not_arm_a_pending_bind() {
 716:         let state = ContentState::new();
 717:         state.on_shown_deferred();
 718:         state.on_drawn_and_copied();
 719:         state.on_bind_committed();
 720:         state.on_hidden();
 721: 
 722:         state.on_surface_recreated();
 723:         assert!(!state.visible());
 724:         assert!(!state.pending_bind());
 725:         assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
 726:     }
 727: 
 728:     #[test]
 729:     fn failed_bind_or_show_does_not_wedge_or_claim_success() {
 730:         let state = ContentState::new();
 731:         // A failed `set_visible` commit leaves the surface hidden, so a retry still works.
 732:         assert_eq!(state.plan_show(), ShowPlan::DeferUntilDrawn);
 733:         assert!(!state.visible());
 734: 
 735:         state.on_shown_deferred();
 736:         state.on_drawn_and_copied();
 737:         assert!(state.pending_bind());
 738:         // Bind fails: `on_bind_committed` is not called, so the pending bind stays armed.
 739:         assert!(state.pending_bind());
 740:         state.on_bind_committed();
 741:         assert!(!state.pending_bind());
 742:         assert!(state.visible());
 743:     }
 744: }

================================================================
FILE: src-tauri/src/player/render/composition/geometry.rs (123 lines)
================================================================
   1: //! Physical-pixel to DIP geometry for the S3 composition bridge
   2: //! (see `composition.rs` for the D3D11/DirectComposition side).
   3: //!
   4: //! Geometry model (documented because it is the part easiest to get wrong):
   5: //! - The frontend rect is PHYSICAL pixels relative to the window's client area.
   6: //! - DirectComposition speaks DIPs: `dip = physical / (window_dpi / 96)`.
   7: //!   No rounding: DComp takes float offsets/scales and rounding would quantize
   8: //!   every rect to whole DIPs (visible jitter while dragging on a scaled monitor).
   9: //! - DirectComposition maps surface content 1 pixel = 1 DIP, so the visual is
  10: //!   also SCALED by `1 / scale` to display the physical-pixel content at the
  11: //!   right physical size.
  12: //! - mpv renders into the GL FBO top-down (row 0 = TOP, matching D3D/DComp),
  13: //!   so NO vertical flip is applied. The visual offset is the rect origin
  14: //!   scaled to DIP:
  15: //!
  16: //!   ```text
  17: //!   offset_dip = (x / scale, y / scale)
  18: //!   displayed rect = [x/s, x/s + w/s] x [y/s, y/s + h/s]
  19: //!   ```
  20: //!
  21: //!   A 640x360 video at rect (100,50) with scale 1.0 therefore has the visual
  22: //!   offset (100, 50) â€” the top of the rect â€” and displays upright.
  23: 
  24: /// Convert a physical-pixel distance to DIP.
  25: ///
  26: /// Kept as a plain division with NO rounding on purpose: DirectComposition
  27: /// offsets/scales are floats, so rounding here would quantize every rect to
  28: /// whole DIPs (visible jitter while dragging on a scaled monitor). A broken
  29: /// (zero/negative/NaN) scale degrades to identity â€” the caller logs the
  30: /// invalid DPI â€” so no NaN ever reaches DComposition.
  31: pub(super) fn convert_physical_to_dip(physical: f32, scale: f32) -> f32 {
  32:     if scale.is_finite() && scale > 0.0 {
  33:         physical / scale
  34:     } else {
  35:         physical
  36:     }
  37: }
  38: 
  39: /// The visual offsets (DIP) that place the content so that the displayed
  40: /// rect is `(x, y, w, h)` (see the module docs for the derivation).
  41: pub(super) fn visual_offset_dip(x: i32, y: i32, scale: f32) -> (f32, f32) {
  42:     (
  43:         convert_physical_to_dip(x as f32, scale),
  44:         convert_physical_to_dip(y as f32, scale),
  45:     )
  46: }
  47: 
  48: #[cfg(test)]
  49: mod tests {
  50:     use super::*;
  51: 
  52:     const EPSILON: f32 = 1e-4;
  53: 
  54:     fn assert_close(actual: f32, expected: f32) {
  55:         assert!(
  56:             (actual - expected).abs() < EPSILON,
  57:             "expected {expected}, got {actual}"
  58:         );
  59:     }
  60: 
  61:     /// S3-1: the four scales of the target matrix (100% / 125% / 150% / 200%).
  62:     #[test]
  63:     fn physical_to_dip_covers_the_target_scales() {
  64:         assert_close(convert_physical_to_dip(96.0, 1.0), 96.0);
  65:         assert_close(convert_physical_to_dip(125.0, 1.25), 100.0);
  66:         assert_close(convert_physical_to_dip(150.0, 1.5), 100.0);
  67:         assert_close(convert_physical_to_dip(200.0, 2.0), 100.0);
  68:         // No rounding: sub-DIP precision survives (jitter-free dragging).
  69:         assert_close(convert_physical_to_dip(101.0, 2.0), 50.5);
  70:     }
  71: 
  72:     /// A non-positive/non-finite scale must not produce NaN/inf offsets: the
  73:     /// conversion degrades to identity (the caller logs the DPI failure).
  74:     #[test]
  75:     fn physical_to_dip_degrades_to_identity_for_a_broken_scale() {
  76:         assert_close(convert_physical_to_dip(123.0, 0.0), 123.0);
  77:         assert_close(convert_physical_to_dip(123.0, -1.0), 123.0);
  78:         assert_close(convert_physical_to_dip(123.0, f32::NAN), 123.0);
  79:     }
  80: 
  81:     /// S3-6: an offset rect on every scale (100% / 125% / 150% / 200%). With
  82:     /// no flip, the offset is exactly the rect origin in DIP.
  83:     #[test]
  84:     fn visual_offset_is_the_rect_origin_on_every_scale() {
  85:         assert_eq!(visual_offset_dip(100, 50, 1.0), (100.0, 50.0));
  86:         assert_close(visual_offset_dip(100, 50, 1.25).0, 80.0);
  87:         assert_close(visual_offset_dip(100, 50, 1.25).1, 40.0);
  88:         assert_close(visual_offset_dip(100, 50, 1.5).0, 66.66667);
  89:         assert_close(visual_offset_dip(100, 50, 1.5).1, 33.33333);
  90:         assert_close(visual_offset_dip(100, 50, 2.0).0, 50.0);
  91:         assert_close(visual_offset_dip(100, 50, 2.0).1, 25.0);
  92:     }
  93: 
  94:     /// A zero-size rect (collapsed player area) must not produce a NaN offset;
  95:     /// it maps to the rect origin and the pump skips presenting it.
  96:     #[test]
  97:     fn visual_offset_handles_a_zero_size_rect() {
  98:         assert_eq!(visual_offset_dip(10, 20, 1.0), (10.0, 20.0));
  99:         assert_close(visual_offset_dip(10, 20, 2.0).0, 5.0);
 100:         assert_close(visual_offset_dip(10, 20, 2.0).1, 10.0);
 101:     }
 102: 
 103:     /// The displayed rect is the physical rect / scale on every scale â€” this
 104:     /// is what S4's screenshots will compare against.
 105:     #[test]
 106:     fn the_displayed_rect_is_the_physical_rect_in_dip() {
 107:         for scale in [1.0_f32, 1.25, 1.5, 2.0] {
 108:             let (offset_x, offset_y) = visual_offset_dip(100, 50, scale);
 109:             let (x, y, w, h) = (
 110:                 convert_physical_to_dip(100.0, scale),
 111:                 convert_physical_to_dip(50.0, scale),
 112:                 convert_physical_to_dip(640.0, scale),
 113:                 convert_physical_to_dip(360.0, scale),
 114:             );
 115:             // No flip: the offset IS the rect origin and the content spans
 116:             // [offset, offset + (w, h)].
 117:             assert_close(offset_x, x);
 118:             assert_close(offset_y, y);
 119:             assert_close(offset_x + w, convert_physical_to_dip(740.0, scale));
 120:             assert_close(offset_y + h, convert_physical_to_dip(410.0, scale));
 121:         }
 122:     }
 123: }

================================================================
FILE: src-tauri/src/player/render/composition/layout.rs (21 lines)
================================================================
   1: //! DIP layout model of the composition bridge: base DPI and window DPI scale.
   2: 
   3: use windows::Win32::Foundation::HWND;
   4: use windows::Win32::UI::HiDpi::GetDpiForWindow;
   5: 
   6: /// The DIP base DPI every DirectComposition conversion is relative to
   7: /// (`GetDpiForWindow` returns 96 for a 100% monitor).
   8: pub(crate) const DIP_BASE_DPI: f32 = 96.0;
   9: 
  10: /// The DPI scale of `hwnd` (`GetDpiForWindow / 96`). A failed query (invalid
  11: /// window, pre-1607 OS) logs and assumes 100% instead of producing a NaN.
  12: pub(crate) fn window_dpi_scale(hwnd: HWND) -> f32 {
  13:     // SAFETY: plain user32 query on any handle value; an invalid handle
  14:     // returns 0 instead of failing.
  15:     let dpi = unsafe { GetDpiForWindow(hwnd) };
  16:     if dpi == 0 {
  17:         log::warn!("[player] GetDpiForWindow failed; assuming {DIP_BASE_DPI} DPI");
  18:         return 1.0;
  19:     }
  20:     dpi as f32 / DIP_BASE_DPI
  21: }

================================================================
FILE: src-tauri/src/player/render/interop.rs (290 lines)
================================================================
   1: //! WGL_NV_DX_interop2 bridge: the GL FBO texture and a D3D11 texture become
   2: //! one surface, so the video frame mpv rendered in OpenGL can be consumed by
   3: //! Direct3D without any CPU copy.
   4: //!
   5: //! Reference: Khronos `WGL_NV_DX_interop` / `WGL_NV_DX_interop2` specs
   6: //! (registry.khronos.org/OpenGL/extensions/NV/). The rules this module obeys:
   7: //! - All `wglDX*` entry points are extension functions: resolved through
   8: //!   `wglGetProcAddress` (opengl32 has no static export for them).
   9: //! - `wglDXOpenDeviceNV` links a D3D10/11 device to the CURRENT GL context;
  10: //!   everything here therefore runs on the render thread with the context
  11: //!   current.
  12: //! - The D3D resource must be created with `D3D11_USAGE_DEFAULT` (spec Table
  13: //!   `wgl.restrictions`); enforced by `Composition::create_d3d_texture`.
  14: //! - Lock/Unlock are the synchronization points (the spec's own sample loop
  15: //!   locks BEFORE GL renders and unlocks before Direct3D reads): "The
  16: //!   Lock/Unlock calls serve as synchronization points between OpenGL and
  17: //!   DirectX. They ensure that any rendering operations that affect the
  18: //!   resource on one driver are complete before the other driver takes
  19: //!   ownership of it." (WGL_NV_DX_interop, Issues 2, DISCUSSION.)
  20: //!   "Complete ... before the other driver takes ownership" is the operative
  21: //!   requirement, and the unlock alone does not deliver it: mpv's render call
  22: //!   only ENQUEUES the drawing commands and a `glFlush` only submits them
  23: //!   without waiting for their GPU completion. The conservative WGL usage
  24: //!   (and the Khronos forum guidance for reusing a WRITE_DISCARD resource)
  25: //!   requires a `glFinish` completion sync before `wglDXUnlockObjectsNV` hands
  26: //!   the resource over. The per-frame order here is therefore:
  27: //!   lock -> GL renders -> glFinish -> unlock -> Direct3D copies.
  28: //!   Without the completion sync the `CopySubresourceRegion` that follows the
  29: //!   unlock can race the still-executing GL writes and show a torn/partial
  30: //!   frame (or black screen), while every LATER readback of the same texture
  31: //!   looks correct.
  32: //! - `glFinish`, not `glFlush`: the flush only guarantees submission; the
  33: //!   finish guarantees the writes have actually completed before D3D owns the
  34: //!   texture. Its cost is measured and logged periodically by the render
  35: //!   thread so a regression is visible. See `GlContext::finish` (render/gl.rs)
  36: //!   and its call site in `RenderThreadState::pump_frames`
  37: //!   (render/thread/present.rs).
  38: //! - Access `WGL_ACCESS_READ_WRITE_NV`: GL renders into the texture (write)
  39: //!   and the FBO readback test may read it; READ_ONLY would make GL writes
  40: //!   undefined per the spec.
  41: //! - A missing extension/function is a typed `Unavailable` error naming
  42: //!   NV_DX_interop2 â€” the engine fails creation with it; there is no silent
  43: //!   fallback (a non-NVIDIA fallback is a Main Agent decision, see the S3
  44: //!   report).
  45: //!
  46: //! BOOLEAN returns: wglext.h declares the query calls as `BOOLEAN` (1 byte),
  47: //! so the function-pointer types below return `u8`, not `i32`.
  48: 
  49: use std::ffi::{c_void, CStr};
  50: use std::sync::Arc;
  51: 
  52: use windows_sys::Win32::Foundation::GetLastError;
  53: 
  54: use super::gl::{is_wgl_failure, wglGetProcAddress, GL_TEXTURE_2D};
  55: 
  56: /// `WGL_ACCESS_READ_WRITE_NV` (wglext.h): GL may read and write the resource
  57: /// while locked. GL writes it every frame (mpv renders into the FBO) and the
  58: /// readback path may read it.
  59: const WGL_ACCESS_READ_WRITE_NV: u32 = 0x0001;
  60: 
  61: /// Every failure mode of the interop bridge.
  62: #[derive(Debug)]
  63: pub(crate) enum InteropError {
  64:     /// NV_DX_interop2 (or the driver's `wglDX*` entry points) is not there.
  65:     /// Carries the exact symbol so a non-NVIDIA machine is diagnosable.
  66:     Unavailable { symbol: &'static str, detail: String },
  67:     /// A `wglDX*` call failed; `code` is the Win32 last-error value.
  68:     Call { step: &'static str, code: u32 },
  69: }
  70: 
  71: impl std::fmt::Display for InteropError {
  72:     fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
  73:         match self {
  74:             InteropError::Unavailable { symbol, detail } => write!(
  75:                 formatter,
  76:                 "NV_DX_interop2 unavailable (requires NVIDIA GPU): {symbol} could not be resolved ({detail})"
  77:             ),
  78:             InteropError::Call { step, code } => {
  79:                 write!(formatter, "libmpv interop: {step} failed (win32 error {code})")
  80:             }
  81:         }
  82:     }
  83: }
  84: 
  85: impl std::error::Error for InteropError {}
  86: 
  87: fn last_error() -> u32 {
  88:     // SAFETY: reading this thread's last-error value; no preconditions.
  89:     unsafe { GetLastError() }
  90: }
  91: 
  92: type PfnOpenDevice = unsafe extern "system" fn(*mut c_void) -> *mut c_void;
  93: type PfnCloseDevice = unsafe extern "system" fn(*mut c_void) -> u8;
  94: type PfnRegisterObject =
  95:     unsafe extern "system" fn(*mut c_void, *mut c_void, u32, u32, u32) -> *mut c_void;
  96: type PfnUnregisterObject = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u8;
  97: type PfnLockObjects = unsafe extern "system" fn(*mut c_void, i32, *const *mut c_void) -> u8;
  98: type PfnUnlockObjects = unsafe extern "system" fn(*mut c_void, i32, *const *mut c_void) -> u8;
  99: 
 100: /// The `wglDX*` entry points of the current GL context's driver. Resolved
 101: /// once per render thread (WGL function pointers are context-specific).
 102: pub(crate) struct InteropApi {
 103:     open_device: PfnOpenDevice,
 104:     close_device: PfnCloseDevice,
 105:     register_object: PfnRegisterObject,
 106:     unregister_object: PfnUnregisterObject,
 107:     lock_objects: PfnLockObjects,
 108:     unlock_objects: PfnUnlockObjects,
 109: }
 110: 
 111: impl InteropApi {
 112:     /// Resolve every `wglDX*` symbol through `wglGetProcAddress`; the first
 113:     /// missing one is a typed `Unavailable` error. Called with the GL context
 114:     /// current (render thread).
 115:     pub(crate) fn load() -> Result<Arc<Self>, InteropError> {
 116:         fn load<T: Copy>(name: &'static CStr) -> Result<T, InteropError> {
 117:             // SAFETY: the GL context is current on this thread (render thread
 118:             // invariant); NUL-terminated name; wglGetProcAddress has no other
 119:             // preconditions.
 120:             let proc = unsafe { wglGetProcAddress(name.as_ptr()) };
 121:             if is_wgl_failure(proc) {
 122:                 return Err(InteropError::Unavailable {
 123:                     symbol: name.to_str().unwrap_or("wglDX?"),
 124:                     detail: format!("wglGetProcAddress returned null (win32 error {})", last_error()),
 125:                 });
 126:             }
 127:             // SAFETY: the sentinel/NULL check above rejects every non-pointer
 128:             // return; T is the exact wglext.h signature of this entry point.
 129:             Ok(unsafe { std::mem::transmute_copy::<*const c_void, T>(&proc) })
 130:         }
 131:         Ok(Arc::new(Self {
 132:             open_device: load(c"wglDXOpenDeviceNV")?,
 133:             close_device: load(c"wglDXCloseDeviceNV")?,
 134:             register_object: load(c"wglDXRegisterObjectNV")?,
 135:             unregister_object: load(c"wglDXUnregisterObjectNV")?,
 136:             lock_objects: load(c"wglDXLockObjectsNV")?,
 137:             unlock_objects: load(c"wglDXUnlockObjectsNV")?,
 138:         }))
 139:     }
 140: }
 141: 
 142: /// An open interop device (one per D3D device). Closed on drop.
 143: pub(crate) struct InteropDevice {
 144:     api: Arc<InteropApi>,
 145:     handle: *mut c_void,
 146: }
 147: 
 148: impl InteropDevice {
 149:     /// `wglDXOpenDeviceNV`: link the GL context (current) with the D3D11
 150:     /// device. A NULL return is the non-NVIDIA / extension-missing case.
 151:     pub(crate) fn open(
 152:         api: Arc<InteropApi>,
 153:         d3d_device: *mut c_void,
 154:     ) -> Result<Self, InteropError> {
 155:         // SAFETY: d3d_device is the live ID3D11Device of the render thread's
 156:         // Composition; the GL context is current on this thread.
 157:         let handle = unsafe { (api.open_device)(d3d_device) };
 158:         if handle.is_null() {
 159:             return Err(InteropError::Unavailable {
 160:                 symbol: "wglDXOpenDeviceNV",
 161:                 detail: format!(
 162:                     "returned NULL (win32 error {}) â€” the D3D11 device could not be linked to the GL context",
 163:                     last_error()
 164:                 ),
 165:             });
 166:         }
 167:         Ok(Self { api, handle })
 168:     }
 169: 
 170:     /// `wglDXRegisterObjectNV`: bind the GL texture object to the D3D11
 171:     /// texture (same size and format by construction).
 172:     pub(crate) fn register(
 173:         &self,
 174:         gl_texture: u32,
 175:         d3d_texture: *mut c_void,
 176:     ) -> Result<InteropObject, InteropError> {
 177:         // SAFETY: both objects are live and both live on this (render) thread;
 178:         // GL_TEXTURE_2D is the registered type for ID3D11Texture2D.
 179:         let object = unsafe {
 180:             (self.api.register_object)(
 181:                 self.handle,
 182:                 d3d_texture,
 183:                 gl_texture,
 184:                 GL_TEXTURE_2D,
 185:                 WGL_ACCESS_READ_WRITE_NV,
 186:             )
 187:         };
 188:         if object.is_null() {
 189:             return Err(InteropError::Call {
 190:                 step: "wglDXRegisterObjectNV",
 191:                 code: last_error(),
 192:             });
 193:         }
 194:         Ok(InteropObject {
 195:             api: Arc::clone(&self.api),
 196:             device: self.handle,
 197:             object,
 198:             registered: true,
 199:         })
 200:     }
 201: }
 202: 
 203: impl Drop for InteropDevice {
 204:     fn drop(&mut self) {
 205:         // SAFETY: the handle came from wglDXOpenDeviceNV on this thread and is
 206:         // closed exactly once (Drop runs once).
 207:         let ok = unsafe { (self.api.close_device)(self.handle) };
 208:         if ok == 0 {
 209:             log::warn!(
 210:                 "[player] wglDXCloseDeviceNV failed (win32 error {})",
 211:                 last_error()
 212:             );
 213:         }
 214:     }
 215: }
 216: 
 217: /// One registered GL texture <-> D3D11 texture pair. `lock`/`unlock` bracket
 218: /// every GL access to the shared storage (mpv render, FBO readback).
 219: pub(crate) struct InteropObject {
 220:     api: Arc<InteropApi>,
 221:     device: *mut c_void,
 222:     object: *mut c_void,
 223:     registered: bool,
 224: }
 225: 
 226: impl InteropObject {
 227:     /// `wglDXLockObjectsNV`: GL takes ownership; D3D must not touch the
 228:     /// resource until `unlock`.
 229:     pub(crate) fn lock(&self) -> Result<(), InteropError> {
 230:         if !self.registered {
 231:             return Err(InteropError::Call { step: "lock (unregistered object)", code: 0 });
 232:         }
 233:         // SAFETY: device handle and object handle are live; the count-1 array
 234:         // borrows `self.object` for the duration of the call.
 235:         let ok = unsafe { (self.api.lock_objects)(self.device, 1, &self.object) };
 236:         if ok == 0 {
 237:             return Err(InteropError::Call { step: "wglDXLockObjectsNV", code: last_error() });
 238:         }
 239:         Ok(())
 240:     }
 241: 
 242:     /// `wglDXUnlockObjectsNV`: GL's rendering is complete (caller must have
 243:     /// issued `glFinish`) and D3D takes over.
 244:     ///
 245:     /// This is the hand-off point, but it does not itself wait for the GL
 246:     /// pipeline: the caller must have completed the GL writes before calling
 247:     /// it (`pump_frames` calls `GlContext::finish`, i.e. `glFinish`, between
 248:     /// mpv's render and here â€” see the module docs). Without that, the D3D
 249:     /// copy that follows can read the texture before the GL writes complete.
 250:     pub(crate) fn unlock(&self) -> Result<(), InteropError> {
 251:         if !self.registered {
 252:             return Err(InteropError::Call { step: "unlock (unregistered object)", code: 0 });
 253:         }
 254:         // SAFETY: as in `lock`, same live handles.
 255:         let ok = unsafe { (self.api.unlock_objects)(self.device, 1, &self.object) };
 256:         if ok == 0 {
 257:             return Err(InteropError::Call { step: "wglDXUnlockObjectsNV", code: last_error() });
 258:         }
 259:         Ok(())
 260:     }
 261: 
 262:     /// `wglDXUnregisterObjectNV`; idempotent (a second call is a no-op). Must
 263:     /// run BEFORE the GL texture storage is reallocated and before the D3D
 264:     /// texture is released.
 265:     pub(crate) fn unregister(&mut self) {
 266:         if !self.registered {
 267:             return;
 268:         }
 269:         // SAFETY: live device + object handles on this thread; the object is
 270:         // unregistered exactly once (registered flips below).
 271:         let ok = unsafe { (self.api.unregister_object)(self.device, self.object) };
 272:         self.registered = false;
 273:         if ok == 0 {
 274:             log::warn!(
 275:                 "[player] wglDXUnregisterObjectNV failed (win32 error {})",
 276:                 last_error()
 277:             );
 278:         }
 279:     }
 280: 
 281:     pub(crate) fn is_registered(&self) -> bool {
 282:         self.registered
 283:     }
 284: }
 285: 
 286: impl Drop for InteropObject {
 287:     fn drop(&mut self) {
 288:         self.unregister();
 289:     }
 290: }

================================================================
FILE: src-tauri/src/player/render/pipeline.rs (135 lines)
================================================================
   1: use super::composition::Composition;
   2: use super::gl::GlContext;
   3: use super::interop::{InteropApi, InteropDevice, InteropObject};
   4: 
   5: // ---------------------------------------------------------------------------
   6: // Public surface
   7: // ---------------------------------------------------------------------------
   8: 
   9: /// The S3 presentation pipeline: interop registration (GL texture <-> D3D11
  10: /// texture), the interop device and the D3D11/DirectComposition stack. All
  11: /// four live on the render thread.
  12: ///
  13: /// Field order is load-bearing for teardown (Rust drops struct fields in
  14: /// declaration order, after any explicit `Drop::drop`): the interop object is
  15: /// unregistered first (while the GL context is still current and the device
  16: /// handle alive), then the interop device closes (`wglDXCloseDeviceNV`), then
  17: /// the composition releases its D3D11 device/context and DComp
  18: /// target/visual/surface and finally uninitializes COM. The GL context itself
  19: /// is dropped after all of this (RenderThreadState field order).
  20: ///
  21: /// `apply_retarget` depends on this exact order: it drops the whole old
  22: /// pipeline before creating the new one, so the old visual can never remain
  23: /// rooted in the old DComp target while the new pipeline is being created.
  24: /// Do not reorder these fields or move teardown into a constructor path.
  25: pub(super) struct PresentPipeline {
  26:     object: Option<InteropObject>,
  27:     device: InteropDevice,
  28:     pub(super) composition: Composition,
  29: }
  30: 
  31: impl PresentPipeline {
  32:     /// Create the composition stack + open the interop device + register the
  33:     /// GL FBO texture against a fresh D3D11 texture. Any failure fails engine
  34:     /// creation (typed error up the chain; no silent fallback).
  35:     pub(super) fn new(
  36:         hwnd: usize,
  37:         gl: &GlContext,
  38:         width: u32,
  39:         height: u32,
  40:     ) -> Result<Self, String> {
  41:         let mut composition =
  42:             Composition::create(hwnd, width, height).map_err(|e| e.to_string())?;
  43:         let api = InteropApi::load().map_err(|e| e.to_string())?;
  44:         let device =
  45:             InteropDevice::open(api, composition.device_raw()).map_err(|e| e.to_string())?;
  46:         composition
  47:             .replace_interop_texture(width, height)
  48:             .map_err(|e| e.to_string())?;
  49:         let object = device
  50:             .register(gl.texture(), composition.interop_texture_raw())
  51:             .map_err(|e| e.to_string())?;
  52:         log::info!("[player] interop registered (GL texture {}, {width}x{height})", gl.texture());
  53:         Ok(Self {
  54:             object: Some(object),
  55:             device,
  56:             composition,
  57:         })
  58:     }
  59: 
  60:     /// A frame may be presented only with a registered interop object, a
  61:     /// visible content and a non-collapsed rect.
  62:     pub(super) fn can_present(&self) -> bool {
  63:         let (_, _, w, h) = self.composition.rect();
  64:         w > 0
  65:             && h > 0
  66:             && self.composition.visible()
  67:             && self.object.as_ref().map(InteropObject::is_registered).unwrap_or(false)
  68:     }
  69: 
  70:     pub(super) fn lock(&self) -> Result<(), String> {
  71:         match self.object.as_ref() {
  72:             Some(object) => {
  73:                 object.lock().map_err(|e| e.to_string())?;
  74:                 Ok(())
  75:             }
  76:             None => Err("interop object is not registered".to_string()),
  77:         }
  78:     }
  79: 
  80:     pub(super) fn unlock(&self) -> Result<(), String> {
  81:         match self.object.as_ref() {
  82:             Some(object) => {
  83:                 object.unlock().map_err(|e| e.to_string())?;
  84:                 Ok(())
  85:             }
  86:             None => Err("interop object is not registered".to_string()),
  87:         }
  88:     }
  89: 
  90:     /// Unregister -> reallocate the GL FBO storage -> new D3D texture ->
  91:     /// re-register. The unregister MUST come first: `glTexImage2D` replaces
  92:     /// the storage of the registered texture object. The DComp surface is
  93:     /// recreated by the following `set_rect` (size change detected there).
  94:     pub(super) fn refresh_size(
  95:         &mut self,
  96:         gl: &mut GlContext,
  97:         width: u32,
  98:         height: u32,
  99:     ) -> Result<(), String> {
 100:         if let Some(object) = self.object.as_mut() {
 101:             object.unregister();
 102:         }
 103:         gl.resize(width, height)?;
 104:         // The old D3D texture is released here, after the unregister above.
 105:         self.composition
 106:             .replace_interop_texture(width, height)
 107:             .map_err(|e| e.to_string())?;
 108:         let object = self
 109:             .device
 110:             .register(gl.texture(), self.composition.interop_texture_raw())
 111:             .map_err(|e| e.to_string())?;
 112:         self.object = Some(object);
 113:         Ok(())
 114:     }
 115: 
 116:     pub(super) fn set_rect(&mut self, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
 117:         self.composition.set_rect(x, y, w, h).map_err(|e| e.to_string())
 118:     }
 119: 
 120:     pub(super) fn set_visible(&mut self, visible: bool) -> Result<(), String> {
 121:         self.composition.set_visible(visible).map_err(|e| e.to_string())
 122:     }
 123: 
 124:     pub(super) fn present(&self) -> Result<(), String> {
 125:         self.composition.present().map_err(|e| e.to_string())
 126:     }
 127: }
 128: 
 129: /// Outcome of one update cycle: `rendered` = mpv produced a frame (even a
 130: /// skipped one), `presented` = that frame reached DirectComposition.
 131: #[derive(Clone, Copy, Default)]
 132: pub(super) struct PumpOutcome {
 133:     pub(super) rendered: bool,
 134:     pub(super) presented: bool,
 135: }

================================================================
FILE: src-tauri/src/player/render/surface.rs (336 lines)
================================================================
   1: use std::path::PathBuf;
   2: use std::sync::atomic::Ordering;
   3: use std::sync::{mpsc, Arc, Mutex};
   4: use std::thread::{self, JoinHandle};
   5: use std::time::{Duration, Instant};
   6: 
   7: use super::super::engine::EngineError;
   8: use super::super::surface::RetargetOutcome;
   9: use super::gl;
  10: use super::shared::{PixelSample, RenderHost, Request, SharedState};
  11: use super::thread::{join_thread, render_thread_main};
  12: 
  13: /// Name of the render thread (observable via `GetThreadDescription`; the
  14: /// integration tests assert the thread lifecycle with it, like S1 does for
  15: /// the event thread).
  16: pub(crate) const RENDER_THREAD_NAME: &str = "libmpv-render";
  17: 
  18: /// Bound for the render thread to observe the stop flag and exit. The notify
  19: /// runs first, so this is a pathological-case guard, not a wait.
  20: pub(crate) const RENDER_JOIN_TIMEOUT: Duration = Duration::from_secs(2);
  21: 
  22: /// Poll interval while waiting for the render context to come up.
  23: const RENDER_READY_POLL: Duration = Duration::from_millis(10);
  24: 
  25: /// Handle to the render thread and its state. Cheap to clone via `Arc`; the
  26: /// GL context itself never leaves the thread.
  27: pub(crate) struct RenderSurface {
  28:     shared: Arc<SharedState>,
  29:     thread: Mutex<Option<JoinHandle<()>>>,
  30:     /// HWND of the last ACKNOWLEDGED presentation target (the creation HWND
  31:     /// until the first successful retarget). Used only to queue a best-effort
  32:     /// switch back when a retarget reply times out: the timed-out request stays
  33:     /// queued on the render thread and may still complete, so the compensating
  34:     /// request is enqueued BEHIND it and restores this target. Never updated
  35:     /// when the render thread reports a failure: it has already rolled back.
  36:     target_hwnd: Mutex<Option<usize>>,
  37: }
  38: 
  39: impl RenderSurface {
  40:     /// Spawn the render thread. `hwnd` = the main window the composition
  41:     /// target is bound to (`None` = S2 headless render, tests only).
  42:     /// `Err` = the thread could not start (the mpv handle then has no render
  43:     /// context attached and may be destroyed).
  44:     pub(crate) fn spawn(
  45:         host: RenderHost,
  46:         dll_path: PathBuf,
  47:         width: u32,
  48:         height: u32,
  49:         hwnd: Option<usize>,
  50:     ) -> Result<Arc<Self>, EngineError> {
  51:         let shared = Arc::new(SharedState::new());
  52:         let surface = Arc::new(RenderSurface {
  53:             shared: Arc::clone(&shared),
  54:             thread: Mutex::new(None),
  55:             target_hwnd: Mutex::new(hwnd),
  56:         });
  57:         let thread = {
  58:             let shared = Arc::clone(&shared);
  59:             thread::Builder::new()
  60:                 .name(RENDER_THREAD_NAME.to_string())
  61:                 .spawn(move || {
  62:                     render_thread_main(host, dll_path, width, height, hwnd, shared)
  63:                 })
  64:                 .map_err(|spawn_error| EngineError::Render {
  65:                     message: format!("cannot spawn the render thread: {spawn_error}"),
  66:                 })?
  67:         };
  68:         *surface.thread.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(thread);
  69:         Ok(surface)
  70:     }
  71: 
  72:     /// HWND of the last acknowledged presentation target (the creation HWND
  73:     /// until the first successful retarget). Used by the pacing poller to find
  74:     /// the monitor currently hosting the video surface.
  75:     pub(crate) fn current_target_hwnd(&self) -> Option<usize> {
  76:         *self
  77:             .target_hwnd
  78:             .lock()
  79:             .unwrap_or_else(std::sync::PoisonError::into_inner)
  80:     }
  81: 
  82:     /// Wait (bounded) for the render context to be created and the update
  83:     /// callback installed. `Err` = setup failed. The caller must still call
  84:     /// `shutdown` before destroying the mpv handle (the thread may be stuck
  85:     /// in driver initialization; spec Â§18).
  86:     pub(crate) fn wait_ready(&self, timeout: Duration) -> Result<(), EngineError> {
  87:         let deadline = Instant::now() + timeout;
  88:         loop {
  89:             {
  90:                 let inner = self.shared.lock();
  91:                 if inner.ready {
  92:                     return Ok(());
  93:                 }
  94:                 if let Some(message) = &inner.init_error {
  95:                     return Err(EngineError::Render { message: message.clone() });
  96:                 }
  97:             }
  98:             if Instant::now() >= deadline {
  99:                 return Err(EngineError::Render {
 100:                     message: format!(
 101:                         "render context not ready within {timeout:?} (the render thread may be stuck in driver initialization)"
 102:                     ),
 103:                 });
 104:             }
 105:             thread::sleep(RENDER_READY_POLL);
 106:         }
 107:     }
 108: 
 109:     /// True while the render thread owns a live render context.
 110:     #[allow(dead_code)] // read-only diagnostic accessor (engine render_ready)
 111:     pub(crate) fn is_ready(&self) -> bool {
 112:         !self.shared.finished.load(Ordering::SeqCst) && self.shared.lock().ready
 113:     }
 114: 
 115:     /// Frames rendered into the FBO so far.
 116:     #[allow(dead_code)] // read-only diagnostic accessor (ENGINE-004)
 117:     pub(crate) fn frame_count(&self) -> u64 {
 118:         self.shared.frames.load(Ordering::SeqCst)
 119:     }
 120: 
 121:     /// Update callbacks observed so far (ENGINE-003 evidence).
 122:     #[allow(dead_code)] // read-only diagnostic accessor (ENGINE-003)
 123:     pub(crate) fn update_notifications(&self) -> u64 {
 124:         self.shared.lock().notifications
 125:     }
 126: 
 127:     /// Ask the render thread for the next size (applied before the next
 128:     /// render). Never touches GL from the caller's thread.
 129:     #[allow(dead_code)] // S3 wires this to the surface rect; the resize test drives it today
 130:     pub(crate) fn resize(&self, width: u32, height: u32) -> Result<(), EngineError> {
 131:         // Validated here as well as on the render thread: the caller gets a
 132:         // typed error immediately instead of a logged thread-side failure.
 133:         if width == 0
 134:             || height == 0
 135:             || width > gl::MAX_TEXTURE_DIMENSION
 136:             || height > gl::MAX_TEXTURE_DIMENSION
 137:         {
 138:             return Err(EngineError::Render {
 139:                 message: format!("invalid render surface size {width}x{height}"),
 140:             });
 141:         }
 142:         {
 143:             let mut inner = self.shared.lock();
 144:             inner.pending.push_back(Request::Resize { width, height });
 145:         }
 146:         self.shared.wake.notify_all();
 147:         Ok(())
 148:     }
 149: 
 150:     /// S3: request a new client-area rect (physical px) for the composition
 151:     /// surface. The render thread applies it on its next wakeup: resize of the
 152:     /// GL FBO + interop registration + DComp surface when the size changed,
 153:     /// visual offsets (DIP) always.
 154:     pub(crate) fn set_rect(&self, x: i32, y: i32, w: u32, h: u32) -> Result<(), EngineError> {
 155:         if w > gl::MAX_TEXTURE_DIMENSION || h > gl::MAX_TEXTURE_DIMENSION {
 156:             return Err(EngineError::Render {
 157:                 message: format!("invalid surface rect {w}x{h}"),
 158:             });
 159:         }
 160:         {
 161:             let mut inner = self.shared.lock();
 162:             inner.pending.push_back(Request::SetRect { x, y, w, h });
 163:         }
 164:         self.shared.wake.notify_all();
 165:         Ok(())
 166:     }
 167: 
 168:     /// S3: show/hide the composition content. `SetContent(null)` while hidden.
 169:     pub(crate) fn set_visible(&self, visible: bool) -> Result<(), EngineError> {
 170:         {
 171:             let mut inner = self.shared.lock();
 172:             inner.pending.push_back(Request::SetVisible { visible });
 173:         }
 174:         self.shared.wake.notify_all();
 175:         Ok(())
 176:     }
 177: 
 178:     fn enqueue_retarget(&self, hwnd: usize, reply: mpsc::Sender<RetargetOutcome>) {
 179:         {
 180:             let mut inner = self.shared.lock();
 181:             inner.pending.push_back(Request::Retarget { hwnd, reply });
 182:         }
 183:         self.shared.wake.notify_all();
 184:     }
 185: 
 186:     /// Retarget the presentation to a different HWND (main <-> pip).
 187:     /// Acknowledged: blocks (bounded) until the render thread reports the typed
 188:     /// outcome of the switch. The blocking wait must not run on the Tauri UI
 189:     /// thread; the commands offload it to the blocking pool.
 190:     ///
 191:     /// A timeout does NOT cancel the request: it is already in the render
 192:     /// thread's queue and will still run. The frontend has failed the
 193:     /// transition by then, so a compensating request back to the last
 194:     /// acknowledged target is queued behind it (best effort, no waiting and no
 195:     /// global timer). If the stale request never runs, the compensation is a
 196:     /// harmless switch to the target that is already current.
 197:     pub(crate) fn retarget(
 198:         &self,
 199:         hwnd: usize,
 200:         timeout: Duration,
 201:     ) -> Result<RetargetOutcome, EngineError> {
 202:         if hwnd == 0 {
 203:             return Err(EngineError::Render {
 204:                 message: "invalid retarget hwnd 0".to_string(),
 205:             });
 206:         }
 207:         let (reply, receiver) = mpsc::channel();
 208:         self.enqueue_retarget(hwnd, reply);
 209:         match receiver.recv_timeout(timeout) {
 210:             Ok(RetargetOutcome::Retargeted) => {
 211:                 *self
 212:                     .target_hwnd
 213:                     .lock()
 214:                     .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(hwnd);
 215:                 Ok(RetargetOutcome::Retargeted)
 216:             }
 217:             // Rolled back / detached: the render thread already put the old
 218:             // target back (or dropped it). The acknowledged target must NOT
 219:             // move: a compensating switch back would address the window that
 220:             // was never left, and a later timeout would replay the wrong one.
 221:             Ok(outcome) => Ok(outcome),
 222:             Err(mpsc::RecvTimeoutError::Timeout) => {
 223:                 let previous = *self
 224:                     .target_hwnd
 225:                     .lock()
 226:                     .unwrap_or_else(std::sync::PoisonError::into_inner);
 227:                 log::error!(
 228:                     "[player] retarget to hwnd {hwnd} did not complete within {timeout:?}; the request stays queued on the render thread and may still switch the presentation, so a best-effort compensating retarget back to {previous:?} was queued behind it"
 229:                 );
 230:                 if let Some(previous) = previous {
 231:                     let (compensation_reply, compensation_receiver) = mpsc::channel();
 232:                     self.enqueue_retarget(previous, compensation_reply);
 233:                     // Nothing waits for the compensation: a late reply is
 234:                     // simply dropped on the render thread (its `send` result is
 235:                     // deliberately ignored there).
 236:                     drop(compensation_receiver);
 237:                 }
 238:                 Err(EngineError::Render {
 239:                     message: format!(
 240:                         "retarget did not complete within {timeout:?}; a best-effort compensating switch back was queued"
 241:                     ),
 242:                 })
 243:             }
 244:             Err(mpsc::RecvTimeoutError::Disconnected) => Err(EngineError::Render {
 245:                 message: "retarget could not complete: the render thread stopped".to_string(),
 246:             }),
 247:         }
 248:     }
 249: 
 250:     /// Frames handed to DirectComposition so far.
 251:     #[allow(dead_code)] // read-only diagnostic accessor (S3 tests)
 252:     pub(crate) fn presented_frame_count(&self) -> u64 {
 253:         self.shared.presented.load(Ordering::SeqCst)
 254:     }
 255: 
 256:     /// Re-arm the one-shot `FIRST_FRAME_EVENT`: the next successful present
 257:     /// signals the frontend again. Called by `engine.rs` for every `loadfile`,
 258:     /// i.e. per media item, so the frontend's "a frame of THIS item is on screen"
 259:     /// state can never be satisfied by a frame of the previous one.
 260:     ///
 261:     /// Deliberately a lock-free flag write and nothing else: it must not touch
 262:     /// GL, the composition, the render loop or mpv, so it is safe to call from
 263:     /// any thread and costs nothing when a video never starts.
 264:     pub(crate) fn rearm_first_frame(&self) {
 265:         self.shared.first_frame_emitted.store(false, Ordering::SeqCst);
 266:     }
 267: 
 268:     /// Whether the one-shot first-frame signal has already gone out for the
 269:     /// current media load. Read by the render tests and by the read-only
 270:     /// `video_host_first_frame_presented` pull (player/mod.rs), through which
 271:     /// the frontend can recover a signal whose event it missed.
 272:     pub(crate) fn first_frame_emitted(&self) -> bool {
 273:         self.shared.first_frame_emitted.load(Ordering::SeqCst)
 274:     }
 275: 
 276:     /// Test-only stand-in for the render thread's first successful present: runs
 277:     /// the real one-shot transition without needing a GPU, a window or media.
 278:     #[cfg(test)]
 279:     pub(crate) fn mark_first_frame_emitted(&self) -> bool {
 280:         self.shared.take_first_frame_signal()
 281:     }
 282: 
 283:     /// Last surface size the composition pipeline recreated to (physical px).
 284:     #[allow(dead_code)] // read-only diagnostic accessor (S3 tests)
 285:     pub(crate) fn present_surface_size(&self) -> Option<(u32, u32)> {
 286:         self.shared.lock().present_surface_size
 287:     }
 288: 
 289:     /// The DPI scale the last rect was converted with (`GetDpiForWindow/96`).
 290:     #[allow(dead_code)] // read-only diagnostic accessor (S3 tests)
 291:     pub(crate) fn present_scale(&self) -> Option<f32> {
 292:         self.shared.lock().present_scale
 293:     }
 294: 
 295: /// The visual's logical rect in DIP (x, y, w, h) as presented last.
 296:     #[allow(dead_code)] // S3 tests (render/tests.rs)
 297:     pub(crate) fn last_visual_rect_dip(&self) -> Option<(f32, f32, f32, f32)> {
 298:         self.shared.lock().present_visual_rect_dip
 299:     }
 300: 
 301:     /// Read the FBO back from the render thread (test helper). Runs
 302:     /// `glReadPixels` on the render thread between two of its renders.
 303:     #[allow(dead_code)] // test/diagnostic today; the S3 interop reads via the GPU path
 304:     pub(crate) fn sample_pixels(&self, timeout: Duration) -> Result<PixelSample, EngineError> {
 305:         let (reply, receiver) = mpsc::channel();
 306:         {
 307:             let mut inner = self.shared.lock();
 308:             inner.pending.push_back(Request::Sample { reply });
 309:         }
 310:         self.shared.wake.notify_all();
 311:         match receiver.recv_timeout(timeout) {
 312:             Ok(Ok(sample)) => Ok(sample),
 313:             Ok(Err(message)) => Err(EngineError::Render { message }),
 314:             Err(_) => Err(EngineError::Render {
 315:                 message: format!("the FBO readback did not complete within {timeout:?}"),
 316:             }),
 317:         }
 318:     }
 319: 
 320:     /// Stop + join the render thread; it frees the render context, the GL
 321:     /// objects, WGL/DC and the anchor window on the way out. Idempotent. On a
 322:     /// join timeout every handle is intentionally left alive â€” the caller
 323:     /// must then abort teardown before `mpv_destroy` (spec Â§18).
 324:     pub(crate) fn shutdown(&self) -> Result<(), EngineError> {
 325:         {
 326:             let mut inner = self.shared.lock();
 327:             inner.stop = true;
 328:         }
 329:         self.shared.wake.notify_all();
 330:         let thread = self.thread.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
 331:         let Some(thread) = thread else {
 332:             return Ok(()); // already shut down (or never started)
 333:         };
 334:         join_thread(thread, RENDER_JOIN_TIMEOUT)
 335:     }
 336: }

================================================================
FILE: src-tauri/src/player/render/shared.rs (141 lines)
================================================================
   1: use std::collections::VecDeque;
   2: use std::ffi::c_void;
   3: use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
   4: use std::sync::{mpsc, Condvar, Mutex};
   5: 
   6: use super::super::ffi;
   7: use super::super::surface::RetargetOutcome;
   8: 
   9: // ---------------------------------------------------------------------------
  10: // Shared state: the only channel between callers, the update callback and the
  11: // render thread.
  12: // ---------------------------------------------------------------------------
  13: 
  14: /// Work handed to the render thread (it owns all GL access, so resize and
  15: /// readback are requests, never direct calls from other threads).
  16: pub(super) enum Request {
  17:     Resize { width: u32, height: u32 },
  18:     Sample { reply: mpsc::Sender<Result<PixelSample, String>> },
  19:     /// New client-area rect for the composition surface (physical px, relative
  20:     /// to the main window's client area). Applied on the render thread.
  21:     SetRect { x: i32, y: i32, w: u32, h: u32 },
  22:     /// Show/hide the composition content (`SetContent(surface | null)`).
  23:     SetVisible { visible: bool },
  24:     /// Retarget the composition presentation to a different HWND (pip <-> main).
  25:     /// Replaces the whole present pipeline on the render thread and replies with
  26:     /// the TYPED outcome of the switch. The four native states collapse into
  27:     /// three outcomes: new pipeline built -> `Retargeted`, old pipeline rebuilt
  28:     /// -> `RolledBack`, neither -> `Detached`. A request is never cancelled: a
  29:     /// caller that timed out may enqueue a compensating retarget behind it, so
  30:     /// a timed-out request may still complete (the final native state is then
  31:     /// whatever the queued pair settles on), and an undeliverable reply is
  32:     /// ignored by the render thread.
  33:     Retarget { hwnd: usize, reply: mpsc::Sender<RetargetOutcome> },
  34: }
  35: 
  36: /// One frame read back from the FBO by the render thread (RGBA8; GL row
  37: /// order, so row 0 is the bottom row as `glReadPixels` returns it).
  38: #[allow(dead_code)] // read by the render tests; the GPU path never reads back
  39: pub(crate) struct PixelSample {
  40:     pub(crate) width: u32,
  41:     pub(crate) height: u32,
  42:     pub(crate) pixels: Vec<u8>,
  43: }
  44: 
  45: pub(super) struct SharedInner {
  46:     pub(super) pending: VecDeque<Request>,
  47:     /// Update callbacks observed (monotonic; ENGINE-003 evidence).
  48:     pub(super) notifications: u64,
  49:     /// Notifications already serviced by an `mpv_render_context_update()`
  50:     /// call. `notifications > serviced` = an update is due.
  51:     pub(super) serviced: u64,
  52:     pub(super) ready: bool,
  53:     pub(super) init_error: Option<String>,
  54:     pub(super) stop: bool,
  55:     /// Last surface size the composition pipeline recreated to (physical px).
  56:     pub(super) present_surface_size: Option<(u32, u32)>,
  57:     /// DPI scale the last rect was converted with (`GetDpiForWindow/96`).
  58:     pub(super) present_scale: Option<f32>,
  59:     /// The visual's logical rect in DIP (x, y, w, h) as presented.
  60:     pub(super) present_visual_rect_dip: Option<(f32, f32, f32, f32)>,
  61: }
  62: 
  63: pub(super) struct SharedState {
  64:     pub(super) inner: Mutex<SharedInner>,
  65:     /// Notified by the update callback, request enqueues and shutdown. The
  66:     /// callback holds `inner` while notifying, so no wakeup can be lost.
  67:     pub(super) wake: Condvar,
  68:     /// Rendered frame count (lock-free reads for the tests/pollers).
  69:     pub(super) frames: AtomicU64,
  70:     /// Frames handed to DirectComposition (GPU-presented count).
  71:     pub(super) presented: AtomicU64,
  72:     /// Whether the one-shot `FIRST_FRAME_EVENT` has already been emitted for
  73:     /// the current media load. Armed (false) at construction â€” i.e. per surface
  74:     /// (re)creation â€” and re-armed by `rearm_first_frame` on every `loadfile`.
  75:     pub(super) first_frame_emitted: AtomicBool,
  76:     /// True once the render thread has fully torn down (context freed, GL
  77:     /// released, window destroyed).
  78:     pub(super) finished: AtomicBool,
  79: }
  80: 
  81: impl SharedState {
  82:     pub(super) fn new() -> Self {
  83:         Self {
  84:             inner: Mutex::new(SharedInner {
  85:                 pending: VecDeque::new(),
  86:                 notifications: 0,
  87:                 serviced: 0,
  88:                 ready: false,
  89:                 init_error: None,
  90:                 stop: false,
  91:                 present_surface_size: None,
  92:                 present_scale: None,
  93:                 present_visual_rect_dip: None,
  94:             }),
  95:             wake: Condvar::new(),
  96:             frames: AtomicU64::new(0),
  97:             presented: AtomicU64::new(0),
  98:             first_frame_emitted: AtomicBool::new(false),
  99:             finished: AtomicBool::new(false),
 100:         }
 101:     }
 102: 
 103:     pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, SharedInner> {
 104:         self.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
 105:     }
 106: 
 107:     /// Consume the one-shot `FIRST_FRAME_EVENT` signal. `true` exactly once
 108:     /// per armed period â€” i.e. on the first successful present after a
 109:     /// (re)creation or a `rearm_first_frame`. The `swap` is the whole guard: the
 110:     /// render thread is the only caller, so a frame can never be signalled
 111:     /// twice, and the signal can never be lost while a frame is presented.
 112:     pub(super) fn take_first_frame_signal(&self) -> bool {
 113:         !self.first_frame_emitted.swap(true, Ordering::SeqCst)
 114:     }
 115: }
 116: 
 117: /// `mpv_render_update_fn` (render.h). Contract: no mpv API, no rendering, no
 118: /// blocking â€” this body locks the shared state, bumps a counter and notifies
 119: /// the condvar, nothing else.
 120: pub(super) unsafe extern "C" fn on_render_update(callback_ctx: *mut c_void) {
 121:     if callback_ctx.is_null() {
 122:         return;
 123:     }
 124:     // SAFETY: engine teardown order guarantees the `SharedState` behind this
 125:     // pointer outlives every callback: the render thread frees the render
 126:     // context (after which no callback can fire) while still holding its Arc.
 127:     let shared = &*(callback_ctx as *const SharedState);
 128:     {
 129:         let mut inner = shared.lock();
 130:         inner.notifications = inner.notifications.saturating_add(1);
 131:     }
 132:     shared.wake.notify_all();
 133: }
 134: 
 135: /// Borrowed `mpv_handle*` made sendable for the render thread. Only that
 136: /// thread passes it to `mpv_render_context_create`; the handle outlives the
 137: /// render context by construction (engine teardown order).
 138: #[derive(Clone, Copy)]
 139: pub(crate) struct RenderHost(pub(crate) *mut ffi::MpvHandle);
 140: 
 141: unsafe impl Send for RenderHost {}

================================================================
FILE: src-tauri/src/player/render/api.rs (147 lines)
================================================================
   1: use std::ffi::{c_char, c_int, c_void, CStr};
   2: use std::path::Path;
   3: 
   4: use super::super::engine::EngineError;
   5: use super::super::ffi;
   6: 
   7: // ---------------------------------------------------------------------------
   8: // mpv render API FFI (render.h + render_gl.h; hand-rolled, like ffi.rs)
   9: // ---------------------------------------------------------------------------
  10: 
  11: /// Opaque `mpv_render_context*` (render.h).
  12: #[repr(C)]
  13: pub(crate) struct MpvRenderContext {
  14:     _opaque: [u8; 0],
  15: }
  16: 
  17: /// `mpv_render_update_fn`: `void (*)(void *cb_ctx)`.
  18: type MpvRenderUpdateFn = unsafe extern "C" fn(*mut c_void);
  19: 
  20: /// `mpv_render_param` (render.h): `{ enum type; void *data; }` with a
  21: /// zero-type terminator. Pinned by a layout test below.
  22: #[repr(C)]
  23: pub(crate) struct MpvRenderParam {
  24:     pub(super) param_type: c_int,
  25:     pub(super) data: *mut c_void,
  26: }
  27: 
  28: pub(super) const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
  29: pub(super) const MPV_RENDER_PARAM_OPENGL_INIT_PARAMS: c_int = 2;
  30: pub(super) const MPV_RENDER_PARAM_OPENGL_FBO: c_int = 3;
  31: pub(super) const MPV_RENDER_PARAM_FLIP_Y: c_int = 4;
  32: pub(super) const MPV_RENDER_PARAM_ADVANCED_CONTROL: c_int = 10;
  33: /// render.h revision e76a35ec95: `Type: int*: 0 for rendering (default),
  34: /// 1 for skipping`. A skipped frame still counts as rendered and still needs
  35: /// `report_swap`, so video timing keeps running while the content is hidden.
  36: pub(super) const MPV_RENDER_PARAM_SKIP_RENDERING: c_int = 13;
  37: 
  38: /// `enum mpv_render_update_flag`: a new frame must be rendered.
  39: pub(super) const MPV_RENDER_UPDATE_FRAME: u64 = 1 << 0;
  40: 
  41: /// `mpv_opengl_init_params` (render_gl.h).
  42: #[repr(C)]
  43: pub(crate) struct MpvOpenglInitParams {
  44:     pub(super) get_proc_address: unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_void,
  45:     pub(super) get_proc_address_ctx: *mut c_void,
  46: }
  47: 
  48: /// `mpv_opengl_fbo` (render_gl.h).
  49: #[repr(C)]
  50: pub(crate) struct MpvOpenglFbo {
  51:     pub(super) fbo: c_int,
  52:     pub(super) w: c_int,
  53:     pub(super) h: c_int,
  54:     pub(super) internal_format: c_int,
  55: }
  56: 
  57: /// The `mpv_render_*` symbols of one loaded libmpv DLL. Loaded separately
  58: /// from `ffi::Api` (same DLL, refcounted) so this slice touches no S1 file
  59: /// outside engine.rs.
  60: pub(super) struct RenderApi {
  61:     pub(super) create: unsafe extern "C" fn(
  62:         *mut *mut MpvRenderContext,
  63:         *mut ffi::MpvHandle,
  64:         *mut MpvRenderParam,
  65:     ) -> c_int,
  66:     pub(super) set_update_callback:
  67:         unsafe extern "C" fn(*mut MpvRenderContext, Option<MpvRenderUpdateFn>, *mut c_void),
  68:     pub(super) update: unsafe extern "C" fn(*mut MpvRenderContext) -> u64,
  69:     pub(super) render: unsafe extern "C" fn(*mut MpvRenderContext, *mut MpvRenderParam) -> c_int,
  70:     pub(super) report_swap: unsafe extern "C" fn(*mut MpvRenderContext),
  71:     pub(super) free: unsafe extern "C" fn(*mut MpvRenderContext),
  72:     pub(super) error_string: unsafe extern "C" fn(c_int) -> *const c_char,
  73:     /// Owning loader handle; dropped last so the pointers above stay valid.
  74:     #[allow(dead_code)]
  75:     _library: libloading::Library,
  76: }
  77: 
  78: impl RenderApi {
  79:     /// Load the DLL (already mapped by the engine's own `ffi::Api`; this only
  80:     /// bumps the module refcount) and resolve the render symbols. Failures
  81:     /// name the exact symbol.
  82:     pub(super) fn load(path: &Path) -> Result<Self, EngineError> {
  83:         // SAFETY: `Library::new` just maps the DLL image; every symbol is
  84:         // signature-checked against the vendored render.h below.
  85:         let library = unsafe { libloading::Library::new(path) }.map_err(|load_error| {
  86:             EngineError::Load { path: path.to_path_buf(), message: load_error.to_string() }
  87:         })?;
  88:         macro_rules! resolve {
  89:             ($name:literal, $type:ty) => {
  90:                 *unsafe { library.get::<$type>(concat!($name, "\0").as_bytes()) }.map_err(
  91:                     |symbol_error| EngineError::Symbol {
  92:                         name: $name.to_string(),
  93:                         message: symbol_error.to_string(),
  94:                     },
  95:                 )?
  96:             };
  97:         }
  98:         Ok(RenderApi {
  99:             create: resolve!(
 100:                 "mpv_render_context_create",
 101:                 unsafe extern "C" fn(
 102:                     *mut *mut MpvRenderContext,
 103:                     *mut ffi::MpvHandle,
 104:                     *mut MpvRenderParam,
 105:                 ) -> c_int
 106:             ),
 107:             set_update_callback: resolve!(
 108:                 "mpv_render_context_set_update_callback",
 109:                 unsafe extern "C" fn(
 110:                     *mut MpvRenderContext,
 111:                     Option<MpvRenderUpdateFn>,
 112:                     *mut c_void
 113:                 )
 114:             ),
 115:             update: resolve!(
 116:                 "mpv_render_context_update",
 117:                 unsafe extern "C" fn(*mut MpvRenderContext) -> u64
 118:             ),
 119:             render: resolve!(
 120:                 "mpv_render_context_render",
 121:                 unsafe extern "C" fn(*mut MpvRenderContext, *mut MpvRenderParam) -> c_int
 122:             ),
 123:             report_swap: resolve!(
 124:                 "mpv_render_context_report_swap",
 125:                 unsafe extern "C" fn(*mut MpvRenderContext)
 126:             ),
 127:             free: resolve!(
 128:                 "mpv_render_context_free",
 129:                 unsafe extern "C" fn(*mut MpvRenderContext)
 130:             ),
 131:             error_string: resolve!(
 132:                 "mpv_error_string",
 133:                 unsafe extern "C" fn(c_int) -> *const c_char
 134:             ),
 135:             _library: library,
 136:         })
 137:     }
 138: }
 139: 
 140: pub(super) fn error_message(api: &RenderApi, code: c_int) -> String {
 141:     // SAFETY: plain extern getter; the returned string is static.
 142:     let pointer = unsafe { (api.error_string)(code) };
 143:     if pointer.is_null() {
 144:         return format!("unknown error {code}");
 145:     }
 146:     unsafe { CStr::from_ptr(pointer) }.to_string_lossy().into_owned()
 147: }

================================================================
FILE: src-tauri/src/player/render/mod.rs (76 lines)
================================================================
   1: //! S2 render core: owns the render thread, the hidden-anchor WGL context
   2: //! (render/gl.rs) and the `mpv_render_context`. Headless by design: frames
   3: //! render into an internal FBO; nothing is presented (S3 adds the
   4: //! D3D11/DComp interop that puts the frame on screen).
   5: //!
   6: //! Threading contract (render.h "Threading" + ADR "Threading Model"):
   7: //! - every `mpv_render_*` call happens on THIS module's render thread, and
   8: //!   that thread calls no other libmpv API;
   9: //! - the update callback only locks + notifies a condvar: no mpv call, no GL
  10: //!   call, no rendering, no blocking work;
  11: //! - teardown order (spec Â§18): stop flag + notify -> join render thread (it
  12: //!   frees the render context with the GL context current, deletes the GL
  13: //!   objects, then drops WGL/DC/window) -> only then may `mpv_destroy` run.
  14: //!   `engine.rs` runs `RenderSurface::shutdown` from a teardown hook, so this
  15: //!   ordering holds by construction.
  16: 
  17: 
  18: mod api;
  19: mod composition;
  20: mod gl;
  21: mod interop;
  22: mod pipeline;
  23: mod shared;
  24: mod surface;
  25: mod thread;
  26: 
  27: #[cfg(test)]
  28: mod tests;
  29: 
  30: use std::time::Duration;
  31: 
  32: pub(crate) use shared::RenderHost;
  33: pub(crate) use surface::RenderSurface;
  34: 
  35: #[cfg(test)]
  36: pub(crate) use api::{MpvOpenglFbo, MpvOpenglInitParams, MpvRenderParam};
  37: #[cfg(test)]
  38: pub(crate) use shared::PixelSample;
  39: #[cfg(test)]
  40: pub(crate) use surface::RENDER_THREAD_NAME;
  41: #[cfg(test)]
  42: pub(crate) use thread::requests::needs_size_sync;
  43: #[cfg(test)]
  44: use thread::{failure_outcome, RollbackResult};
  45: 
  46: /// Initial FBO/texture size. The first real resize arrives from the surface
  47: /// rect pipeline in S3; until then this is the headless target size.
  48: pub(crate) const RENDER_INITIAL_WIDTH: u32 = 1280;
  49: pub(crate) const RENDER_INITIAL_HEIGHT: u32 = 720;
  50: 
  51: /// Bound for the render context to become ready during engine setup.
  52: pub(crate) const RENDER_READY_TIMEOUT: Duration = Duration::from_secs(5);
  53: 
  54: #[cfg(test)]
  55: mod layout {
  56:     use super::*;
  57:     use std::mem::{align_of, offset_of, size_of};
  58: 
  59:     /// Pins the Rust declarations to the C ABI of render.h/render_gl.h
  60:     /// (x86_64, MSVC: enums are 4-byte ints, pointers 8). A drift here would
  61:     /// corrupt every render API call silently.
  62:     #[test]
  63:     fn render_ffi_layouts_match_the_shipped_headers() {
  64:         // mpv_render_param: type(4 + pad) data(8)
  65:         assert_eq!(size_of::<MpvRenderParam>(), 16);
  66:         assert_eq!(align_of::<MpvRenderParam>(), 8);
  67:         assert_eq!(offset_of!(MpvRenderParam, data), 8);
  68: 
  69:         // mpv_opengl_init_params: fn pointer(8) ctx(8)
  70:         assert_eq!(size_of::<MpvOpenglInitParams>(), 16);
  71: 
  72:         // mpv_opengl_fbo: 4 ints
  73:         assert_eq!(size_of::<MpvOpenglFbo>(), 16);
  74:         assert_eq!(offset_of!(MpvOpenglFbo, internal_format), 12);
  75:     }
  76: }

================================================================
FILE: src-tauri/src/player/render/thread/present.rs (969 lines)
================================================================
   1: use std::ffi::{c_int, c_void};
   2: use std::path::Path;
   3: use std::ptr;
   4: use std::sync::mpsc;
   5: use std::time::{Duration, Instant};
   6: 
   7: use super::super::super::surface::RetargetOutcome;
   8: use super::super::api::{
   9:     error_message, MpvOpenglFbo, MpvOpenglInitParams, MpvRenderContext, MpvRenderParam,
  10:     RenderApi, MPV_RENDER_PARAM_ADVANCED_CONTROL, MPV_RENDER_PARAM_API_TYPE,
  11:     MPV_RENDER_PARAM_FLIP_Y, MPV_RENDER_PARAM_OPENGL_FBO,
  12:     MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, MPV_RENDER_PARAM_SKIP_RENDERING,
  13:     MPV_RENDER_UPDATE_FRAME,
  14: };
  15: use super::super::gl;
  16: use super::super::gl::GlContext;
  17: use super::super::pipeline::{PresentPipeline, PumpOutcome};
  18: use super::requests;
  19: use super::super::shared::{RenderHost, SharedState};
  20: 
  21: /// Bound for holding the first frame of a load while the surface cannot
  22: /// present it (see `pump_frames`): a surface that never becomes presentable
  23: /// (the Now Playing overlay is never opened) must degrade to the old
  24: /// skip-render behavior instead of holding the frame â€” and the video timing
  25: /// â€” forever. 2s is far above the mount-then-loadfile window of a normal
  26: /// audio -> video switch (the surface mounts before the loadfile even
  27: /// starts) and far below any user-visible stall.
  28: const FIRST_FRAME_HOLD_TIMEOUT: Duration = Duration::from_secs(2);
  29: 
  30: /// Emit one sync/present cost aggregate every N frames (300 â‰ˆ 5s at 60fps,
  31: /// 12.5s at 24fps): enough to judge the glFinish/present cost on the target
  32: /// GPU without per-frame info log spam.
  33: const COST_LOG_INTERVAL_FRAMES: u32 = 300;
  34: 
  35: #[derive(Debug, Clone, Copy, PartialEq, Eq)]
  36: struct CostSummary {
  37:     frames: u32,
  38:     present_frames: u32,
  39:     sync_avg: Duration,
  40:     sync_max: Duration,
  41:     present_avg: Duration,
  42:     present_max: Duration,
  43: }
  44: 
  45: /// Rolling window over sync (glFinish) and present (DComp Draw+Commit) cost.
  46: /// Pure and GPU-free so its averaging/reset behavior is unit-tested.
  47: struct CostWindow {
  48:     interval_frames: u32,
  49:     frames: u32,
  50:     present_frames: u32,
  51:     sync_total: Duration,
  52:     sync_max: Duration,
  53:     present_total: Duration,
  54:     present_max: Duration,
  55: }
  56: 
  57: impl CostWindow {
  58:     fn new(interval_frames: u32) -> Self {
  59:         Self {
  60:             interval_frames,
  61:             frames: 0,
  62:             present_frames: 0,
  63:             sync_total: Duration::ZERO,
  64:             sync_max: Duration::ZERO,
  65:             present_total: Duration::ZERO,
  66:             present_max: Duration::ZERO,
  67:         }
  68:     }
  69: 
  70:     fn record(&mut self, sync: Duration, present: Option<Duration>) -> Option<CostSummary> {
  71:         self.frames += 1;
  72:         self.sync_total += sync;
  73:         if sync > self.sync_max {
  74:             self.sync_max = sync;
  75:         }
  76:         if let Some(present) = present {
  77:             self.present_frames += 1;
  78:             self.present_total += present;
  79:             if present > self.present_max {
  80:                 self.present_max = present;
  81:             }
  82:         }
  83:         if self.frames < self.interval_frames.max(1) {
  84:             return None;
  85:         }
  86:         let present_avg = if self.present_frames == 0 {
  87:             Duration::ZERO
  88:         } else {
  89:             self.present_total / self.present_frames
  90:         };
  91:         let summary = CostSummary {
  92:             frames: self.frames,
  93:             present_frames: self.present_frames,
  94:             sync_avg: self.sync_total / self.frames,
  95:             sync_max: self.sync_max,
  96:             present_avg,
  97:             present_max: self.present_max,
  98:         };
  99:         *self = Self::new(self.interval_frames);
 100:         Some(summary)
 101:     }
 102: }
 103: 
 104: /// The render thread's state: everything GL and every mpv render API call
 105: /// lives here, and is only ever touched on the render thread.
 106: ///
 107: /// Field order is load-bearing: `present` drops BEFORE `gl_context` so the
 108: /// interop unregister and the DComp/D3D release happen while the GL context
 109: /// is still current (spec Â§18 teardown order).
 110: pub(super) struct RenderThreadState {
 111:     pub(super) api: RenderApi,
 112:     pub(super) present: Option<PresentPipeline>,
 113:     pub(super) gl_context: GlContext,
 114:     pub(super) render_ctx: *mut MpvRenderContext,
 115:     /// Set by `apply_set_rect` after a size-driven rebuild left the GL FBO and
 116:     /// the DComp surface with no content. The next pump must run one
 117:     /// render+present even without an `MPV_RENDER_UPDATE_FRAME` flag â€” that is
 118:     /// the whole point (render.h: "The renderer will reconfigure itself every
 119:     /// time the target surface configuration (such as size) is changed", and
 120:     /// "If no new frame is available, the previous frame is redrawn"). Without
 121:     /// it a resize while paused/buffering never repaints and the video area
 122:     /// stays black until the next frame arrives.
 123:     needs_repaint: bool,
 124:     /// Since when the first frame of the current load has been held instead
 125:     /// of skip-rendered (see `pump_frames`). `None` = not holding. The hold
 126:     /// is bounded by `FIRST_FRAME_HOLD_TIMEOUT`; it is cleared as soon as a
 127:     /// frame is presented.
 128:     first_frame_hold_since: Option<Instant>,
 129:     /// Periodic glFinish / present cost aggregate (info level, every
 130:     /// `COST_LOG_INTERVAL_FRAMES` frames).
 131:     cost_window: CostWindow,
 132: }
 133: 
 134: impl RenderThreadState {
 135:     pub(super) fn init(
 136:         host: RenderHost,
 137:         dll_path: &Path,
 138:         width: u32,
 139:         height: u32,
 140:         hwnd: Option<usize>,
 141:     ) -> Result<Self, String> {
 142:         let api = RenderApi::load(dll_path).map_err(|load_error| load_error.to_string())?;
 143:         let gl_context = GlContext::create(width, height)?;
 144:         // The composition pipeline is created here, on the render thread,
 145:         // right after the GL context (wglDXOpenDeviceNV needs it current) and
 146:         // BEFORE the engine is handed out: an unavailable NV_DX_interop2 must
 147:         // fail engine creation, never degrade silently.
 148:         let present = match hwnd {
 149:             Some(raw_hwnd) => Some(PresentPipeline::new(raw_hwnd, &gl_context, width, height)?),
 150:             None => None,
 151:         };
 152:         let mut init_params = MpvOpenglInitParams {
 153:             get_proc_address: gl::gl_get_proc_address,
 154:             get_proc_address_ctx: gl_context.proc_address_ctx(),
 155:         };
 156:         let advanced: c_int = 1;
 157:         let mut params = [
 158:             MpvRenderParam {
 159:                 param_type: MPV_RENDER_PARAM_API_TYPE,
 160:                 data: c"opengl".as_ptr() as *mut c_void,
 161:             },
 162:             MpvRenderParam {
 163:                 param_type: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
 164:                 data: (&mut init_params as *mut MpvOpenglInitParams).cast(),
 165:             },
 166:             MpvRenderParam {
 167:                 param_type: MPV_RENDER_PARAM_ADVANCED_CONTROL,
 168:                 data: (&advanced as *const c_int).cast_mut().cast(),
 169:             },
 170:             MpvRenderParam { param_type: 0, data: ptr::null_mut() },
 171:         ];
 172:         let mut render_ctx: *mut MpvRenderContext = ptr::null_mut();
 173:         // SAFETY: the mpv handle is live (the engine keeps it alive until
 174:         // after this thread has stopped); the params array is zero-terminated
 175:         // and every pointed-to value outlives the call; the GL context is
 176:         // current on this thread, as the OpenGL backend requires.
 177:         let code = unsafe { (api.create)(&mut render_ctx, host.0, params.as_mut_ptr()) };
 178:         if code < 0 {
 179:             return Err(format!(
 180:                 "mpv_render_context_create failed ({}, code {code})",
 181:                 error_message(&api, code)
 182:             ));
 183:         }
 184:         if render_ctx.is_null() {
 185:             return Err("mpv_render_context_create returned success but no context".to_string());
 186:         }
 187:         Ok(RenderThreadState {
 188:             api,
 189:             present,
 190:             gl_context,
 191:             render_ctx,
 192:             needs_repaint: false,
 193:             first_frame_hold_since: None,
 194:             cost_window: CostWindow::new(COST_LOG_INTERVAL_FRAMES),
 195:         })
 196:     }
 197: 
 198:     /// Presentation order mirrors the NV_DX_interop spec's own sample loop:
 199:     /// `lock -> GL renders -> glFinish -> unlock -> D3D copies` (GL may only
 200:     /// touch the registered texture while locked, and the queued GL writes
 201:     /// must COMPLETE before the hand-off â€” `glFinish`, not a mere flush, so
 202:     /// the D3D copy can never race unfinished GL rendering).
 203:     /// `mpv_render_context_report_swap` is called exactly once AFTER the
 204:     /// present attempt (or after a skip/headless render), never before sync,
 205:     /// unlock or present: DirectComposition's `Commit` is async and DWM
 206:     /// composes at vblank, so reporting the flip after the successful Commit
 207:     /// is the actual present point libmpv's timing model expects.
 208:     /// Hidden/collapsed frames render with
 209:     /// MPV_RENDER_PARAM_SKIP_RENDERING so playback timing keeps running
 210:     /// without touching the texture â€” EXCEPT the first frame of a load, which
 211:     /// is HELD instead (see below): a skipped frame counts as rendered
 212:     /// (render.h), so skip-rendering the first frame would lose the video's
 213:     /// first picture before the surface ever shows it. A headless engine (no
 214:     /// composition pipeline, S2 tests) always renders normally â€” skipping
 215:     /// there would leave the FBO black.
 216:     ///
 217:     /// `first_frame_presented` is whether a frame has already been presented
 218:     /// for the current media load (the render loop passes the shared
 219:     /// one-shot first-frame signal, re-armed on every `loadfile`): it is
 220:     /// what separates "the first frame is still owed" from the steady state
 221:     /// where skip-rendering while hidden is the correct behavior (S3-04).
 222:     ///
 223:     /// A pending `needs_repaint` also drives the pump without an update flag:
 224:     /// render.h documents that a render call after a target-surface change
 225:     /// reconfigures the renderer and redraws the previous frame even when no
 226:     /// new frame is available, which is exactly what repaints a paused frame
 227:     /// after a resize rebuilt the FBO and the DComp surface.
 228:     pub(super) fn pump_frames(&mut self, first_frame_presented: bool) -> PumpOutcome {
 229:         // SAFETY: render context is valid; called on the owning thread with
 230:         // the GL context current.
 231:         let flags = unsafe { (self.api.update)(self.render_ctx) };
 232:         let has_frame = flags & MPV_RENDER_UPDATE_FRAME != 0;
 233:         if !has_frame && !self.needs_repaint {
 234:             return PumpOutcome::default();
 235:         }
 236:         let skip_for_hidden = match self.present.as_ref() {
 237:             None => false, // headless: keep rendering into the FBO (S2 behavior)
 238:             Some(present) => !present.can_present(),
 239:         };
 240:         if skip_for_hidden && !first_frame_presented {
 241:             // Audio -> video, first frame of the load: the surface cannot
 242:             // present yet (hidden, or no rect), and a skip-render here would
 243:             // CONSUME this frame â€” render.h: "the render API will consider
 244:             // this frame as having been rendered" â€” so the video's first
 245:             // picture is gone before the surface ever shows it. Hold it
 246:             // instead: return without rendering and keep `needs_repaint`
 247:             // armed, so the next pump renders it once the surface is
 248:             // presentable. `update()` above still runs on every pump and the
 249:             // 250ms safety-net loop keeps calling this, so the loop cannot
 250:             // stall â€” and the hold is bounded by FIRST_FRAME_HOLD_TIMEOUT,
 251:             // after which the old skip behavior resumes so playback timing
 252:             // keeps running even if the surface never becomes presentable.
 253:             // (Whether the frame truly stays queued while never rendered is
 254:             // undocumented in render.h â€” the bound plus the frontend
 255:             // video-output watchdog's reload are what make a wrong guess
 256:             // here degrade to the old behavior instead of a wedge.)
 257:             let hold_since = *self
 258:                 .first_frame_hold_since
 259:                 .get_or_insert_with(Instant::now);
 260:             if hold_since.elapsed() < FIRST_FRAME_HOLD_TIMEOUT {
 261:                 self.needs_repaint = true;
 262:                 return PumpOutcome::default();
 263:             }
 264:             // Hold expired: fall through to the skip-render below.
 265:             self.first_frame_hold_since = None;
 266:         }
 267:         let mut ops = FrameIo {
 268:             api: &self.api,
 269:             gl_context: &self.gl_context,
 270:             render_ctx: self.render_ctx,
 271:             present: self.present.as_ref(),
 272:         };
 273:         if skip_for_hidden {
 274:             return match run_skip_frame(&mut ops) {
 275:                 Ok(()) => PumpOutcome { rendered: true, presented: false },
 276:                 Err(message) => {
 277:                     log::error!("[player] {message}");
 278:                     PumpOutcome::default()
 279:                 }
 280:             };
 281:         }
 282:         if self.present.is_none() {
 283:             // Headless engine: render into the FBO, nothing to present. The
 284:             // render consumed a frame, so report_swap releases libmpv's flip
 285:             // wait exactly once right after the render call.
 286:             return match run_headless_frame(&mut ops) {
 287:                 Ok(()) => PumpOutcome { rendered: true, presented: false },
 288:                 Err(message) => {
 289:                     log::error!("[player] {message}");
 290:                     PumpOutcome::default()
 291:                 }
 292:             };
 293:         }
 294:         if let Err(lock_error) = ops.lock() {
 295:             log::error!(
 296:                 "[player] interop lock failed; skipping this frame instead of touching unlocked storage: {lock_error}"
 297:             );
 298:             // Lock failed so the FBO was never written: skip-render still
 299:             // consumes the frame and needs report_swap once, without finish/
 300:             // unlock/present touching the unlocked storage.
 301:             return match run_skip_frame(&mut ops) {
 302:                 Ok(()) => PumpOutcome { rendered: true, presented: false },
 303:                 Err(message) => {
 304:                     log::error!("[player] {message}");
 305:                     PumpOutcome::default()
 306:                 }
 307:             };
 308:         }
 309:         let attempt = run_presented_frame(&mut ops);
 310:         if let Some(message) = &attempt.render_error {
 311:             log::error!("[player] {message}");
 312:         }
 313:         if let Some(error) = &attempt.unlock_error {
 314:             log::error!("[player] interop unlock failed: {error}");
 315:         }
 316:         if !attempt.rendered_ok {
 317:             return PumpOutcome { rendered: false, presented: false };
 318:         }
 319:         if let Some(summary) = self.cost_window.record(attempt.sync_cost, attempt.present_cost) {
 320:             log::info!(
 321:                 "[player][present] module=player::render/present sync avg_us={} max_us={} present avg_us={} max_us={} frames={} present_frames={}",
 322:                 summary.sync_avg.as_micros(),
 323:                 summary.sync_max.as_micros(),
 324:                 summary.present_avg.as_micros(),
 325:                 summary.present_max.as_micros(),
 326:                 summary.frames,
 327:                 summary.present_frames,
 328:             );
 329:         }
 330:         if attempt.presented_ok {
 331:             self.needs_repaint = false;
 332:             self.first_frame_hold_since = None;
 333:             PumpOutcome { rendered: true, presented: true }
 334:         } else {
 335:             // The repaint attempt reached the present stage. Clear the
 336:             // flag ONLY once a frame was actually presented: a failed
 337:             // present must not consume the repaint, or the first frame
 338:             // lost to a transient present failure never gets a second
 339:             // chance. The one exception is the steady state (a frame was
 340:             // already presented for this load): there the old rule holds
 341:             // and the flag is cleared even on a present error, so a
 342:             // persistent failure cannot turn into a per-tick error log â€”
 343:             // the next rebuild/frame re-arms it.
 344:             if attempt.present_attempted {
 345:                 if let Some(present_error) = &attempt.present_error {
 346:                     if first_frame_presented {
 347:                         self.needs_repaint = false;
 348:                     }
 349:                     log::error!("[player] DComp present failed: {present_error}");
 350:                 }
 351:             }
 352:             PumpOutcome { rendered: true, presented: false }
 353:         }
 354:     }
 355: }
 356: 
 357: /// One `mpv_render_context_render` call. `skip` = MPV_RENDER_PARAM_SKIP_RENDERING
 358: /// (the FBO target is ignored; render.h: the frame still counts as rendered and
 359: /// the normal report_swap rule applies). FLIP_Y stays 0: no flip is needed
 360: /// anywhere â€” mpv already writes the frame top-down into the FBO memory, the
 361: /// same row order D3D11/DirectComposition display (gl.rs # Orientation has the
 362: /// full chain).
 363: ///
 364: /// Deliberately does NOT call `mpv_render_context_report_swap`: a frame is
 365: /// only flipped after it has been synced, unlocked and presented (see
 366: /// `run_presented_frame` / `run_skip_frame` / `run_headless_frame`).
 367: fn render_frame(
 368:     api: &RenderApi,
 369:     gl_context: &GlContext,
 370:     render_ctx: *mut MpvRenderContext,
 371:     skip: bool,
 372: ) -> Result<(), String> {
 373:     let fbo = MpvOpenglFbo {
 374:         fbo: gl_context.framebuffer(),
 375:         w: gl_context.width() as c_int,
 376:         h: gl_context.height() as c_int,
 377:         internal_format: gl::GL_RGBA8 as c_int,
 378:     };
 379:     let flip_y: c_int = 0;
 380:     let skip_flag: c_int = if skip { 1 } else { 0 };
 381:     let mut params = [
 382:         MpvRenderParam {
 383:             param_type: MPV_RENDER_PARAM_OPENGL_FBO,
 384:             data: (&fbo as *const MpvOpenglFbo).cast_mut().cast(),
 385:         },
 386:         MpvRenderParam {
 387:             param_type: MPV_RENDER_PARAM_FLIP_Y,
 388:             data: (&flip_y as *const c_int).cast_mut().cast(),
 389:         },
 390:         MpvRenderParam {
 391:             param_type: MPV_RENDER_PARAM_SKIP_RENDERING,
 392:             data: (&skip_flag as *const c_int).cast_mut().cast(),
 393:         },
 394:         MpvRenderParam { param_type: 0, data: ptr::null_mut() },
 395:     ];
 396:     // SAFETY: render context valid; params outlive the call; GL current.
 397:     // This call may block up to `video-timing-offset` (default 50ms) to
 398:     // pace frames to the display clock â€” no lock is held here.
 399:     let code = unsafe { (api.render)(render_ctx, params.as_mut_ptr()) };
 400:     if code < 0 {
 401:         return Err(format!(
 402:             "mpv_render_context_render failed ({}, code {code})",
 403:             error_message(api, code)
 404:         ));
 405:     }
 406:     Ok(())
 407: }
 408: 
 409: /// One frame's external GPU/GL/present operations. The ordering logic below is
 410: /// generic over this trait so unit tests can drive it with a recorder and
 411: /// assert the exact sequence (and report_swap count) without a GPU.
 412: trait FrameOps {
 413:     fn lock(&mut self) -> Result<(), String>;
 414:     fn render(&mut self, skip: bool) -> Result<(), String>;
 415:     /// Complete the GL writes and return how long the completion sync took.
 416:     fn finish(&mut self) -> Duration;
 417:     fn unlock(&mut self) -> Result<(), String>;
 418:     fn present(&mut self) -> Result<(), String>;
 419:     fn report_swap(&mut self);
 420: }
 421: 
 422: /// Real GPU implementation of `FrameOps` bound to the render thread's state.
 423: struct FrameIo<'a> {
 424:     api: &'a RenderApi,
 425:     gl_context: &'a GlContext,
 426:     render_ctx: *mut MpvRenderContext,
 427:     present: Option<&'a PresentPipeline>,
 428: }
 429: 
 430: impl FrameOps for FrameIo<'_> {
 431:     fn lock(&mut self) -> Result<(), String> {
 432:         match self.present {
 433:             Some(present) => present.lock(),
 434:             None => Err("presentation pipeline unavailable".to_string()),
 435:         }
 436:     }
 437: 
 438:     fn render(&mut self, skip: bool) -> Result<(), String> {
 439:         render_frame(self.api, self.gl_context, self.render_ctx, skip)
 440:     }
 441: 
 442:     fn finish(&mut self) -> Duration {
 443:         let started = Instant::now();
 444:         self.gl_context.finish();
 445:         started.elapsed()
 446:     }
 447: 
 448:     fn unlock(&mut self) -> Result<(), String> {
 449:         match self.present {
 450:             Some(present) => present.unlock(),
 451:             None => Err("presentation pipeline unavailable".to_string()),
 452:         }
 453:     }
 454: 
 455:     fn present(&mut self) -> Result<(), String> {
 456:         match self.present {
 457:             Some(present) => present.present(),
 458:             None => Err("presentation pipeline unavailable".to_string()),
 459:         }
 460:     }
 461: 
 462:     fn report_swap(&mut self) {
 463:         // SAFETY: render context valid; called on the owning render thread
 464:         // with the GL context current, exactly once per consumed frame.
 465:         unsafe { (self.api.report_swap)(self.render_ctx) };
 466:     }
 467: }
 468: 
 469: /// Outcome of one visible frame through `run_presented_frame`. `present_cost`
 470: /// is `Some` only when a present attempt was actually made.
 471: struct PresentedFrame {
 472:     rendered_ok: bool,
 473:     presented_ok: bool,
 474:     present_attempted: bool,
 475:     render_error: Option<String>,
 476:     unlock_error: Option<String>,
 477:     present_error: Option<String>,
 478:     sync_cost: Duration,
 479:     present_cost: Option<Duration>,
 480: }
 481: 
 482: /// A rendered frame that cannot be presented (hidden/minimized, or interop
 483: /// lock failure fallback): render with SKIP_RENDERING, then report_swap once
 484: /// (render.h: a skipped frame still counts as rendered and still follows the
 485: /// report_swap rule). No GL completion sync, unlock or present runs because
 486: /// nothing was written to the shared texture.
 487: fn run_skip_frame(ops: &mut impl FrameOps) -> Result<(), String> {
 488:     ops.render(true)?;
 489:     ops.report_swap();
 490:     Ok(())
 491: }
 492: 
 493: /// Headless render (no composition pipeline): render into the FBO, then
 494: /// report_swap once â€” there is no present attempt, and libmpv's flip wait must
 495: /// still be released exactly as before.
 496: fn run_headless_frame(ops: &mut impl FrameOps) -> Result<(), String> {
 497:     ops.render(false)?;
 498:     ops.report_swap();
 499:     Ok(())
 500: }
 501: 
 502: /// The visible rendered frame order:
 503: /// lock -> mpv render -> glFinish -> unlock -> DComp present -> report_swap.
 504: ///
 505: /// `report_swap` is called exactly once whenever `mpv_render_context_render`
 506: /// succeeded: after `present()` whether it succeeded or failed (so the failed
 507: /// attempt still releases libmpv's flip wait instead of stalling playback),
 508: /// or after a failed unlock when no present attempt could run. It is never
 509: /// called before glFinish/unlock/present, and never twice. A failed render
 510: /// produces neither present nor report_swap.
 511: fn run_presented_frame(ops: &mut impl FrameOps) -> PresentedFrame {
 512:     let (rendered_ok, render_error) = match ops.render(false) {
 513:         Ok(()) => (true, None),
 514:         Err(message) => (false, Some(message)),
 515:     };
 516:     // WHY GL COMPLETION BEFORE UNLOCK â€” do not downgrade to glFlush:
 517:     // mpv only ENQUEUES GL commands; glFlush merely submits them and returns
 518:     // while the GPU may still be writing the shared interop texture. Unlock
 519:     // hands that texture to D3D, whose CopySubresourceRegion runs next: if the
 520:     // GL writes have not completed the copy reads a torn/partial frame (or
 521:     // black). glFinish guarantees completion before wglDXUnlockObjectsNV. The
 522:     // sync runs after render and before unlock only; the skip/headless paths
 523:     // never reach it.
 524:     let sync_cost = ops.finish();
 525:     let unlocked = ops.unlock();
 526:     let unlock_error = unlocked.err();
 527:     let mut presented_ok = false;
 528:     let mut present_attempted = false;
 529:     let mut present_error = None;
 530:     let mut present_cost = None;
 531:     if rendered_ok && unlock_error.is_none() {
 532:         present_attempted = true;
 533:         let started = Instant::now();
 534:         match ops.present() {
 535:             Ok(()) => presented_ok = true,
 536:             Err(error) => present_error = Some(error),
 537:         }
 538:         present_cost = Some(started.elapsed());
 539:     }
 540:     if rendered_ok {
 541:         ops.report_swap();
 542:     }
 543:     PresentedFrame {
 544:         rendered_ok,
 545:         presented_ok,
 546:         present_attempted,
 547:         render_error,
 548:         unlock_error,
 549:         present_error,
 550:         sync_cost,
 551:         present_cost,
 552:     }
 553: }
 554: 
 555: impl Drop for RenderThreadState {
 556:     fn drop(&mut self) {
 557:         if !self.render_ctx.is_null() {
 558:             // SAFETY: on the render thread with the GL context current; the
 559:             // engine joined this thread (teardown hook) before mpv_destroy, so
 560:             // freeing here cannot race the core's destruction.
 561:             unsafe { (self.api.free)(self.render_ctx) };
 562:             self.render_ctx = ptr::null_mut();
 563:         }
 564:         // The GlContext drop then deletes the GL objects, drops WGL/DC and
 565:         // destroys the anchor window (spec Â§18 order).
 566:     }
 567: }
 568: 
 569: /// Apply a frontend rect request on the render thread: resize the GL FBO +
 570: /// interop registration + DComp surface when the size changed, then the DIP
 571: /// offsets. Mirrors the applied values into the shared state (test/diagnostic
 572: /// readback). A failure logs and leaves the pipeline in its last good state â€”
 573: /// the rect request is retried by the next frontend update.
 574: pub(super) fn apply_set_rect(
 575:     state: &mut RenderThreadState,
 576:     x: i32,
 577:     y: i32,
 578:     w: u32,
 579:     h: u32,
 580:     shared: &SharedState,
 581: ) {
 582:     let Some(present) = state.present.as_mut() else {
 583:         log::debug!("[player] set_rect {x},{y} {w}x{h}: headless render, nothing to present");
 584:         return;
 585:     };
 586:     if requests::needs_size_sync(present.composition.size(), (w, h)) {
 587:         let from = present.composition.size();
 588:         // Why the early return: a failed rebuild leaves the GL FBO and the
 589:         // interop texture at the OLD size. Applying the rect anyway would
 590:         // recreate the DComp surface at the NEW size, and the next present
 591:         // would copy a frame sized for the OLD geometry into the NEW one â€”
 592:         // a silently "successful" present that shows stale content. Stopping
 593:         // here keeps
 594:         // the pipeline internally consistent; the next frontend update retries.
 595:         if let Err(message) = present.refresh_size(&mut state.gl_context, w, h) {
 596:             log::error!(
 597:                 "[player] composition resize from {from:?} to {w}x{h} failed: {message} (rect not applied; the pipeline keeps its last good size)"
 598:             );
 599:             return;
 600:         }
 601:         // A size-driven rebuild reallocates the GL FBO storage and swaps in a
 602:         // fresh (empty) DComp surface. When no new frame is flowing (paused /
 603:         // buffering), no update flag will ever drive a present, so the next
 604:         // pump must repaint once off the back of the rebuild (render.h: a
 605:         // render call after a target-size change reconfigures the renderer and
 606:         // redraws the previous frame).
 607:         state.needs_repaint = true;
 608:         log::info!("[player][diag] rect size {from:?} -> ({w}, {h}): FBO + interop + DComp surface rebuilt");
 609:     }
 610:     if let Err(message) = present.set_rect(x, y, w, h) {
 611:         log::error!("[player] composition rect {x},{y} {w}x{h} failed: {message}");
 612:     }
 613:     let mut inner = shared.lock();
 614:     inner.present_scale = Some(present.composition.dpi_scale());
 615:     inner.present_surface_size = Some(present.composition.size());
 616:     inner.present_visual_rect_dip = Some(present.composition.visual_rect_dip());
 617: }
 618: 
 619: /// Apply a visibility request: `SetContent(surface | null)` + commit.
 620: pub(super) fn apply_set_visible(state: &mut RenderThreadState, visible: bool) {
 621:     let Some(present) = state.present.as_mut() else {
 622:         log::debug!("[player] set_visible({visible}): headless render, nothing to present");
 623:         return;
 624:     };
 625:     if let Err(message) = present.set_visible(visible) {
 626:         log::error!("[player] composition visible={visible} failed: {message}");
 627:     }
 628:     if visible {
 629:         // Defensive and shared with the retarget path: `SetContent` only marks
 630:         // the surface as presentable â€” it does not itself force a render when
 631:         // playback is paused and no update flag follows. Re-arming the repaint
 632:         // makes the next pump redraw the preserved FBO frame instead of
 633:         // leaving the just-shown surface empty. Harmless on a normal frame
 634:         // (the update flag already drives that pump).
 635:         state.needs_repaint = true;
 636:     }
 637: }
 638: 
 639: /// What happened to the rollback attempt after a failed retarget create.
 640: #[derive(Debug, Clone, Copy, PartialEq, Eq)]
 641: pub(in crate::player::render) enum RollbackResult {
 642:     Restored,
 643:     Failed,
 644: }
 645: 
 646: /// Decide the typed outcome of a failed retarget from the two facts the render
 647: /// thread actually knows. Pure and GPU-free so the table is pinned by a unit
 648: /// test: only a rebuilt OLD target can present video again (`RolledBack`);
 649: /// anything else leaves `state.present = None` (`Detached`).
 650: pub(in crate::player::render) fn failure_outcome(
 651:     old_hwnd: usize,
 652:     rollback: RollbackResult,
 653: ) -> RetargetOutcome {
 654:     match (old_hwnd != 0, rollback) {
 655:         (true, RollbackResult::Restored) => RetargetOutcome::RolledBack,
 656:         // A failed rollback (and the no-previous-target case) leaves no
 657:         // pipeline behind: `state.present` is None either way.
 658:         _ => RetargetOutcome::Detached,
 659:     }
 660: }
 661: 
 662: /// Reset the shared presentation diagnostics that describe the live pipeline's
 663: /// last applied geometry. A retarget drops that pipeline and both outcomes
 664: /// (success and rollback) restart hidden at rect 0,0,0,0, so the old numbers
 665: /// must not survive either branch and describe a tree that no longer exists.
 666: fn clear_present_diagnostics(shared: &SharedState) {
 667:     let mut inner = shared.lock();
 668:     inner.present_surface_size = None;
 669:     inner.present_scale = None;
 670:     inner.present_visual_rect_dip = None;
 671: }
 672: 
 673: /// Retarget the presentation to a different HWND on the render thread.
 674: ///
 675: /// Transaction (the order is load-bearing):
 676: /// 1. Take the old pipeline out of `state` and DROP it completely before
 677: ///    creating anything for the new HWND. `PresentPipeline` drops its fields in
 678: ///    declaration order: the interop object is unregistered first (while the
 679: ///    GL context is still current), then `wglDXCloseDeviceNV` closes the
 680: ///    interop device, then `Composition` releases the old D3D11 device/context,
 681: ///    DComp target/visual/surface and finally uninitializes COM. Nothing of
 682: ///    the old tree survives this `drop`, so the visual is never rooted in two
 683: ///    DComp target trees at once and repeated main <-> pip switches cannot
 684: ///    leak D3D/DComp/interop objects.
 685: /// 2. Create the new pipeline for `hwnd`, start it hidden at rect 0,0,0,0 and
 686: ///    clear the shared diagnostics (the old geometry is gone in every
 687: ///    outcome).
 688: /// 3. If creation fails, recreate a pipeline for the old HWND (rollback). That
 689: ///    tree was emptied in step 1 too, so the rollback never adds a second
 690: ///    visual: it either restores exactly one target or leaves none.
 691: ///
 692: /// `needs_repaint` is armed on success AND on a successful rollback: the new
 693: /// DComp surface carries no frame. While the pipeline is hidden the pump keeps
 694: /// the flag armed; the first pump after the new owner makes the content
 695: /// visible then redraws the last FBO frame even when playback is paused.
 696: pub(super) fn apply_retarget(
 697:     state: &mut RenderThreadState,
 698:     hwnd: usize,
 699:     reply: mpsc::Sender<RetargetOutcome>,
 700:     shared: &SharedState,
 701: ) {
 702:     let gl_width = state.gl_context.width();
 703:     let gl_height = state.gl_context.height();
 704: 
 705:     // Capture everything needed from the old pipeline BEFORE dropping it.
 706:     let old_present = state.present.take();
 707:     let old_hwnd = old_present.as_ref().map(|p| p.composition.hwnd().0 as usize).unwrap_or(0);
 708:     let old_size = old_present.as_ref().map(|p| p.composition.size()).unwrap_or((gl_width, gl_height));
 709:     // Full, synchronous teardown (unregister -> close device -> release the old
 710:     // target/visual/surface -> CoUninitialize). Only a fully released old tree
 711:     // may be followed by a new pipeline; otherwise both targets would exist.
 712:     drop(old_present);
 713:     // The dropped pipeline's geometry no longer describes anything on screen.
 714:     // Both the success and the rollback branch restart hidden at 0,0,0,0, so
 715:     // this single reset covers both exactly like the former success-only one.
 716:     clear_present_diagnostics(shared);
 717: 
 718:     let width = if old_size.0 > 0 { old_size.0 } else { gl_width.max(1) };
 719:     let height = if old_size.1 > 0 { old_size.1 } else { gl_height.max(1) };
 720: 
 721:     match PresentPipeline::new(hwnd, &state.gl_context, width, height) {
 722:         Ok(mut new_present) => {
 723:             // Reset geometry/visibility: hidden until the new owner supplies a rect.
 724:             let _ = new_present.set_visible(false);
 725:             let _ = new_present.set_rect(0, 0, 0, 0);
 726:             state.present = Some(new_present);
 727:             // Fresh DComp surface with no content: keep the repaint armed so
 728:             // the last frame is redrawn after the new owner shows it.
 729:             state.needs_repaint = true;
 730:             log::info!("[player] presentation retargeted to hwnd {hwnd}");
 731:             let _ = reply.send(RetargetOutcome::Retargeted);
 732:         }
 733:         Err(create_error) => {
 734:             // Exactly one native end state survives a failed create, decided
 735:             // by `failure_outcome` (single source of truth for the table).
 736:             let outcome;
 737:             log::error!("[player] retarget to {hwnd} failed: {create_error}; attempting rollback to {old_hwnd}");
 738:             if old_hwnd != 0 {
 739:                 match PresentPipeline::new(old_hwnd, &state.gl_context, width, height) {
 740:                     Ok(mut rolled_back) => {
 741:                         let _ = rolled_back.set_visible(false);
 742:                         let _ = rolled_back.set_rect(0, 0, 0, 0);
 743:                         state.present = Some(rolled_back);
 744:                         // Same contract as the success path: the rolled-back
 745:                         // surface is a fresh, empty one. Arm the repaint so the
 746:                         // replayed geometry/visibility (player/mod.rs restores
 747:                         // them on failure) shows the last frame even if paused.
 748:                         state.needs_repaint = true;
 749:                         log::info!(
 750:                             "[player] presentation rolled back to hwnd {old_hwnd}; the restored surface repaints on the next visible pump"
 751:                         );
 752:                         outcome = failure_outcome(old_hwnd, RollbackResult::Restored);
 753:                     }
 754:                     Err(rollback_error) => {
 755:                         log::error!(
 756:                             "[player] LOUD: retarget to {hwnd} failed AND rollback to {old_hwnd} failed: {rollback_error}; presentation is detached (state.present = None), playback continues without video output"
 757:                         );
 758:                         state.present = None;
 759:                         outcome = failure_outcome(old_hwnd, RollbackResult::Failed);
 760:                     }
 761:                 }
 762:             } else {
 763:                 log::error!(
 764:                     "[player] LOUD: retarget to {hwnd} failed with no previous target to roll back to: {create_error}; presentation stays detached (state.present = None)"
 765:                 );
 766:                 state.present = None;
 767:                 outcome = failure_outcome(old_hwnd, RollbackResult::Failed);
 768:             }
 769:             let _ = reply.send(outcome);
 770:         }
 771:     }
 772: }
 773: 
 774: #[cfg(test)]
 775: mod tests {
 776:     use super::*;
 777:     use std::time::Duration;
 778: 
 779:     #[derive(Debug, Clone, Copy, PartialEq, Eq)]
 780:     enum Op {
 781:         Lock,
 782:         RenderSkip,
 783:         Render,
 784:         Finish,
 785:         Unlock,
 786:         Present,
 787:         ReportSwap,
 788:     }
 789: 
 790:     struct Recorder {
 791:         ops: Vec<Op>,
 792:         lock_result: Result<(), String>,
 793:         render_result: Result<(), String>,
 794:         unlock_result: Result<(), String>,
 795:         present_result: Result<(), String>,
 796:     }
 797: 
 798:     impl Recorder {
 799:         fn ok() -> Self {
 800:             Self {
 801:                 ops: Vec::new(),
 802:                 lock_result: Ok(()),
 803:                 render_result: Ok(()),
 804:                 unlock_result: Ok(()),
 805:                 present_result: Ok(()),
 806:             }
 807:         }
 808: 
 809:         fn report_swaps(&self) -> usize {
 810:             self.ops.iter().filter(|op| **op == Op::ReportSwap).count()
 811:         }
 812:     }
 813: 
 814:     impl FrameOps for Recorder {
 815:         fn lock(&mut self) -> Result<(), String> {
 816:             self.ops.push(Op::Lock);
 817:             self.lock_result.clone()
 818:         }
 819: 
 820:         fn render(&mut self, skip: bool) -> Result<(), String> {
 821:             self.ops.push(if skip { Op::RenderSkip } else { Op::Render });
 822:             self.render_result.clone()
 823:         }
 824: 
 825:         fn finish(&mut self) -> Duration {
 826:             self.ops.push(Op::Finish);
 827:             Duration::from_micros(5)
 828:         }
 829: 
 830:         fn unlock(&mut self) -> Result<(), String> {
 831:             self.ops.push(Op::Unlock);
 832:             self.unlock_result.clone()
 833:         }
 834: 
 835:         fn present(&mut self) -> Result<(), String> {
 836:             self.ops.push(Op::Present);
 837:             self.present_result.clone()
 838:         }
 839: 
 840:         fn report_swap(&mut self) {
 841:             self.ops.push(Op::ReportSwap);
 842:         }
 843:     }
 844: 
 845:     #[test]
 846:     fn presented_frame_syncs_then_presents_then_reports_swap_once() {
 847:         let mut recorder = Recorder::ok();
 848:         let result = run_presented_frame(&mut recorder);
 849:         assert_eq!(
 850:             recorder.ops,
 851:             vec![Op::Render, Op::Finish, Op::Unlock, Op::Present, Op::ReportSwap]
 852:         );
 853:         assert!(result.rendered_ok);
 854:         assert!(result.presented_ok);
 855:         assert!(result.present_attempted);
 856:         assert_eq!(recorder.report_swaps(), 1);
 857:         assert_eq!(result.sync_cost, Duration::from_micros(5));
 858:     }
 859: 
 860:     #[test]
 861:     fn failed_present_still_reports_swap_exactly_once_after_the_attempt() {
 862:         let mut recorder = Recorder::ok();
 863:         recorder.present_result = Err("Commit failed".to_string());
 864:         let result = run_presented_frame(&mut recorder);
 865:         assert_eq!(
 866:             recorder.ops,
 867:             vec![Op::Render, Op::Finish, Op::Unlock, Op::Present, Op::ReportSwap]
 868:         );
 869:         assert!(result.rendered_ok);
 870:         assert!(!result.presented_ok);
 871:         assert!(result.present_attempted);
 872:         assert_eq!(result.present_error.as_deref(), Some("Commit failed"));
 873:         assert_eq!(recorder.report_swaps(), 1);
 874:     }
 875: 
 876:     #[test]
 877:     fn failed_unlock_never_presents_but_still_reports_swap_once() {
 878:         let mut recorder = Recorder::ok();
 879:         recorder.unlock_result = Err("unlock failed".to_string());
 880:         let result = run_presented_frame(&mut recorder);
 881:         assert_eq!(
 882:             recorder.ops,
 883:             vec![Op::Render, Op::Finish, Op::Unlock, Op::ReportSwap]
 884:         );
 885:         assert!(result.rendered_ok);
 886:         assert!(!result.presented_ok);
 887:         assert!(!result.present_attempted);
 888:         assert_eq!(result.unlock_error.as_deref(), Some("unlock failed"));
 889:         assert_eq!(recorder.report_swaps(), 1);
 890:     }
 891: 
 892:     #[test]
 893:     fn failed_render_never_presents_or_reports_swap() {
 894:         let mut recorder = Recorder::ok();
 895:         recorder.render_result = Err("render failed".to_string());
 896:         let result = run_presented_frame(&mut recorder);
 897:         assert_eq!(recorder.ops, vec![Op::Render, Op::Finish, Op::Unlock]);
 898:         assert!(!result.rendered_ok);
 899:         assert!(!result.presented_ok);
 900:         assert!(!result.present_attempted);
 901:         assert_eq!(recorder.report_swaps(), 0);
 902:     }
 903: 
 904:     #[test]
 905:     fn skip_and_headless_paths_report_swap_without_finish_or_present() {
 906:         let mut recorder = Recorder::ok();
 907:         assert!(run_skip_frame(&mut recorder).is_ok());
 908:         assert_eq!(recorder.ops, vec![Op::RenderSkip, Op::ReportSwap]);
 909: 
 910:         let mut recorder = Recorder::ok();
 911:         assert!(run_headless_frame(&mut recorder).is_ok());
 912:         assert_eq!(recorder.ops, vec![Op::Render, Op::ReportSwap]);
 913: 
 914:         let mut recorder = Recorder::ok();
 915:         recorder.render_result = Err("skip render failed".to_string());
 916:         assert!(run_skip_frame(&mut recorder).is_err());
 917:         assert_eq!(recorder.ops, vec![Op::RenderSkip]);
 918:         assert_eq!(recorder.report_swaps(), 0);
 919:     }
 920: 
 921:     #[test]
 922:     fn lock_failure_falls_back_to_skip_render_then_reports_swap_once() {
 923:         let mut recorder = Recorder::ok();
 924:         recorder.lock_result = Err("lock failed".to_string());
 925:         assert!(recorder.lock().is_err());
 926:         assert!(run_skip_frame(&mut recorder).is_ok());
 927:         assert_eq!(recorder.ops, vec![Op::Lock, Op::RenderSkip, Op::ReportSwap]);
 928:         assert_eq!(recorder.report_swaps(), 1);
 929:     }
 930: 
 931:     #[test]
 932:     fn cost_window_aggregates_avg_and_max_and_resets_each_interval() {
 933:         let mut window = CostWindow::new(3);
 934:         assert!(window
 935:             .record(Duration::from_micros(2), Some(Duration::from_micros(10)))
 936:             .is_none());
 937:         assert!(window
 938:             .record(Duration::from_micros(4), Some(Duration::from_micros(20)))
 939:             .is_none());
 940:         let summary = window
 941:             .record(Duration::from_micros(6), Some(Duration::from_micros(30)))
 942:             .expect("the interval boundary must emit one aggregate");
 943:         assert_eq!(summary.frames, 3);
 944:         assert_eq!(summary.present_frames, 3);
 945:         assert_eq!(summary.sync_avg, Duration::from_micros(4));
 946:         assert_eq!(summary.sync_max, Duration::from_micros(6));
 947:         assert_eq!(summary.present_avg, Duration::from_micros(20));
 948:         assert_eq!(summary.present_max, Duration::from_micros(30));
 949: 
 950:         assert!(window
 951:             .record(Duration::from_micros(1), Some(Duration::from_micros(1)))
 952:             .is_none());
 953:     }
 954: 
 955:     #[test]
 956:     fn cost_window_counts_a_frame_without_a_present_attempt() {
 957:         let mut window = CostWindow::new(2);
 958:         assert!(window.record(Duration::from_micros(10), None).is_none());
 959:         let summary = window
 960:             .record(Duration::from_micros(30), Some(Duration::from_micros(50)))
 961:             .expect("the second frame must emit the aggregate");
 962:         assert_eq!(summary.frames, 2);
 963:         assert_eq!(summary.present_frames, 1);
 964:         assert_eq!(summary.sync_avg, Duration::from_micros(20));
 965:         assert_eq!(summary.sync_max, Duration::from_micros(30));
 966:         assert_eq!(summary.present_avg, Duration::from_micros(50));
 967:         assert_eq!(summary.present_max, Duration::from_micros(50));
 968:     }
 969: }

================================================================
FILE: src-tauri/src/player/render/thread/loop.rs (196 lines)
================================================================
   1: use std::ffi::c_void;
   2: use std::path::PathBuf;
   3: use std::sync::atomic::Ordering;
   4: use std::sync::Arc;
   5: use std::thread::{self, JoinHandle};
   6: use std::time::{Duration, Instant};
   7: 
   8: use super::super::super::engine::EngineError;
   9: use super::super::shared::{on_render_update, PixelSample, RenderHost, Request, SharedState};
  10: use super::present::{apply_retarget, apply_set_rect, apply_set_visible, RenderThreadState};
  11: 
  12: /// Idle wait between wakeups. The update callback wakes the thread
  13: /// immediately; the timeout only re-checks the stop flag and doubles as a
  14: /// safety-net `update()` cadence.
  15: const RENDER_WAIT_TIMEOUT: Duration = Duration::from_millis(250);
  16: 
  17: /// Frontend event: "the render thread has handed its first frame of the current
  18: /// media load to DirectComposition". ONE-SHOT per media load (re-armed by
  19: /// `RenderSurface::rearm_first_frame`, which `engine.rs` calls on `loadfile`,
  20: /// and by construction on every surface (re)creation).
  21: ///
  22: /// Why the frontend needs it: `shouldShowVideoHost` flips as soon as a track is
  23: /// SELECTED, and the page drops its background over the video rect from that
  24: /// moment. Without a real "a frame is on screen" signal the app cannot tell
  25: /// "track selected, nothing decoded yet" from "video is rendering", and the
  26: /// shell behind the overlay shows through an empty video rect. "the renderer
  27: /// initialised" and "a Present call happened" are NOT that signal â€” only the
  28: /// presented-frame counter is.
  29: const FIRST_FRAME_EVENT: &str = "video-first-frame";
  30: 
  31: /// Emit [`FIRST_FRAME_EVENT`] once, best-effort. Never fails the render loop: a
  32: /// missing app handle (very early startup) or a closed webview only costs the
  33: /// signal, never a frame.
  34: fn emit_first_frame() {
  35:     let Some(app) = crate::APP_HANDLE.get() else {
  36:         log::debug!("[player] first-frame signal skipped: the app handle is not initialized");
  37:         return;
  38:     };
  39:     if let Err(emit_error) = tauri::Emitter::emit(app, FIRST_FRAME_EVENT, ()) {
  40:         log::warn!("[player] cannot emit '{FIRST_FRAME_EVENT}': {emit_error}");
  41:     }
  42: }
  43: 
  44: pub(in crate::player::render) fn join_thread(
  45:     thread: JoinHandle<()>,
  46:     timeout: Duration,
  47: ) -> Result<(), EngineError> {
  48:     let deadline = Instant::now() + timeout;
  49:     while !thread.is_finished() {
  50:         if Instant::now() >= deadline {
  51:             return Err(EngineError::RenderThread {
  52:                 message: format!(
  53:                     "did not stop within {timeout:?} after wakeup (handles intentionally kept alive, spec Â§18)"
  54:                 ),
  55:             });
  56:         }
  57:         thread::sleep(Duration::from_millis(10));
  58:     }
  59:     thread.join().map_err(|_panic| EngineError::RenderThread {
  60:         message: "panicked during teardown".to_string(),
  61:     })
  62: }
  63: 
  64: /// The render thread's whole life: init (GL + mpv render context + update
  65: /// callback + composition pipeline when a window is attached), the
  66: /// wait/update/render/present loop, then spec Â§18 teardown.
  67: pub(in crate::player::render) fn render_thread_main(
  68:     host: RenderHost,
  69:     dll_path: PathBuf,
  70:     width: u32,
  71:     height: u32,
  72:     hwnd: Option<usize>,
  73:     shared: Arc<SharedState>,
  74: ) {
  75:     let mut state = match RenderThreadState::init(host, &dll_path, width, height, hwnd) {
  76:         Ok(state) => state,
  77:         Err(message) => {
  78:             shared.lock().init_error = Some(message);
  79:             shared.wake.notify_all();
  80:             return;
  81:         }
  82:     };
  83:     // ADVANCED_CONTROL requires the callback to be set "soon enough" after
  84:     // create; this is the very next call, on the same thread. The callback
  85:     // may fire immediately â€” the shared state already exists, and a wakeup
  86:     // landing before the loop starts is preserved by the counters/condvar.
  87:     let callback_ctx = Arc::as_ptr(&shared) as *mut c_void;
  88:     // SAFETY: ctx points at `shared`, alive and untouched until the render
  89:     // context is freed below; the callback only locks + notifies.
  90:     unsafe {
  91:         (state.api.set_update_callback)(state.render_ctx, Some(on_render_update), callback_ctx);
  92:     }
  93:     shared.lock().ready = true;
  94:     shared.wake.notify_all();
  95:     log::info!("[player] render context created ({width}x{height})");
  96: 
  97:     loop {
  98:         let requests = {
  99:             let mut inner = shared.lock();
 100:             if inner.stop {
 101:                 break;
 102:             }
 103:             // Wait only when there is no pending work: a pending request or
 104:             // an unserviced callback means the update/render step below is
 105:             // due right away (timeouts fall through to re-check stop + run
 106:             // the safety-net update).
 107:             if inner.pending.is_empty() && inner.notifications <= inner.serviced {
 108:                 let (guard, _timeout) = shared
 109:                     .wake
 110:                     .wait_timeout(inner, RENDER_WAIT_TIMEOUT)
 111:                     .unwrap_or_else(|poison| poison.into_inner());
 112:                 inner = guard;
 113:                 if inner.stop {
 114:                     break;
 115:                 }
 116:             }
 117:             // This upcoming `update()` services every callback observed so
 118:             // far; anything arriving after this point re-arms the loop.
 119:             inner.serviced = inner.notifications;
 120:             inner.pending.drain(..).collect::<Vec<Request>>()
 121:         };
 122: 
 123:         for request in super::requests::coalesce_requests(requests) {
 124:             match request {
 125:                 Request::Resize { width, height } => {
 126:                     if let Err(message) = state.gl_context.resize(width, height) {
 127:                         log::error!("[player] render resize to {width}x{height} failed: {message}");
 128:                     }
 129:                 }
 130:                 Request::Sample { reply } => {
 131:                     let width = state.gl_context.width();
 132:                     let height = state.gl_context.height();
 133:                     // With the interop bridge live, GL may only touch the
 134:                     // registered texture while it is locked (NV_DX_interop):
 135:                     // bracket the readback like any other GL access.
 136:                     let lock_result = match state.present.as_ref() {
 137:                         Some(present) => present.lock(),
 138:                         None => Ok(()),
 139:                     };
 140:                     let result = match lock_result {
 141:                         Ok(()) => {
 142:                             let read = state
 143:                                 .gl_context
 144:                                 .read_pixels()
 145:                                 .map(|pixels| PixelSample { width, height, pixels });
 146:                             if let Some(present) = state.present.as_ref() {
 147:                                 if let Err(unlock_error) = present.unlock() {
 148:                                     log::warn!("[player] interop unlock after readback failed: {unlock_error}");
 149:                                 }
 150:                             }
 151:                             read
 152:                         }
 153:                         Err(lock_error) => Err(lock_error),
 154:                     };
 155:                     let _ = reply.send(result);
 156:                 }
 157:                 Request::SetRect { x, y, w, h } => {
 158:                     apply_set_rect(&mut state, x, y, w, h, &shared);
 159:                 }
 160:                 Request::SetVisible { visible } => {
 161:                     apply_set_visible(&mut state, visible);
 162:                 }
 163:                 Request::Retarget { hwnd, reply } => {
 164:                     apply_retarget(&mut state, hwnd, reply, &shared);
 165:                 }
 166:             }
 167:         }
 168: 
 169:         // The only mpv API this thread ever calls: mpv_render_* on its own
 170:         // context, with the GL context current (render.h threading rules).
 171:         // The first-frame signal is the pump's "a frame was already presented
 172:         // for this load" fact: until it flips, a hidden frame is held rather
 173:         // than skip-rendered (see pump_frames), so the first picture of a
 174:         // video is not consumed before its surface is presentable.
 175:         let first_frame_presented = shared.first_frame_emitted.load(Ordering::SeqCst);
 176:         let outcome = state.pump_frames(first_frame_presented);
 177:         if outcome.rendered {
 178:             shared.frames.fetch_add(1, Ordering::SeqCst);
 179:         }
 180:         if outcome.presented {
 181:             shared.presented.fetch_add(1, Ordering::SeqCst);
 182:             // One-shot per media load. `swap` is the whole guard: the render
 183:             // thread is the only writer, so no frame is ever signalled twice and
 184:             // a lost signal is impossible unless no frame is presented at all.
 185:             if shared.take_first_frame_signal() {
 186:                 log::info!("[player] first frame presented; signalling the frontend");
 187:                 emit_first_frame();
 188:             }
 189:         }
 190:     }
 191: 
 192:     drop(state); // frees render context -> present pipeline -> GL/WGL -> anchor
 193:     shared.finished.store(true, Ordering::SeqCst);
 194:     shared.wake.notify_all();
 195:     log::info!("[player] render thread stopped");
 196: }

================================================================
FILE: src-tauri/src/player/render/thread/requests.rs (63 lines)
================================================================
   1: use super::super::shared::Request;
   2: 
   3: /// Whether a frontend rect request requires rebuilding the whole present
   4: /// pipeline (GL FBO storage -> interop texture -> registration -> DComp
   5: /// surface). Pure so the resize/sync contract is unit-tested without a GL or
   6: /// D3D context â€” the present-time `CopySubresourceRegion` pairs the interop
   7: /// texture with the surface texture, so the two must never drift apart in size.
   8: ///
   9: /// A COLLAPSED rect (zero/negative, minimized window or a pre-layout read)
  10: /// never rebuilds: there is no target size to build, and `Composition::set_rect`
  11: /// leaves the surface alone for exactly that case.
  12: pub(crate) fn needs_size_sync(current: (u32, u32), requested: (u32, u32)) -> bool {
  13:     requested.0 > 0 && requested.1 > 0 && current != requested
  14: }
  15: 
  16: /// Coalesce a drained request batch so a resize drag does not rebuild the
  17: /// whole present pipeline for every intermediate pixel.
  18: ///
  19: /// The batch is applied completely before the pump, so intermediate geometry is
  20: /// never presented: only the LAST `SetRect` / `SetVisible` of a segment can
  21: /// affect the frame. EVERY other request is a barrier that cuts a segment and is
  22: /// always kept, because each one observes the pipeline immediately:
  23: ///  * `Retarget` replaces the whole present pipeline â€” a rect before it belongs
  24: ///    to the OLD one, a rect after it to the NEW one, so neither may be dropped.
  25: ///  * `Resize` reallocates the GL FBO and `Sample` reads it back, so a rect
  26: ///    queued before them must already be applied when they run.
  27: ///
  28: /// Within a segment only the last rect / visibility survives, which is exactly
  29: /// the drag case (dozens of 1px rects, one effective rebuild).
  30: pub(crate) fn coalesce_requests(requests: Vec<Request>) -> Vec<Request> {
  31:     let mut keep = vec![true; requests.len()];
  32:     let mut later_rect = false;
  33:     let mut later_visible = false;
  34:     for (index, request) in requests.iter().enumerate().rev() {
  35:         match request {
  36:             Request::Retarget { .. }
  37:             | Request::Resize { .. }
  38:             | Request::Sample { .. } => {
  39:                 later_rect = false;
  40:                 later_visible = false;
  41:             }
  42:             Request::SetRect { .. } => {
  43:                 if later_rect {
  44:                     keep[index] = false;
  45:                 } else {
  46:                     later_rect = true;
  47:                 }
  48:             }
  49:             Request::SetVisible { .. } => {
  50:                 if later_visible {
  51:                     keep[index] = false;
  52:                 } else {
  53:                     later_visible = true;
  54:                 }
  55:             }
  56:         }
  57:     }
  58:     requests
  59:         .into_iter()
  60:         .zip(keep)
  61:         .filter_map(|(request, keep_it)| if keep_it { Some(request) } else { None })
  62:         .collect()
  63: }

================================================================
FILE: src-tauri/src/player/render/gl.rs (385 lines)
================================================================
   1: //! GL/WGL layer owned by the render thread: a hidden 1x1 anchor window, a WGL
   2: //! context on it, the GL entry point loader mpv resolves functions through,
   3: //! and the RGBA8 texture + FBO the video frames render into.
   4: //!
   5: //! The anchor window is created with `WS_POPUP` and never gets `WS_VISIBLE`;
   6: //! `ShowWindow` is never called anywhere in this file. It exists only to give
   7: //! WGL an HDC â€” nothing is ever presented (S3 owns presentation).
   8: //!
   9: //! Every Win32/GL call that can fail returns `Err` with the failed call and
  10: //! the Win32/GL error code. GL 1.1 entry points are linked statically
  11: //! (opengl32); the framebuffer-object entry points are looked up through
  12: //! `wglGetProcAddress` (the GL 1.1 exports return NULL there).
  13: //!
  14: //! Layout: this file owns the context and its lifetime (create, resize, finish,
  15: //! readback, drop). The raw declarations live in [`ffi`] and the render-target
  16: //! GL command sequences in [`fbo`]; the `pub(crate)` re-exports below keep the
  17: //! module's public surface exactly as it was before the split.
  18: 
  19: use std::ffi::{c_int, c_void};
  20: use std::ptr;
  21: 
  22: use windows_sys::Win32::Foundation::{ERROR_CLASS_ALREADY_EXISTS, HINSTANCE, HMODULE, HWND};
  23: use windows_sys::Win32::Graphics::Gdi::{GetDC, ReleaseDC, HDC};
  24: use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
  25: use windows_sys::Win32::UI::WindowsAndMessaging::{
  26:     CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, WNDCLASSW, WS_POPUP,
  27: };
  28: 
  29: mod ffi;
  30: mod fbo;
  31: 
  32: pub(crate) use ffi::{
  33:     gl_get_proc_address, is_wgl_failure, wglGetProcAddress, GL_RGBA8, GL_TEXTURE_2D,
  34:     MAX_TEXTURE_DIMENSION,
  35: };
  36: 
  37: use ffi::{
  38:     glBindTexture, glDeleteTextures, glReadPixels, glTexImage2D, last_error, load_gl_fn,
  39:     wglCreateContext, wglDeleteContext, wglMakeCurrent, ChoosePixelFormat, PixelFormatDescriptor,
  40:     SetPixelFormat, ANCHOR_CLASS_NAME, ANCHOR_SIZE, BYTES_PER_PIXEL,
  41:     GL_FRAMEBUFFER_COMPLETE, GL_RGBA, GL_UNSIGNED_BYTE,
  42: };
  43: 
  44: use fbo::{check_gl_error, clear_gl_errors, create_target, FboApi};
  45: 
  46: fn wide(value: &str) -> Vec<u16> {
  47:     value.encode_utf16().chain(std::iter::once(0)).collect()
  48: }
  49: 
  50: /// Cleanup that must happen in spec Â§18 order on the render thread: GL objects
  51: /// first (context still current), then WGL current/context, DC, window.
  52: fn release_anchor(window: &mut HWND, dc: &mut HDC, context: &mut *mut c_void) {
  53:     // SAFETY: every pointer is either null (skipped) or an object this thread
  54:     // created and still owns; each call is on the thread that made it.
  55:     unsafe {
  56:         if !context.is_null() {
  57:             if wglMakeCurrent(*dc, ptr::null_mut()) == 0 {
  58:                 log::warn!("[player] wglMakeCurrent(NULL) failed (win32 error {})", last_error());
  59:             }
  60:             if wglDeleteContext(*context) == 0 {
  61:                 log::warn!("[player] wglDeleteContext failed (win32 error {})", last_error());
  62:             }
  63:             *context = ptr::null_mut();
  64:         }
  65:         if !dc.is_null() {
  66:             ReleaseDC(*window, *dc);
  67:             *dc = ptr::null_mut();
  68:         }
  69:         if !window.is_null() {
  70:             if DestroyWindow(*window) == 0 {
  71:                 log::warn!("[player] DestroyWindow(anchor) failed (win32 error {})", last_error());
  72:             }
  73:             *window = ptr::null_mut();
  74:         }
  75:     }
  76: }
  77: 
  78: /// Partial-state owner during `GlContext::create`: whatever was created so far
  79: /// is released (in spec Â§18 order) when the constructor fails. On success the
  80: /// caller disarms it and the pieces transfer into the `GlContext`.
  81: struct AnchorGuard {
  82:     window: HWND,
  83:     dc: HDC,
  84:     context: *mut c_void,
  85: }
  86: 
  87: impl AnchorGuard {
  88:     fn new() -> Result<Self, String> {
  89:         // SAFETY: a null module name asks for this process's image handle.
  90:         let instance = unsafe { GetModuleHandleW(ptr::null()) };
  91:         if instance.is_null() {
  92:             return Err(format!("GetModuleHandleW(NULL) failed (win32 error {})", last_error()));
  93:         }
  94:         register_anchor_class(instance)?;
  95: 
  96:         let class = wide(ANCHOR_CLASS_NAME);
  97:         // SAFETY: the class name string outlives the call (Windows copies it);
  98:         // no parent/menu for a popup; hidden by construction (no WS_VISIBLE).
  99:         let window = unsafe {
 100:             CreateWindowExW(
 101:                 0,
 102:                 class.as_ptr(),
 103:                 ptr::null(),
 104:                 WS_POPUP,
 105:                 0,
 106:                 0,
 107:                 ANCHOR_SIZE,
 108:                 ANCHOR_SIZE,
 109:                 ptr::null_mut(),
 110:                 ptr::null_mut(),
 111:                 instance,
 112:                 ptr::null(),
 113:             )
 114:         };
 115:         if window.is_null() {
 116:             return Err(format!(
 117:                 "CreateWindowExW({ANCHOR_CLASS_NAME}) failed (win32 error {})",
 118:                 last_error()
 119:             ));
 120:         }
 121:         // SAFETY: `window` is a live window created just above on this thread.
 122:         let dc = unsafe { GetDC(window) };
 123:         if dc.is_null() {
 124:             let error = last_error();
 125:             // SAFETY: `window` is live and owned by this thread.
 126:             unsafe { DestroyWindow(window) };
 127:             return Err(format!("GetDC(anchor) failed (win32 error {error})"));
 128:         }
 129:         let mut guard = AnchorGuard { window, dc, context: ptr::null_mut() };
 130: 
 131:         let format = unsafe { ChoosePixelFormat(dc, &PixelFormatDescriptor::rgba()) };
 132:         if format == 0 {
 133:             return Err(guard.fail(format!("ChoosePixelFormat failed (win32 error {})", last_error())));
 134:         }
 135:         let description = PixelFormatDescriptor::rgba();
 136:         if unsafe { SetPixelFormat(dc, format, &description) } == 0 {
 137:             return Err(guard.fail(format!("SetPixelFormat failed (win32 error {})", last_error())));
 138:         }
 139:         let context = unsafe { wglCreateContext(dc) };
 140:         if context.is_null() {
 141:             return Err(guard.fail(format!("wglCreateContext failed (win32 error {})", last_error())));
 142:         }
 143:         guard.context = context;
 144:         if unsafe { wglMakeCurrent(dc, context) } == 0 {
 145:             return Err(guard.fail(format!("wglMakeCurrent failed (win32 error {})", last_error())));
 146:         }
 147:         Ok(guard)
 148:     }
 149: 
 150:     fn fail(self, message: String) -> String {
 151:         drop(self); // releases whatever was created, in spec Â§18 order
 152:         message
 153:     }
 154: }
 155: 
 156: impl Drop for AnchorGuard {
 157:     fn drop(&mut self) {
 158:         release_anchor(&mut self.window, &mut self.dc, &mut self.context);
 159:     }
 160: }
 161: 
 162: /// Register the anchor window class once per process. Re-registration is
 163: /// success (`ERROR_CLASS_ALREADY_EXISTS`), like the video host class.
 164: fn register_anchor_class(instance: HINSTANCE) -> Result<(), String> {
 165:     let class = wide(ANCHOR_CLASS_NAME);
 166:     let window_class = WNDCLASSW {
 167:         style: 0,
 168:         lpfnWndProc: Some(DefWindowProcW),
 169:         cbClsExtra: 0,
 170:         cbWndExtra: 0,
 171:         hInstance: instance,
 172:         hIcon: ptr::null_mut(),
 173:         hCursor: ptr::null_mut(),
 174:         hbrBackground: ptr::null_mut(),
 175:         lpszMenuName: ptr::null(),
 176:         lpszClassName: class.as_ptr(),
 177:     };
 178:     let atom = unsafe { RegisterClassW(&window_class) };
 179:     if atom == 0 {
 180:         let error = last_error();
 181:         if error != ERROR_CLASS_ALREADY_EXISTS {
 182:             return Err(format!(
 183:                 "RegisterClassW({ANCHOR_CLASS_NAME}) failed (win32 error {error})"
 184:             ));
 185:         }
 186:     }
 187:     Ok(())
 188: }
 189: 
 190: fn validate_dimension(width: u32, height: u32) -> Result<(), String> {
 191:     if width == 0 || height == 0 || width > MAX_TEXTURE_DIMENSION || height > MAX_TEXTURE_DIMENSION {
 192:         return Err(format!(
 193:             "invalid render target size {width}x{height} (must be 1..={MAX_TEXTURE_DIMENSION})"
 194:         ));
 195:     }
 196:     Ok(())
 197: }
 198: 
 199: /// The complete GL side of the render thread: anchor window, WGL context,
 200: /// loaded entry points, texture + FBO. Created, used and dropped exclusively
 201: /// on the render thread (GL contexts have thread affinity).
 202: pub(crate) struct GlContext {
 203:     window: HWND,
 204:     dc: HDC,
 205:     context: *mut c_void,
 206:     module: HMODULE,
 207:     fbo_api: FboApi,
 208:     /// `glFinish`, loaded through the same `load_gl_fn` helper as `fbo_api`
 209:     /// (see `finish`).
 210:     finish: unsafe extern "system" fn(),
 211:     texture: u32,
 212:     fbo: u32,
 213:     width: u32,
 214:     height: u32,
 215: }
 216: 
 217: impl GlContext {
 218:     /// Create the anchor window + WGL context + RGBA8 texture + FBO.
 219:     pub(crate) fn create(width: u32, height: u32) -> Result<Self, String> {
 220:         validate_dimension(width, height)?;
 221:         let guard = AnchorGuard::new()?;
 222:         // SAFETY: static module name; the DLL is running (statically
 223:         // imported), so the handle is non-null here.
 224:         let module = unsafe { GetModuleHandleW(wide("opengl32.dll").as_ptr()) };
 225:         if module.is_null() {
 226:             return Err(format!("GetModuleHandleW(opengl32.dll) failed (win32 error {})", last_error()));
 227:         }
 228:         let fbo_api = FboApi::load(module)?;
 229:         // `glFinish`, needed by the NV_DX_interop hand-off (see `finish`). Loaded
 230:         // with the same `load_gl_fn` helper as `FboApi`, so a missing symbol is
 231:         // a typed error naming it rather than a failure at link time.
 232:         let finish: unsafe extern "system" fn() = load_gl_fn(module, c"glFinish")?;
 233:         let (texture, fbo) = create_target(&fbo_api, width, height)?;
 234:         let gl_context = GlContext {
 235:             window: guard.window,
 236:             dc: guard.dc,
 237:             context: guard.context,
 238:             module,
 239:             fbo_api,
 240:             finish,
 241:             texture,
 242:             fbo,
 243:             width,
 244:             height,
 245:         };
 246:         std::mem::forget(guard); // ownership transferred into `gl_context`
 247:         Ok(gl_context)
 248:     }
 249: 
 250:     /// The `HMODULE` handed to mpv as `get_proc_address_ctx`.
 251:     pub(crate) fn proc_address_ctx(&self) -> *mut c_void {
 252:         self.module
 253:     }
 254: 
 255:     /// FBO name for `mpv_opengl_fbo`.
 256:     pub(crate) fn framebuffer(&self) -> c_int {
 257:         self.fbo as c_int
 258:     }
 259: 
 260:     /// The color-attachment texture object: registered with the D3D11 texture
 261:     /// by the S3 interop bridge.
 262:     pub(crate) fn texture(&self) -> u32 {
 263:         self.texture
 264:     }
 265: 
 266:     pub(crate) fn width(&self) -> u32 {
 267:         self.width
 268:     }
 269: 
 270:     pub(crate) fn height(&self) -> u32 {
 271:         self.height
 272:     }
 273: 
 274:     /// Reallocate the texture storage to the new size; the FBO attachment
 275:     /// references the same texture object and stays valid.
 276:     pub(crate) fn resize(&mut self, width: u32, height: u32) -> Result<(), String> {
 277:         validate_dimension(width, height)?;
 278:         clear_gl_errors();
 279:         // SAFETY: the context is current; ids were created by this thread.
 280:         unsafe {
 281:             glBindTexture(GL_TEXTURE_2D, self.texture);
 282:             glTexImage2D(
 283:                 GL_TEXTURE_2D,
 284:                 0,
 285:                 GL_RGBA8 as c_int,
 286:                 width as c_int,
 287:                 height as c_int,
 288:                 0,
 289:                 GL_RGBA,
 290:                 GL_UNSIGNED_BYTE,
 291:                 ptr::null(),
 292:             );
 293:         }
 294:         check_gl_error("glTexImage2D (resize)")?;
 295:         self.width = width;
 296:         self.height = height;
 297:         // SAFETY: the FBO is complete again â€” same attachment, new storage.
 298:         self.fbo_api.bind(self.fbo);
 299:         let status = self.fbo_api.status();
 300:         if status != GL_FRAMEBUFFER_COMPLETE {
 301:             return Err(format!("framebuffer incomplete after resize (GL status 0x{status:X})"));
 302:         }
 303:         Ok(())
 304:     }
 305: 
 306:     /// `glFinish`: wait until every GL command queued by mpv's render has
 307:     /// COMPLETED, so the shared interop texture is ready for Direct3D.
 308:     ///
 309:     /// This exists for the NV_DX_interop hand-off, NOT for GL itself. mpv's
 310:     /// render call only ENQUEUES drawing commands; a `glFlush` only submits
 311:     /// them and does not wait for the GPU to finish writing the texture. The
 312:     /// render loop then calls `wglDXUnlockObjectsNV` and Direct3D copies the
 313:     /// texture immediately â€” with only a flush, the copy can race the still
 314:     /// executing GL writes and present a torn/partial frame (or black screen),
 315:     /// while a readback of the same texture a moment later looks correct.
 316:     /// `glFinish` is the guaranteed completion sync before unlock that the
 317:     /// conservative WGL_NV_DX_interop usage requires; its per-frame cost is
 318:     /// measured and logged periodically by the render thread.
 319:     pub(crate) fn finish(&self) {
 320:         // SAFETY: glFinish has no preconditions; the context is current and the
 321:         // pointer was resolved by `load_gl_fn` at creation time.
 322:         unsafe { (self.finish)() };
 323:     }
 324: 
 325:     /// Read the whole FBO back (RGBA8, GL row order: row 0 = bottom).
 326:     pub(crate) fn read_pixels(&self) -> Result<Vec<u8>, String> {
 327:         let mut buffer =
 328:             vec![0u8; (self.width as usize) * (self.height as usize) * BYTES_PER_PIXEL];
 329:         clear_gl_errors();
 330:         // SAFETY: the context is current; `buffer` has exactly width*height*4
 331:         // readable-writable bytes as glReadPixels RGBA8 writes.
 332:         self.fbo_api.bind(self.fbo);
 333:         unsafe {
 334:             glReadPixels(
 335:                 0,
 336:                 0,
 337:                 self.width as c_int,
 338:                 self.height as c_int,
 339:                 GL_RGBA,
 340:                 GL_UNSIGNED_BYTE,
 341:                 buffer.as_mut_ptr().cast(),
 342:             );
 343:         }
 344:         check_gl_error("glReadPixels")?;
 345:         Ok(buffer)
 346:     }
 347: }
 348: 
 349: impl Drop for GlContext {
 350:     fn drop(&mut self) {
 351:         // SAFETY: ids were created with this context current on this thread;
 352:         // deletion happens with it current still.
 353:         unsafe {
 354:             if self.fbo != 0 {
 355:                 self.fbo_api.delete(self.fbo);
 356:                 self.fbo = 0;
 357:             }
 358:             if self.texture != 0 {
 359:                 glDeleteTextures(1, &self.texture);
 360:                 self.texture = 0;
 361:             }
 362:         }
 363:         release_anchor(&mut self.window, &mut self.dc, &mut self.context);
 364:     }
 365: }
 366: 
 367: #[cfg(test)]
 368: mod tests {
 369:     use super::*;
 370: 
 371:     #[test]
 372:     fn wide_nul_terminates_the_utf16_encoding() {
 373:         let encoded = wide("abc");
 374:         assert_eq!(encoded, [b'a' as u16, b'b' as u16, b'c' as u16, 0]);
 375:     }
 376: 
 377:     #[test]
 378:     fn the_anchor_dimension_validation_bounds_the_target_size() {
 379:         assert!(validate_dimension(1, 1).is_ok());
 380:         assert!(validate_dimension(3840, 2160).is_ok());
 381:         assert!(validate_dimension(0, 720).is_err());
 382:         assert!(validate_dimension(1280, 0).is_err());
 383:         assert!(validate_dimension(MAX_TEXTURE_DIMENSION + 1, 720).is_err());
 384:     }
 385: }

================================================================
FILE: src-tauri/src/player/surface.rs (377 lines)
================================================================
   1: //! S3 native composition surface bookkeeping: the single owner of
   2: //! `SURFACE_REQUESTS`, `SURFACE_OWNER` and `ACTIVE_SURFACE` (plan 20 Â§2.3).
   3: //!
   4: //! This module must NEVER depend on `super::lifecycle` / `ENGINE` /
   5: //! `LIFECYCLE_GATE`: lifecycle holds the gate while it calls the helpers
   6: //! below, and a re-entrant gate lock on a non-reentrant `tokio::sync::Mutex`
   7: //! deadlocks (plan 20 Â§3.4, D2).
   8: 
   9: use std::sync::{Arc, LazyLock, Mutex as StdMutex};
  10: use std::time::Duration;
  11: 
  12: use super::render;
  13: 
  14: // ---------------------------------------------------------------------------
  15: // S3 video-surface requests (video_host_* commands in libmpv mode)
  16: // ---------------------------------------------------------------------------
  17: 
  18: /// Tauri labels of the two windows that can own the composition surface.
  19: const MAIN_WINDOW_LABEL: &str = "main";
  20: const PIP_WINDOW_LABEL: &str = "pip";
  21: 
  22: /// Wire contract of the two retarget commands. [`RetargetOutcome::Retargeted`]
  23: /// is the ONLY value that may let the frontend treat the hand-off as done.
  24: ///
  25: /// The render thread has three native end states, not two: the new target was
  26: /// built, the old target was rebuilt after a failed switch (`RolledBack`), or
  27: /// no target exists at all (`Detached`). The last two both leave the native
  28: /// owner on the PREVIOUS window, so they are not successes â€” but collapsing
  29: /// them into one opaque error hides which failure the frontend is recovering
  30: /// from (and `Detached` means there is no video output at all).
  31: #[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
  32: #[serde(rename_all = "snake_case")]
  33: pub(crate) enum RetargetOutcome {
  34:     Retargeted,
  35:     RolledBack,
  36:     Detached,
  37: }
  38: 
  39: /// Latest rect/visibility the frontend asked for, as the source of truth for
  40: /// engines created AFTER the request (the frontend acquires and sizes the
  41: /// surface before spawning). Recorded in PHYSICAL client-area px.
  42: #[derive(Clone, Copy, Default)]
  43: struct SurfaceRequests {
  44:     rect: Option<(i32, i32, u32, u32)>,
  45:     visible: bool,
  46: }
  47: 
  48: static SURFACE_REQUESTS: StdMutex<SurfaceRequests> =
  49:     StdMutex::new(SurfaceRequests { rect: None, visible: false });
  50: 
  51: /// The render surface of the running engine, so the synchronous
  52: /// `video_host_set_rect/set_visible` commands can forward WITHOUT touching
  53: /// the async engine slot. Published after `create` replayed the stored
  54: /// requests; cleared before teardown. Lock order is SURFACE_OWNER ->
  55: /// SURFACE_REQUESTS -> ACTIVE_SURFACE, keeping the publish atomic against
  56: /// concurrent set_* calls.
  57: static ACTIVE_SURFACE: StdMutex<Option<Arc<render::RenderSurface>>> = StdMutex::new(None);
  58: 
  59: /// Which webview window may mutate the active surface. The label is the Tauri
  60: /// window label of the caller (never a frontend-supplied owner). During a
  61: /// main <-> pip retarget BOTH sides are rejected until the switch settles.
  62: struct SurfaceOwner {
  63:     label: String,
  64:     transitioning: bool,
  65: }
  66: 
  67: static SURFACE_OWNER: LazyLock<StdMutex<SurfaceOwner>> = LazyLock::new(|| {
  68:     StdMutex::new(SurfaceOwner {
  69:         label: MAIN_WINDOW_LABEL.to_string(),
  70:         transitioning: false,
  71:     })
  72: });
  73: 
  74: /// Bound for the acknowledged main <-> pip presentation switch. The render
  75: /// thread drops the old D3D/DComp pipeline and builds a new one inside this
  76: /// window; the retarget commands wait on the blocking pool, so this never
  77: /// stalls the Tauri UI thread.
  78: const RETARGET_TIMEOUT: Duration = Duration::from_secs(5);
  79: 
  80: fn lock_surface_requests() -> std::sync::MutexGuard<'static, SurfaceRequests> {
  81:     SURFACE_REQUESTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
  82: }
  83: 
  84: fn lock_active_surface() -> std::sync::MutexGuard<'static, Option<Arc<render::RenderSurface>>> {
  85:     ACTIVE_SURFACE.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
  86: }
  87: 
  88: fn lock_surface_owner() -> std::sync::MutexGuard<'static, SurfaceOwner> {
  89:     SURFACE_OWNER.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
  90: }
  91: 
  92: fn reset_surface_owner() {
  93:     let mut owner = lock_surface_owner();
  94:     owner.label = MAIN_WINDOW_LABEL.to_string();
  95:     owner.transitioning = false;
  96: }
  97: 
  98: /// Lifecycle hook for "stop forwarding surface requests": drop the published
  99: /// surface, then put the owner back on the main window. Two separate
 100: /// statements on purpose â€” each guard is released before the next lock, so
 101: /// this stays ACTIVE -> OWNER one-liners instead of holding a guard across
 102: /// the next lock (plan 20 D3).
 103: pub(super) fn clear_active_surface_and_reset_owner() {
 104:     *lock_active_surface() = None;
 105:     reset_surface_owner();
 106: }
 107: 
 108: /// Lifecycle hook for a freshly created engine: it always targets the main
 109: /// window, so only the owner is reset (the stored requests are kept and
 110: /// replayed by `publish_surface_and_replay`).
 111: pub(super) fn reset_owner_only() {
 112:     reset_surface_owner();
 113: }
 114: 
 115: /// Publish the new render surface and replay the latest frontend requests onto
 116: /// it. The requests lock is held across the publish so a concurrent set_rect
 117: /// cannot slip between "request stored" and "surface published" and get
 118: /// addressed to the previous surface. Must stay ONE function (plan 20 D5).
 119: pub(super) fn publish_surface_and_replay(surface: Option<Arc<render::RenderSurface>>) {
 120:     {
 121:         let requests = lock_surface_requests();
 122:         if let Some(surface) = &surface {
 123:             if let Some((x, y, w, h)) = requests.rect {
 124:                 if let Err(rect_error) = surface.set_rect(x, y, w, h) {
 125:                     log::warn!("[player] replaying the stored rect failed: {rect_error}");
 126:                 }
 127:             }
 128:             if requests.visible {
 129:                 if let Err(visible_error) = surface.set_visible(true) {
 130:                     log::warn!("[player] replaying the stored visibility failed: {visible_error}");
 131:                 }
 132:             }
 133:         }
 134:         *lock_active_surface() = surface;
 135:     }
 136: }
 137: 
 138: /// After a libmpv spawn failure the legacy sidecar takes over, but the native
 139: /// host window it paints into was never created â€” the frontend had acquired
 140: /// the libmpv composition surface instead. Replay the recorded acquire/rect/
 141: /// visible on the MAIN thread (child window creation needs the message pump)
 142: /// before the sidecar spawns. A session with no recorded request (audio-only)
 143: /// needs no window and is left alone.
 144: pub(crate) async fn replay_surface_after_fallback(app: &tauri::AppHandle) {
 145:     let request = *lock_surface_requests();
 146:     if request.rect.is_none() && !request.visible {
 147:         return;
 148:     }
 149:     let (done_tx, done_rx) = tokio::sync::oneshot::channel();
 150:     let app_for_main = app.clone();
 151:     let dispatched = app.run_on_main_thread(move || {
 152:         let hwnd = crate::video_host::video_host_acquire(app_for_main.clone());
 153:         if hwnd == 0 {
 154:             log::error!("[player] fallback: legacy video host could not be acquired");
 155:         } else {
 156:             if let Some((x, y, w, h)) = request.rect {
 157:                 crate::video_host::video_host_set_rect_for(
 158:                     MAIN_WINDOW_LABEL,
 159:                     x as i64,
 160:                     y as i64,
 161:                     w as i64,
 162:                     h as i64,
 163:                 );
 164:             }
 165:             if request.visible {
 166:                 crate::video_host::video_host_set_visible_for(
 167:                     MAIN_WINDOW_LABEL,
 168:                     &app_for_main,
 169:                     true,
 170:                 );
 171:             }
 172:         }
 173:         let _ = done_tx.send(());
 174:     });
 175:     match dispatched {
 176:         Ok(()) => {
 177:             if done_rx.await.is_err() {
 178:                 log::error!("[player] fallback: legacy surface replay did not complete");
 179:             }
 180:         }
 181:         Err(dispatch_error) => {
 182:             log::error!("[player] fallback: cannot dispatch the legacy surface replay: {dispatch_error}");
 183:         }
 184:     }
 185: }
 186: 
 187: /// `video_host_acquire` in libmpv mode: there is no native host HWND, the
 188: /// video surface is a DirectComposition visual on the main window. The DComp
 189: /// target itself is created with the engine (render thread owns it, spec
 190: /// Â§48), so acquire validates that the main window is resolvable and answers
 191: /// the established non-zero "surface available" handle â€” idempotent, never
 192: /// creates a window.
 193: pub(crate) fn video_surface_acquire(app: &tauri::AppHandle) -> i64 {
 194:     match crate::video_host::main_window_hwnd(app) {
 195:         Ok(_) => {
 196:             log::info!(
 197:                 "[player] video surface acquired (composition target is created with the engine)"
 198:             );
 199:             1
 200:         }
 201:         Err(window_error) => {
 202:             log::error!("[player] video surface acquire failed: {window_error}");
 203:             0
 204:         }
 205:     }
 206: }
 207: 
 208: /// `video_host_set_rect` in libmpv mode: reject non-owner callers, then record
 209: /// and forward to the live surface. The owner lock is held through the forward
 210: /// so a retarget cannot clear/switch the surface underneath an accepted request.
 211: pub(crate) fn video_surface_set_rect_from(owner: &str, x: i64, y: i64, w: i64, h: i64) {
 212:     let (x, y, w, h) = crate::video_host::clamp_rect(x, y, w, h);
 213:     let owner_guard = lock_surface_owner();
 214:     if owner_guard.transitioning || owner_guard.label != owner {
 215:         log::debug!(
 216:             "[player] surface set_rect from '{owner}' rejected: current owner '{}', transitioning={}",
 217:             owner_guard.label,
 218:             owner_guard.transitioning
 219:         );
 220:         return;
 221:     }
 222:     let surface = {
 223:         let mut requests = lock_surface_requests();
 224:         requests.rect = Some((x, y, w as u32, h as u32));
 225:         lock_active_surface().clone()
 226:     };
 227:     if let Some(surface) = surface {
 228:         if let Err(rect_error) = surface.set_rect(x, y, w as u32, h as u32) {
 229:             log::warn!("[player] surface set_rect {x},{y} {w}x{h} failed: {rect_error}");
 230:         }
 231:     }
 232: }
 233: 
 234: /// `video_host_set_visible` in libmpv mode: same owner gate, record + forward.
 235: pub(crate) fn video_surface_set_visible_from(owner: &str, visible: bool) {
 236:     let owner_guard = lock_surface_owner();
 237:     if owner_guard.transitioning || owner_guard.label != owner {
 238:         log::debug!(
 239:             "[player] surface set_visible({visible}) from '{owner}' rejected: current owner '{}', transitioning={}",
 240:             owner_guard.label,
 241:             owner_guard.transitioning
 242:         );
 243:         return;
 244:     }
 245:     let surface = {
 246:         let mut requests = lock_surface_requests();
 247:         requests.visible = visible;
 248:         lock_active_surface().clone()
 249:     };
 250:     if let Some(surface) = surface {
 251:         if let Err(visible_error) = surface.set_visible(visible) {
 252:             log::warn!("[player] surface set_visible({visible}) failed: {visible_error}");
 253:         }
 254:     }
 255: }
 256: 
 257: /// Retarget the composition presentation to a different window's HWND (main <-> pip).
 258: /// Resets stored geometry/visibility; caller must supply new geometry afterwards.
 259: /// Blocks for the acknowledged switch: the command wrappers call this on the
 260: /// blocking pool, never on the Tauri UI thread. `destination` is the Tauri
 261: /// window label that will own the surface; only "main" and "pip" are valid.
 262: pub(crate) fn video_surface_retarget(
 263:     hwnd: usize,
 264:     destination: &str,
 265: ) -> Result<RetargetOutcome, String> {
 266:     let destination = match destination {
 267:         MAIN_WINDOW_LABEL => MAIN_WINDOW_LABEL,
 268:         PIP_WINDOW_LABEL => PIP_WINDOW_LABEL,
 269:         other => {
 270:             log::warn!("[player] retarget rejected: unsupported destination '{other}'");
 271:             return Err(format!("unsupported retarget destination: {other}"));
 272:         }
 273:     };
 274:     // Temporary guard: dropped at the end of this statement, BEFORE the owner
 275:     // lock below (order is OWNER -> REQUESTS -> ACTIVE).
 276:     let surface = lock_active_surface().clone().ok_or_else(|| {
 277:         "no active render surface to retarget".to_string()
 278:     })?;
 279:     // Capture the last accepted requests BEFORE clearing them. Clear before the
 280:     // request is sent so stale main-window geometry can never be applied to the
 281:     // new (pip) target, but restore them if the switch fails: the render thread
 282:     // rolls back to a freshly created, hidden surface, and a stored "none /
 283:     // false" would otherwise leave it hidden until something else speaks.
 284:     // The owner lock is held while transitioning is raised and requests are
 285:     // cleared: an accepted set_* holds it through its forward, so nothing can
 286:     // slip between the gate check and the switch.
 287:     let (previous_label, previous) = {
 288:         let mut owner = lock_surface_owner();
 289:         if owner.transitioning {
 290:             log::warn!(
 291:                 "[player] retarget to '{destination}' rejected: a surface retarget is already in progress"
 292:             );
 293:             return Err("a surface retarget is already in progress".to_string());
 294:         }
 295:         let previous_label = owner.label.clone();
 296:         owner.transitioning = true;
 297:         let mut requests = lock_surface_requests();
 298:         let previous = *requests;
 299:         requests.rect = None;
 300:         requests.visible = false;
 301:         (previous_label, previous)
 302:     };
 303:     match surface.retarget(hwnd, RETARGET_TIMEOUT) {
 304:         Ok(RetargetOutcome::Retargeted) => {
 305:             let mut owner = lock_surface_owner();
 306:             owner.label = destination.to_string();
 307:             owner.transitioning = false;
 308:             log::info!("[player] video surface owner is now '{destination}'");
 309:             Ok(RetargetOutcome::Retargeted)
 310:         }
 311:         Ok(outcome) => {
 312:             // Rolled back or detached: the native owner stays the PREVIOUS
 313:             // window (a rebuilt target, or none at all), so the frontend keeps
 314:             // ownership where it is and gets to see WHICH failure this was.
 315:             restore_after_failed_retarget(&surface, previous_label, previous);
 316:             Ok(outcome)
 317:         }
 318:         Err(error) => {
 319:             // Timeout / disconnected: UNRESOLVED, never success. Same recovery
 320:             // as a typed failure, but the frontend gets the error instead.
 321:             restore_after_failed_retarget(&surface, previous_label, previous);
 322:             Err(error.to_string())
 323:         }
 324:     }
 325: }
 326: 
 327: /// Undo a retarget that did not land: put the owner back on the previous
 328: /// window, restore the stored requests and replay them onto the pipeline the
 329: /// render thread left behind. Shared by the two failure replies (typed outcome
 330: /// and `Err`) so the recovery cannot drift between them.
 331: ///
 332: /// Best-effort replay: the frontend also re-sends when it reverts the surface
 333: /// owner, but this closes the gap (and covers a lost owner-changed event). On a
 334: /// timeout the render surface has already queued a compensating retarget BEHIND
 335: /// the stale switch, so these requests land after it in queue order. The owner
 336: /// lock stays held so a newer accepted request cannot be overwritten by this
 337: /// older stored one.
 338: fn restore_after_failed_retarget(
 339:     surface: &render::RenderSurface,
 340:     previous_label: String,
 341:     previous: SurfaceRequests,
 342: ) {
 343:     let mut owner = lock_surface_owner();
 344:     owner.label = previous_label;
 345:     owner.transitioning = false;
 346:     {
 347:         let mut requests = lock_surface_requests();
 348:         *requests = previous;
 349:     }
 350:     if let Some((x, y, w, h)) = previous.rect {
 351:         if let Err(rect_error) = surface.set_rect(x, y, w, h) {
 352:             log::warn!("[player] restoring the pre-retarget rect failed: {rect_error}");
 353:         }
 354:     }
 355:     if previous.visible {
 356:         if let Err(visible_error) = surface.set_visible(true) {
 357:             log::warn!(
 358:                 "[player] restoring the pre-retarget visibility failed: {visible_error}"
 359:             );
 360:         }
 361:     }
 362: }
 363: 
 364: /// `video_host_first_frame_presented` in libmpv mode: has the render thread
 365: /// handed its first frame of the CURRENT media load to DirectComposition?
 366: ///
 367: /// The read-only pull complement of the one-shot `video-first-frame` event
 368: /// (render/mod.rs): the event has no replay, so a frontend that missed it â€”
 369: /// a page reload while the engine kept playing, or a listener re-registration
 370: /// that lost the race with a warm-engine first present â€” can ask this instead
 371: /// and recover. False while no surface exists (never spawned, torn down, or
 372: /// the legacy engine, which has no such signal).
 373: pub(crate) fn video_surface_first_frame_presented() -> bool {
 374:     lock_active_surface()
 375:         .as_ref()
 376:         .is_some_and(|surface| surface.first_frame_emitted())
 377: }

================================================================
FILE: src-tauri/src/player/pacing.rs (570 lines)
================================================================
   1: //! Playback pacing policy for the in-process libmpv engine.
   2: //!
   3: //! DrPlay presents through its own asynchronous DirectComposition pipeline,
   4: //! which cannot provide the vsync-blocked presentation mpv's `display-*`
   5: //! sync modes require. Playback therefore uses audio-master sync
   6: //! (`video-sync=audio`): audio timing drives A/V sync and video frames are
   7: //! presented as mpv produces them. The monitor refresh rate is still detected
   8: //! at runtime (Win32 DisplayConfig, preferring the target mode's vSyncFreq
   9: //! rational; EnumDisplaySettings is a last-resort whole-Hz fallback) and
  10: //! logged at info for diagnosis. There is no fixed fallback rate and
  11: //! `display-fps-override` is never written.
  12: 
  13: use std::time::Duration;
  14: 
  15: use serde_json::Value;
  16: 
  17: pub(crate) const VIDEO_SYNC_PROPERTY: &str = "video-sync";
  18: pub(crate) const INTERPOLATION_PROPERTY: &str = "interpolation";
  19: pub(crate) const AUDIO_PITCH_PROPERTY: &str = "audio-pitch-correction";
  20: pub(crate) const DISPLAY_FPS_OVERRIDE_PROPERTY: &str = "display-fps-override";
  21: pub(crate) const DISPLAY_FPS_PROPERTY: &str = "display-fps";
  22: 
  23: pub(crate) const VIDEO_SYNC_AUDIO: &str = "audio";
  24: pub(crate) const INTERPOLATION_DISABLED: &str = "no";
  25: pub(crate) const AUDIO_PITCH_CORRECTION_ENABLED: &str = "yes";
  26: 
  27: /// The pacing options shared by the libmpv engine and the legacy sidecar.
  28: pub(crate) const PACING_ENGINE_OPTIONS: &[(&str, &str)] = &[
  29:     (VIDEO_SYNC_PROPERTY, VIDEO_SYNC_AUDIO),
  30:     (INTERPOLATION_PROPERTY, INTERPOLATION_DISABLED),
  31:     (AUDIO_PITCH_PROPERTY, AUDIO_PITCH_CORRECTION_ENABLED),
  32: ];
  33: 
  34: /// Minimum refresh-rate delta that counts as a real change (coalesces
  35: /// sensor/rounding jitter around the same mode).
  36: pub(crate) const REFRESH_EPSILON_HZ: f64 = 0.01;
  37: 
  38: /// Low-frequency refresh poll interval (the event loop also waits with a 1s
  39: /// timeout, so a refresh change lands within the 1-2s window).
  40: pub(crate) const PACING_POLL_INTERVAL: Duration = Duration::from_secs(1);
  41: 
  42: #[derive(Debug, Clone, Copy, PartialEq)]
  43: pub(crate) struct PacingPlan {
  44:     pub(crate) video_sync: &'static str,
  45: }
  46: 
  47: impl PacingPlan {
  48:     /// Every refresh rate (or none) uses audio-master sync: display-* sync
  49:     /// modes require vsync-blocked presentation that the async DComp present
  50:     /// cannot supply, and driving mpv's display clock from it caused audio lag.
  51:     pub(crate) fn for_refresh(_raw: Option<f64>) -> Self {
  52:         Self { video_sync: VIDEO_SYNC_AUDIO }
  53:     }
  54: }
  55: 
  56: fn is_valid_refresh(raw: Option<f64>) -> bool {
  57:     raw.is_some_and(|fps| fps.is_finite() && fps > 0.0)
  58: }
  59: 
  60: /// Convert a Win32 DISPLAYCONFIG_RATIONAL refresh rate; zero denominators and
  61: /// zero/non-finite rates are rejected instead of falling back to a default.
  62: pub(crate) fn refresh_rate_from_rational(numerator: u32, denominator: u32) -> Option<f64> {
  63:     if denominator == 0 {
  64:         return None;
  65:     }
  66:     let fps = f64::from(numerator) / f64::from(denominator);
  67:     is_valid_refresh(Some(fps)).then_some(fps)
  68: }
  69: 
  70: /// Prefer the target mode's `vSyncFreq` rational when valid (mpv's
  71: /// win32/displayconfig.c does this; path `refreshRate` can be stale/rounded),
  72: /// falling back to the path `refreshRate` rational.
  73: pub(crate) fn select_refresh_rate(
  74:     mode_vsync: Option<(u32, u32)>,
  75:     path_refresh: Option<(u32, u32)>,
  76: ) -> Option<f64> {
  77:     mode_vsync
  78:         .and_then(|(numerator, denominator)| refresh_rate_from_rational(numerator, denominator))
  79:         .or_else(|| {
  80:             path_refresh.and_then(|(numerator, denominator)| {
  81:                 refresh_rate_from_rational(numerator, denominator)
  82:             })
  83:         })
  84: }
  85: 
  86: pub(crate) fn format_refresh_override(fps: f64) -> String {
  87:     let rounded = (fps * 1000.0).round() / 1000.0;
  88:     let mut text = format!("{rounded:.3}");
  89:     while text.ends_with('0') {
  90:         text.pop();
  91:     }
  92:     if text.ends_with('.') {
  93:         text.pop();
  94:     }
  95:     text
  96: }
  97: 
  98: pub(crate) fn normalize_mpv_choice(value: &Value) -> Option<String> {
  99:     match value {
 100:         Value::String(text) => Some(text.clone()),
 101:         Value::Bool(true) => Some(AUDIO_PITCH_CORRECTION_ENABLED.to_string()),
 102:         Value::Bool(false) => Some(INTERPOLATION_DISABLED.to_string()),
 103:         _ => None,
 104:     }
 105: }
 106: 
 107: pub(crate) fn value_as_f64(value: &Value) -> Option<f64> {
 108:     value.as_f64().filter(|number| number.is_finite())
 109: }
 110: 
 111: #[derive(Debug, Clone, PartialEq)]
 112: pub(crate) struct EffectivePacing {
 113:     pub(crate) video_sync: String,
 114:     pub(crate) interpolation: String,
 115:     pub(crate) audio_pitch_correction: String,
 116:     pub(crate) display_fps: Option<f64>,
 117:     pub(crate) mpv_display_fps: Option<f64>,
 118:     pub(crate) override_fps: Option<f64>,
 119: }
 120: 
 121: impl EffectivePacing {
 122:     pub(crate) fn from_plan(plan: &PacingPlan, display_fps: Option<f64>) -> Self {
 123:         Self {
 124:             video_sync: plan.video_sync.to_string(),
 125:             interpolation: INTERPOLATION_DISABLED.to_string(),
 126:             audio_pitch_correction: AUDIO_PITCH_CORRECTION_ENABLED.to_string(),
 127:             display_fps,
 128:             mpv_display_fps: None,
 129:             override_fps: None,
 130:         }
 131:     }
 132: 
 133:     pub(crate) fn log_line(&self) -> String {
 134:         format!(
 135:             "module=player::pacing effective video-sync={} interpolation={} audio-pitch-correction={} display_fps={} mpv_display_fps={} override={}",
 136:             self.video_sync,
 137:             self.interpolation,
 138:             self.audio_pitch_correction,
 139:             format_optional_fps(self.display_fps),
 140:             format_optional_fps(self.mpv_display_fps),
 141:             match self.override_fps {
 142:                 Some(fps) => format_refresh_override(fps),
 143:                 None => "none".to_string(),
 144:             },
 145:         )
 146:     }
 147: }
 148: 
 149: fn format_optional_fps(fps: Option<f64>) -> String {
 150:     match fps {
 151:         Some(fps) => format_refresh_override(fps),
 152:         None => "unavailable".to_string(),
 153:     }
 154: }
 155: 
 156: #[cfg(windows)]
 157: fn wide_buffer_to_string(raw: &[u16]) -> String {
 158:     let length = raw.iter().position(|unit| *unit == 0).unwrap_or(raw.len());
 159:     String::from_utf16_lossy(&raw[..length])
 160: }
 161: 
 162: #[cfg(windows)]
 163: fn detect_refresh_from_display_config(device_name: &str) -> Result<f64, String> {
 164:     use windows::Win32::Devices::Display::{
 165:         DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
 166:         DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_HEADER,
 167:         DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_MODE_INFO_TYPE_TARGET, DISPLAYCONFIG_PATH_INFO,
 168:         DISPLAYCONFIG_SOURCE_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
 169:     };
 170:     use windows::Win32::Foundation::ERROR_SUCCESS;
 171:     use windows::Win32::Graphics::Gdi::DISPLAYCONFIG_PATH_ACTIVE;
 172: 
 173:     let mut path_count = 0u32;
 174:     let mut mode_count = 0u32;
 175:     let status = unsafe {
 176:         GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
 177:     };
 178:     if status != ERROR_SUCCESS {
 179:         return Err(format!("GetDisplayConfigBufferSizes failed (win32 error {})", status.0));
 180:     }
 181:     let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
 182:     let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
 183:     let status = unsafe {
 184:         QueryDisplayConfig(
 185:             QDC_ONLY_ACTIVE_PATHS,
 186:             &mut path_count,
 187:             paths.as_mut_ptr(),
 188:             &mut mode_count,
 189:             modes.as_mut_ptr(),
 190:             None,
 191:         )
 192:     };
 193:     if status != ERROR_SUCCESS {
 194:         return Err(format!("QueryDisplayConfig failed (win32 error {})", status.0));
 195:     }
 196:     paths.truncate(path_count as usize);
 197: 
 198:     let mut found: Option<f64> = None;
 199:     for path in &paths {
 200:         if path.flags & DISPLAYCONFIG_PATH_ACTIVE == 0 {
 201:             continue;
 202:         }
 203:         let mut source_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
 204:             header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
 205:                 r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
 206:                 size: std::mem::size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
 207:                 adapterId: path.sourceInfo.adapterId,
 208:                 id: path.sourceInfo.id,
 209:             },
 210:             ..Default::default()
 211:         };
 212:         let result = unsafe {
 213:             DisplayConfigGetDeviceInfo(
 214:                 &mut source_name.header as *mut DISPLAYCONFIG_DEVICE_INFO_HEADER,
 215:             )
 216:         };
 217:         if result != 0 {
 218:             log::debug!(
 219:                 "[player][pacing] module=player::pacing DisplayConfigGetDeviceInfo failed for {device_name} (result {result}); skipping path"
 220:             );
 221:             continue;
 222:         }
 223:         let path_device = wide_buffer_to_string(&source_name.viewGdiDeviceName);
 224:         if !path_device.eq_ignore_ascii_case(device_name) {
 225:             continue;
 226:         }
 227:         let path_refresh = (
 228:             path.targetInfo.refreshRate.Numerator,
 229:             path.targetInfo.refreshRate.Denominator,
 230:         );
 231:         let mode_vsync = {
 232:             // SAFETY: modeInfoIdx is a plain union field of the queried path.
 233:             let mode_index = unsafe { path.targetInfo.Anonymous.modeInfoIdx } as usize;
 234:             modes.get(mode_index).and_then(|mode| {
 235:                 if mode.infoType != DISPLAYCONFIG_MODE_INFO_TYPE_TARGET {
 236:                     return None;
 237:                 }
 238:                 // SAFETY: infoType == TARGET means targetMode is the active union member.
 239:                 let vsync = unsafe { mode.Anonymous.targetMode.targetVideoSignalInfo.vSyncFreq };
 240:                 Some((vsync.Numerator, vsync.Denominator))
 241:             })
 242:         };
 243:         let Some(fps) = select_refresh_rate(mode_vsync, Some(path_refresh)) else {
 244:             log::debug!(
 245:                 "[player][pacing] module=player::pacing DisplayConfig path for {device_name} has no valid refresh rate (mode={mode_vsync:?}, path={path_refresh:?}); skipping"
 246:             );
 247:             continue;
 248:         };
 249:         found = Some(match found {
 250:             Some(current) => current.min(fps),
 251:             None => fps,
 252:         });
 253:     }
 254:     match found {
 255:         Some(fps) => Ok(fps),
 256:         None => Err(format!("no active DisplayConfig path matched {device_name}")),
 257:     }
 258: }
 259: 
 260: #[cfg(windows)]
 261: fn detect_refresh_from_current_mode(device_name_wide: &[u16]) -> Result<f64, String> {
 262:     use windows::core::PCWSTR;
 263:     use windows::Win32::Foundation::GetLastError;
 264:     use windows::Win32::Graphics::Gdi::{EnumDisplaySettingsW, DEVMODEW, ENUM_CURRENT_SETTINGS};
 265: 
 266:     let mut devmode = DEVMODEW {
 267:         dmSize: std::mem::size_of::<DEVMODEW>() as u16,
 268:         ..Default::default()
 269:     };
 270:     let ok = unsafe {
 271:         EnumDisplaySettingsW(PCWSTR(device_name_wide.as_ptr()), ENUM_CURRENT_SETTINGS, &mut devmode)
 272:     };
 273:     if !ok.as_bool() {
 274:         let error = unsafe { GetLastError() };
 275:         return Err(format!("EnumDisplaySettingsW failed (win32 error {})", error.0));
 276:     }
 277:     let hz = f64::from(devmode.dmDisplayFrequency);
 278:     // Last-resort fallback: dmDisplayFrequency is whole Hz (fractional modes
 279:     // like 59.94 round to 60). Per Windows docs, 0 or 1 represent the hardware
 280:     // default, not a measured mode.
 281:     if !is_valid_refresh(Some(hz)) || hz <= 1.0 {
 282:         return Err(format!("EnumDisplaySettingsW reported non-current refresh rate {hz} Hz"));
 283:     }
 284:     Ok(hz)
 285: }
 286: 
 287: #[cfg(windows)]
 288: pub(crate) fn detect_refresh_rate(hwnd: usize) -> Result<f64, String> {
 289:     use windows::Win32::Foundation::{GetLastError, HWND};
 290:     use windows::Win32::Graphics::Gdi::{
 291:         GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
 292:     };
 293: 
 294:     if hwnd == 0 {
 295:         return Err("cannot detect display refresh: window handle is 0".to_string());
 296:     }
 297:     let monitor = unsafe {
 298:         MonitorFromWindow(HWND(hwnd as *mut core::ffi::c_void), MONITOR_DEFAULTTONEAREST)
 299:     };
 300:     if monitor.is_invalid() {
 301:         return Err(format!("MonitorFromWindow({hwnd}) returned no monitor"));
 302:     }
 303:     let mut monitor_info = MONITORINFOEXW {
 304:         monitorInfo: MONITORINFO {
 305:             cbSize: std::mem::size_of::<MONITORINFOEXW>() as u32,
 306:             ..Default::default()
 307:         },
 308:         ..Default::default()
 309:     };
 310:     let monitor_ok = unsafe { GetMonitorInfoW(monitor, &mut monitor_info.monitorInfo) };
 311:     if !monitor_ok.as_bool() {
 312:         let error = unsafe { GetLastError() };
 313:         return Err(format!("GetMonitorInfoW({hwnd}) failed (win32 error {})", error.0));
 314:     }
 315:     if !monitor_info.szDevice.contains(&0) {
 316:         return Err(format!("GetMonitorInfoW({hwnd}) returned an unterminated device name"));
 317:     }
 318:     let device_name = wide_buffer_to_string(&monitor_info.szDevice);
 319:     if device_name.is_empty() {
 320:         return Err(format!("GetMonitorInfoW({hwnd}) returned an empty device name"));
 321:     }
 322: 
 323:     match detect_refresh_from_display_config(&device_name) {
 324:         Ok(fps) => Ok(fps),
 325:         Err(display_config_error) => {
 326:             log::debug!(
 327:                 "[player][pacing] module=player::pacing DisplayConfig failed for {device_name}: {display_config_error}; falling back to EnumDisplaySettingsW (whole-Hz)"
 328:             );
 329:             match detect_refresh_from_current_mode(&monitor_info.szDevice) {
 330:                 Ok(fps) => Ok(fps),
 331:                 Err(mode_error) => Err(format!(
 332:                     "display refresh detection failed for {device_name} (hwnd {hwnd}): display config: {display_config_error}; current mode: {mode_error}"
 333:                 )),
 334:             }
 335:         }
 336:     }
 337: }
 338: 
 339: #[cfg(not(windows))]
 340: pub(crate) fn detect_refresh_rate(_hwnd: usize) -> Result<f64, String> {
 341:     Err("display refresh detection is only implemented on Windows".to_string())
 342: }
 343: 
 344: #[cfg(test)]
 345: mod tests {
 346:     use super::*;
 347:     use serde_json::json;
 348: 
 349:     const REPRESENTATIVE_REFRESH_RATES: &[(f64, &str)] = &[
 350:         (60.0, "60"),
 351:         (59.94, "59.94"),
 352:         (75.0, "75"),
 353:         (120.0, "120"),
 354:         (144.0, "144"),
 355:         (165.0, "165"),
 356:         (240.0, "240"),
 357:         (59.94005994005994, "59.94"),
 358:         (119.88, "119.88"),
 359:     ];
 360: 
 361:     #[test]
 362:     fn pacing_engine_options_are_audio_master_without_override() {
 363:         assert_eq!(
 364:             PACING_ENGINE_OPTIONS,
 365:             &[
 366:                 (VIDEO_SYNC_PROPERTY, VIDEO_SYNC_AUDIO),
 367:                 (INTERPOLATION_PROPERTY, INTERPOLATION_DISABLED),
 368:                 (AUDIO_PITCH_PROPERTY, AUDIO_PITCH_CORRECTION_ENABLED),
 369:             ]
 370:         );
 371:         for forbidden in ["display-fps", "display-fps-override"] {
 372:             assert!(
 373:                 !PACING_ENGINE_OPTIONS.iter().any(|(name, _)| *name == forbidden),
 374:                 "{forbidden} must never be pinned in engine options"
 375:             );
 376:         }
 377:     }
 378: 
 379:     #[test]
 380:     fn every_refresh_rate_selects_audio_sync_with_accurate_display_log() {
 381:         for &(fps, expected_display) in REPRESENTATIVE_REFRESH_RATES {
 382:             let plan = PacingPlan::for_refresh(Some(fps));
 383:             assert_eq!(plan.video_sync, VIDEO_SYNC_AUDIO, "fps={fps}");
 384:             let line = EffectivePacing::from_plan(&plan, Some(fps)).log_line();
 385:             for expected in [
 386:                 "module=player::pacing",
 387:                 "video-sync=audio",
 388:                 "interpolation=no",
 389:                 "audio-pitch-correction=yes",
 390:                 &format!("display_fps={expected_display}"),
 391:                 "override=none",
 392:             ] {
 393:                 assert!(
 394:                     line.contains(expected),
 395:                     "fps={fps} line={line} expected {expected}"
 396:                 );
 397:             }
 398:         }
 399:     }
 400: 
 401:     #[test]
 402:     fn unavailable_or_invalid_refresh_keeps_audio_without_default_rate() {
 403:         for raw in [
 404:             None,
 405:             Some(0.0),
 406:             Some(-1.0),
 407:             Some(f64::NAN),
 408:             Some(f64::INFINITY),
 409:             Some(f64::NEG_INFINITY),
 410:         ] {
 411:             let plan = PacingPlan::for_refresh(raw);
 412:             assert_eq!(plan.video_sync, VIDEO_SYNC_AUDIO, "raw={raw:?}");
 413:             let line = EffectivePacing::from_plan(&plan, None).log_line();
 414:             assert!(line.contains("video-sync=audio"), "raw={raw:?} line={line}");
 415:             assert!(
 416:                 line.contains("display_fps=unavailable"),
 417:                 "raw={raw:?} line={line}"
 418:             );
 419:             assert!(line.contains("override=none"), "raw={raw:?} line={line}");
 420:             for forbidden in ["display_fps=60", "override=60", "override=59"] {
 421:                 assert!(
 422:                     !line.contains(forbidden),
 423:                     "raw={raw:?} line={line} must not contain {forbidden}"
 424:                 );
 425:             }
 426:         }
 427:     }
 428: 
 429:     #[test]
 430:     fn no_hardcoded_default_refresh_rate_is_assumed() {
 431:         let source = include_str!("pacing.rs");
 432:         let production = source.split("#[cfg(test)]").next().expect("test module marker");
 433:         for forbidden in ["60.0", "60.0f64", "\"60\"", "= 60", "60Hz"] {
 434:             assert!(
 435:                 !production.contains(forbidden),
 436:                 "production pacing code must not hardcode {forbidden}"
 437:             );
 438:         }
 439:     }
 440: 
 441:     #[test]
 442:     fn override_formatting_preserves_fractional_refresh_rates() {
 443:         assert_eq!(format_refresh_override(60.0), "60");
 444:         assert_eq!(format_refresh_override(59.94), "59.94");
 445:         assert_eq!(format_refresh_override(59.94005994005994), "59.94");
 446:         assert_eq!(format_refresh_override(144.0), "144");
 447:         assert_eq!(format_refresh_override(165.0), "165");
 448:         assert_eq!(format_refresh_override(119.88), "119.88");
 449:     }
 450: 
 451:     #[test]
 452:     fn effective_pacing_log_line_carries_all_effective_values() {
 453:         let effective = EffectivePacing {
 454:             video_sync: "audio".to_string(),
 455:             interpolation: "no".to_string(),
 456:             audio_pitch_correction: "yes".to_string(),
 457:             display_fps: Some(59.94),
 458:             mpv_display_fps: None,
 459:             override_fps: None,
 460:         };
 461:         let line = effective.log_line();
 462:         for expected in [
 463:             "module=player::pacing",
 464:             "video-sync=audio",
 465:             "interpolation=no",
 466:             "audio-pitch-correction=yes",
 467:             "display_fps=59.94",
 468:             "mpv_display_fps=unavailable",
 469:             "override=none",
 470:         ] {
 471:             assert!(line.contains(expected), "line={line} expected {expected}");
 472:         }
 473: 
 474:         let fallback = EffectivePacing {
 475:             video_sync: "audio".to_string(),
 476:             interpolation: "no".to_string(),
 477:             audio_pitch_correction: "yes".to_string(),
 478:             display_fps: None,
 479:             mpv_display_fps: None,
 480:             override_fps: None,
 481:         };
 482:         let fallback_line = fallback.log_line();
 483:         assert!(fallback_line.contains("display_fps=unavailable"), "{fallback_line}");
 484:         assert!(fallback_line.contains("override=none"), "{fallback_line}");
 485:     }
 486: 
 487:     #[test]
 488:     fn refresh_selection_prefers_mode_vsync_over_path_rate() {
 489:         for (mode, path, expected) in [
 490:             (Some((60000, 1001)), Some((60, 1)), 60000.0 / 1001.0),
 491:             (Some((120, 1)), Some((60, 1)), 120.0),
 492:             (Some((75, 1)), Some((60, 1)), 75.0),
 493:             (Some((144, 1)), Some((60, 1)), 144.0),
 494:             (Some((165, 1)), Some((60, 1)), 165.0),
 495:             (Some((240, 1)), Some((60, 1)), 240.0),
 496:             (Some((60000, 1001)), None, 60000.0 / 1001.0),
 497:         ] {
 498:             match select_refresh_rate(mode, path) {
 499:                 Some(fps) => assert!(
 500:                     (fps - expected).abs() < 0.000_001,
 501:                     "mode={mode:?} path={path:?} fps={fps} expected={expected}"
 502:                 ),
 503:                 None => panic!("mode={mode:?} path={path:?} must select {expected}"),
 504:             }
 505:         }
 506:     }
 507: 
 508:     #[test]
 509:     fn refresh_selection_falls_back_to_path_when_mode_invalid() {
 510:         for (mode, path, expected) in [
 511:             (Some((0, 0)), Some((60000, 1001)), 60000.0 / 1001.0),
 512:             (Some((60000, 0)), Some((60000, 1001)), 60000.0 / 1001.0),
 513:             (Some((0, 1)), Some((120, 1)), 120.0),
 514:             (None, Some((144, 1)), 144.0),
 515:             (None, Some((75, 1)), 75.0),
 516:         ] {
 517:             match select_refresh_rate(mode, path) {
 518:                 Some(fps) => assert!(
 519:                     (fps - expected).abs() < 0.000_001,
 520:                     "mode={mode:?} path={path:?} fps={fps} expected={expected}"
 521:                 ),
 522:                 None => panic!("mode={mode:?} path={path:?} must fall back to {expected}"),
 523:             }
 524:         }
 525:     }
 526: 
 527:     #[test]
 528:     fn refresh_selection_rejects_zero_and_invalid_rationals() {
 529:         for (mode, path) in [
 530:             (None, None),
 531:             (Some((0, 0)), Some((0, 0))),
 532:             (Some((60, 0)), Some((60, 0))),
 533:             (Some((0, 1)), Some((0, 1001))),
 534:             (Some((60000, 0)), Some((0, 0))),
 535:         ] {
 536:             assert_eq!(
 537:                 select_refresh_rate(mode, path),
 538:                 None,
 539:                 "mode={mode:?} path={path:?} must be rejected"
 540:             );
 541:         }
 542:     }
 543: 
 544:     #[test]
 545:     fn refresh_rational_formats_expected_rates() {
 546:         for (numerator, denominator, expected) in [
 547:             (60, 1, 60.0),
 548:             (60000, 1001, 59.94005994005994),
 549:             (75, 1, 75.0),
 550:             (120, 1, 120.0),
 551:             (144, 1, 144.0),
 552:             (165, 1, 165.0),
 553:             (240, 1, 240.0),
 554:         ] {
 555:             let fps = refresh_rate_from_rational(numerator, denominator)
 556:                 .unwrap_or_else(|| panic!("{numerator}/{denominator} must be valid"));
 557:             assert!((fps - expected).abs() < 0.000_001, "fps={fps} expected={expected}");
 558:         }
 559:         assert_eq!(refresh_rate_from_rational(60, 0), None, "zero denominator");
 560:         assert_eq!(refresh_rate_from_rational(0, 1), None, "zero refresh");
 561:     }
 562: 
 563:     #[test]
 564:     fn mpv_choice_normalization_accepts_strings_and_flags() {
 565:         assert_eq!(normalize_mpv_choice(&json!("audio")).as_deref(), Some("audio"));
 566:         assert_eq!(normalize_mpv_choice(&json!(false)).as_deref(), Some("no"));
 567:         assert_eq!(normalize_mpv_choice(&json!(true)).as_deref(), Some("yes"));
 568:         assert_eq!(normalize_mpv_choice(&json!(null)), None);
 569:     }
 570: }

================================================================
FILE: src-tauri/src/player/options.rs (261 lines)
================================================================
   1: //! Engine option set for the in-process libmpv engine, ported from the
   2: //! sidecar flag list (mpv/process.rs:106-198).
   3: //!
   4: //! Deliberate deviations from the sidecar flags (see the S1 report DA table):
   5: //! - `--wid` / `--input-ipc-server`: no libmpv equivalent (no window, no pipe).
   6: //! - `--vo=gpu-next,gpu` -> `vo=libmpv` (S2 DA): the `libmpv` VO is the one
   7: //!   that renders through the S2 render context. It is NOT optional and NOT
   8: //!   auto-selected: mpv's autoprobe walks its driver list in order and
   9: //!   `gpu-next` comes before `libmpv`, so with `vo` unset mpv happily opens a
  10: //!   real window (measured 2026-10-09: `current-vo=gpu-next`, visible window
  11: //!   count 0 -> 1 during the S2 diagnostic run). With `vo=libmpv` and no
  12: //!   render context the VO fails loudly instead of falling back to a window â€”
  13: //!   and engine.rs creates the render context at spawn, before any playback.
  14: //!   The `libmpv` VO itself never creates a window (vo_libmpv.c renders only
  15: //!   through the render context); the no-window invariant is test-enforced.
  16: //! - `--log-file`: replaced by in-app logging of `mpv_request_log_messages`.
  17: //! - `--no-terminal` -> `terminal=no` (flag spelling; same effect).
  18: //!
  19: //! Applied with `mpv_set_option_string` BEFORE `mpv_initialize` (client.h
  20: //! requires the player-operation-mode option at that point).
  21: 
  22: /// Fall back to software decoding on the FIRST failed hardware frame (`yes`
  23: /// == 1) instead of mpv's default of 3 failed frames. Keeps spam low on
  24: /// codecs the GPU cannot decode (e.g. AV1 on Pascal) while leaving
  25: /// `hwdec=auto-safe` in charge of choosing hardware for supported codecs.
  26: pub(crate) const HWDEC_SOFTWARE_FALLBACK: &str = "yes";
  27: 
  28: /// The exact option set, in application order.
  29: pub(crate) const ENGINE_OPTIONS: &[(&str, &str)] = &[
  30:     // The render context is the video output (see the module docs above).
  31:     ("vo", "libmpv"),
  32:     ("hwdec", "auto-safe"),
  33:     ("hwdec-software-fallback", HWDEC_SOFTWARE_FALLBACK),
  34:     ("terminal", "no"),
  35:     // Never read the user's %APPDATA%\mpv\mpv.conf / watch-later state: e.g. a
  36:     // stray `pause=yes` would freeze every track drplay loads.
  37:     ("config", "no"),
  38:     // User scripts run arbitrary code inside the engine: stay a pure engine.
  39:     ("load-scripts", "no"),
  40:     ("idle", "yes"),
  41:     ("gapless-audio", "yes"),
  42:     ("prefetch-playlist", "no"),
  43:     // Audio-master pacing: the custom async DirectComposition present cannot
  44:     // provide the vsync-blocked presentation display-* sync modes require, so
  45:     // audio timing drives A/V sync. No GPU interpolation; keep audio pitch
  46:     // natural (harmless/explicit when sync speed is 1.0).
  47:     ("video-sync", super::pacing::VIDEO_SYNC_AUDIO),
  48:     ("interpolation", super::pacing::INTERPOLATION_DISABLED),
  49:     ("audio-pitch-correction", super::pacing::AUDIO_PITCH_CORRECTION_ENABLED),
  50:     // Only meaningful WITHOUT the stream cache: the mpv manual says that when
  51:     // the cache is enabled "--demuxer-readahead-secs ... is mostly ignored
  52:     // (--cache-secs will override this. Technically, the maximum of both
  53:     // options is used)". So this is the floor, not the window â€” raising it
  54:     // buys nothing while `cache=yes`. Constraint: readahead-secs <= cache-secs
  55:     // (30 <= 60); if a later change ever pushed readahead above cache-secs the
  56:     // pair would stop describing itself and this line would silently take over
  57:     // the window.
  58:     ("demuxer-readahead-secs", "30"),
  59:     // Seconds-based cap on the forward cache: 60s, up from 30s, so the window
  60:     // can hold a full minute of high-bitrate video. Note this cap is NOT what
  61:     // binds on heavy files â€” the byte cap below is ("use up to --cache-secs
  62:     // for the cache size (but still limited to --demuxer-max-bytes)", mpv
  63:     // manual). Both are kept because the seconds cap is what keeps low-bitrate
  64:     // audio/1080p downloads from wandering far ahead.
  65:     ("cache-secs", "60"),
  66:     // Resume quickly after a seek/underrun: the upstream TTFB already
  67:     // dominates, so don't add a full second of resume-wait on top.
  68:     ("cache-pause-wait", "0.2"),
  69:     // The BACK window stays narrow (8MiB < the forward cap below): it only has
  70:     // to keep seeks just behind the playhead cheap, and backward seeks past it
  71:     // are cheap anyway â€” streams are served through the localhost proxy, which
  72:     // returns proper 206 Range responses. Keeping back < forward is an
  73:     // invariant (mpv "still limits the total cache usage to the sum of the
  74:     // forward and backward cache"), test-enforced.
  75:     ("demuxer-max-back-bytes", "8MiB"),
  76:     // The FORWARD window: 256MiB, up from 64MiB, sized by arithmetic instead
  77:     // of taste. At 40Mbps (= 5 MB/s) 256MiB buys ~53s of video and 64MiB bought
  78:     // only ~13,4s; a 4K ~100Mbps source (= 12,5 MB/s) gets ~21s instead of
  79:     // ~5,4s. Below ~10s mpv enters its buffering pause (`cache-pause` defaults
  80:     // to `yes`) â€” a spinner mid-playback â€” and that happens well BEFORE the
  81:     // proxy's 20s upstream-idle abort, i.e. the exact stall the proxy timeout
  82:     // was meant to pre-empt.
  83:     // RAM budget, per stream, all resident (`cache-on-disk` stays off):
  84:     // 256MiB forward + 8MiB back + 128MiB cover cache
  85:     // (protocol/cover/cache.rs) = ~392MiB worst case.
  86:     ("demuxer-max-bytes", "256MiB"),
  87:     ("cache", "yes"),
  88:     // Windows SMTC is app-owned (src/media_controls.rs): mpv must not register
  89:     // a second session nor grab the media keys.
  90:     ("media-controls", "no"),
  91:     ("input-media-keys", "no"),
  92:     // ---- mpv's OWN UI, suppressed (React is the only player UI) ------------
  93:     ("osc", "no"),
  94:     ("osd-level", "0"),
  95:     ("input-cursor", "no"),
  96:     ("input-default-bindings", "no"),
  97:     ("input-vo-keyboard", "no"),
  98:     // The sidecar needed this AFTER --wid (which implies pseudo-gui); kept
  99:     // unconditionally so the invariant is explicit.
 100:     ("player-operation-mode", "cplayer"),
 101: ];
 102: 
 103: #[cfg(test)]
 104: mod tests {
 105:     use super::*;
 106: 
 107:     /// The ported set must be exactly the frozen list: sidecar flags that
 108:     /// survive the migration. Flags with no libmpv equivalent (`wid`,
 109:     /// `input-ipc-server`, `log-file`) must never sneak back in, and `vo` must
 110:     /// be exactly `libmpv`: it is the only VO that renders through the S2
 111:     /// render context (autoprobe would otherwise pick `gpu-next` and open a
 112:     /// window â€” measured, see the module docs).
 113:     #[test]
 114:     fn engine_options_match_the_frozen_port_of_the_sidecar_flags() {
 115:         let options = ENGINE_OPTIONS;
 116:         let expected: &[(&str, &str)] = &[
 117:             ("vo", "libmpv"),
 118:             ("hwdec", "auto-safe"),
 119:             ("hwdec-software-fallback", "yes"),
 120:             ("terminal", "no"),
 121:             ("config", "no"),
 122:             ("load-scripts", "no"),
 123:             ("idle", "yes"),
 124:             ("gapless-audio", "yes"),
 125:             ("prefetch-playlist", "no"),
 126:             ("video-sync", "audio"),
 127:             ("interpolation", "no"),
 128:             ("audio-pitch-correction", "yes"),
 129:             ("demuxer-readahead-secs", "30"),
 130:             ("cache-secs", "60"),
 131:             ("cache-pause-wait", "0.2"),
 132:             ("demuxer-max-back-bytes", "8MiB"),
 133:             ("demuxer-max-bytes", "256MiB"),
 134:             ("cache", "yes"),
 135:             ("media-controls", "no"),
 136:             ("input-media-keys", "no"),
 137:             ("osc", "no"),
 138:             ("osd-level", "0"),
 139:             ("input-cursor", "no"),
 140:             ("input-default-bindings", "no"),
 141:             ("input-vo-keyboard", "no"),
 142:             ("player-operation-mode", "cplayer"),
 143:         ];
 144:         assert_eq!(options, expected, "the option set is frozen by the S1 slice");
 145:         assert!(
 146:             options.contains(&("vo", "libmpv")),
 147:             "vo must be exactly libmpv (the render-context VO); anything else either discards frames or opens a window"
 148:         );
 149:         for forbidden in ["wid", "input-ipc-server", "log-file"] {
 150:             assert!(
 151:                 !options.iter().any(|(name, _)| *name == forbidden),
 152:                 "{forbidden} has no libmpv equivalent and must not be ported"
 153:             );
 154:         }
 155:     }
 156: 
 157:     const MIB: u64 = 1024 * 1024;
 158:     /// At least this much video must fit in the FORWARD cache. Under that, mpv
 159:     /// buffers (spinner) long before the stream proxy's 20s upstream-idle abort
 160:     /// could hand over a read error â€” the stall this window exists to avoid.
 161:     const MIN_USABLE_FORWARD_SECONDS: u64 = 15;
 162:     /// The heavy end of what drplay streams over Drive: a 4K remux at
 163:     /// ~100Mbps = 12,5 MiB/s. Sizing is checked against this, not against a
 164:     /// 1080p baseline that would pass on any window.
 165:     const HIGH_BITRATE_BYTES_PER_SEC: u64 = 100 * MIB / 8;
 166: 
 167:     fn option(name: &str) -> &'static str {
 168:         ENGINE_OPTIONS
 169:             .iter()
 170:             .find(|(key, _)| *key == name)
 171:             .map(|(_, value)| *value)
 172:             .unwrap_or_else(|| panic!("{name} must be part of ENGINE_OPTIONS"))
 173:     }
 174: 
 175:     #[test]
 176:     fn pacing_options_do_not_pin_a_fixed_refresh_rate() {
 177:         for forbidden in ["display-fps", "display-fps-override"] {
 178:             assert!(
 179:                 !ENGINE_OPTIONS.iter().any(|(name, _)| *name == forbidden),
 180:                 "{forbidden} must be driven at runtime from the detected monitor refresh, not pinned in options"
 181:             );
 182:         }
 183:         assert_eq!(option("video-sync"), "audio");
 184:         assert_eq!(option("interpolation"), "no");
 185:         assert_eq!(option("audio-pitch-correction"), "yes");
 186:         for name in ["video-sync", "interpolation", "audio-pitch-correction"] {
 187:             assert_ne!(option(name), "60", "{name} must not hardcode a refresh rate");
 188:         }
 189:     }
 190: 
 191:     /// Parse mpv's `<bytesize>` spelling (`8MiB`, `1GiB`, or plain digits).
 192:     fn bytes_of(name: &str) -> u64 {
 193:         let raw = option(name);
 194:         let (digits, multiplier) = if let Some(digits) = raw.strip_suffix("GiB") {
 195:             (digits, MIB * 1024)
 196:         } else if let Some(digits) = raw.strip_suffix("MiB") {
 197:             (digits, MIB)
 198:         } else {
 199:             (raw, 1)
 200:         };
 201:         let value = digits
 202:             .trim()
 203:             .parse::<u64>()
 204:             .unwrap_or_else(|parse_error| panic!("{name}={raw} is not a byte size: {parse_error}"));
 205:         value * multiplier
 206:     }
 207: 
 208:     fn seconds_of(name: &str) -> u64 {
 209:         let raw = option(name);
 210:         raw.trim().parse::<u64>().unwrap_or_else(|parse_error| {
 211:             panic!("{name}={raw} is not a whole number of seconds: {parse_error}")
 212:         })
 213:     }
 214: 
 215:     /// Guards the RELATIONSHIPS the cache window is built on, not the values
 216:     /// themselves: the frozen-port test above catches a typo, this one catches
 217:     /// a later tuning pass that leaves every number individually plausible
 218:     /// while breaking what they mean together.
 219:     #[test]
 220:     fn cache_window_invariants_hold_for_any_future_tuning() {
 221:         let forward = bytes_of("demuxer-max-bytes");
 222:         let back = bytes_of("demuxer-max-back-bytes");
 223:         let cache_secs = seconds_of("cache-secs");
 224:         let readahead_secs = seconds_of("demuxer-readahead-secs");
 225: 
 226:         // mpv: "This still limits the total cache usage to the sum of the
 227:         // forward and backward cache". Forward must dominate, or the back
 228:         // window (which only serves seeks just behind the playhead) eats the
 229:         // budget that playback itself needs. 0 is worse: it drops past packets
 230:         // that are seek points.
 231:         assert!(
 232:             back < forward,
 233:             "demuxer-max-back-bytes ({back} B) must stay below demuxer-max-bytes ({forward} B): \
 234:              the back window is for seeks behind the playhead, the forward window is for playback"
 235:         );
 236:         assert!(back > 0, "a 0-byte back window drops past seek points; leave room for them");
 237: 
 238:         // mpv: with the cache enabled "--cache-secs will override this
 239:         // (--demuxer-readahead-secs). Technically, the maximum of both options
 240:         // is used". So readahead above cache-secs silently becomes the window,
 241:         // and cache-secs stops describing what is buffered â€” the exact
 242:         // confusion that makes the next tuning pass size the wrong knob.
 243:         assert!(
 244:             readahead_secs <= cache_secs,
 245:             "demuxer-readahead-secs ({readahead_secs}s) must not exceed cache-secs ({cache_secs}s): \
 246:              mpv uses the maximum of the two, so a larger readahead silently takes over the window"
 247:         );
 248: 
 249:         // The point of the byte cap: a minute of seconds is worthless if the
 250:         // bytes run out first at 4K bitrates. Keep at least
 251:         // MIN_USABLE_FORWARD_SECONDS of the heaviest stream we expect.
 252:         let needed = HIGH_BITRATE_BYTES_PER_SEC * MIN_USABLE_FORWARD_SECONDS;
 253:         assert!(
 254:             forward >= needed,
 255:             "demuxer-max-bytes ({forward} B) holds only {}s at {HIGH_BITRATE_BYTES_PER_SEC} B/s \
 256:              (~100Mbps) â€” need >= {MIN_USABLE_FORWARD_SECONDS}s ({needed} B) or mpv buffers and pauses \
 257:              below the proxy's 20s idle abort",
 258:             forward / HIGH_BITRATE_BYTES_PER_SEC
 259:         );
 260:     }
 261: }

================================================================
FILE: src-tauri/src/player/stats.rs (336 lines)
================================================================
   1: //! Decode/drop counters logged at info level for owner verification.
   2: //!
   3: //! `StatsPoller` is the pure state machine (interval gating, sample cache,
   4: //! query-failure dedup); the engine event thread owns the mpv FFI queries and
   5: //! logs exactly one info line per interval with stable `key=value` fields.
   6: 
   7: use std::collections::{BTreeMap, BTreeSet};
   8: use std::time::{Duration, Instant};
   9: 
  10: use serde_json::Value;
  11: 
  12: pub(crate) const STATS_POLL_INTERVAL: Duration = Duration::from_secs(5);
  13: pub(crate) const STATS_MODULE: &str = "player::stats";
  14: pub(crate) const VO_CONFIGURED_PROPERTY: &str = "vo-configured";
  15: pub(crate) const PAUSE_PROPERTY: &str = "pause";
  16: pub(crate) const FRAME_DROP_COUNT_PROPERTY: &str = "frame-drop-count";
  17: pub(crate) const DECODER_FRAME_DROP_COUNT_PROPERTY: &str = "decoder-frame-drop-count";
  18: pub(crate) const MISTIMED_FRAME_COUNT_PROPERTY: &str = "mistimed-frame-count";
  19: pub(crate) const VO_DELAYED_FRAME_COUNT_PROPERTY: &str = "vo-delayed-frame-count";
  20: pub(crate) const DISPLAY_SYNC_ACTIVE_PROPERTY: &str = "display-sync-active";
  21: pub(crate) const ESTIMATED_DISPLAY_FPS_PROPERTY: &str = "estimated-display-fps";
  22: pub(crate) const HWDEC_CURRENT_PROPERTY: &str = "hwdec-current";
  23: pub(crate) const AVSYNC_PROPERTY: &str = "avsync";
  24: pub(crate) const TOTAL_AVSYNC_CHANGE_PROPERTY: &str = "total-avsync-change";
  25: pub(crate) const AUDIO_DELAY_PROPERTY: &str = "audio-delay";
  26: pub(crate) const AUDIO_SPEED_CORRECTION_PROPERTY: &str = "audio-speed-correction";
  27: pub(crate) const VIDEO_SPEED_CORRECTION_PROPERTY: &str = "video-speed-correction";
  28: pub(crate) const VSYNC_RATIO_PROPERTY: &str = "vsync-ratio";
  29: 
  30: /// Properties reported on every stats info line, in display order.
  31: pub(crate) const STATS_PROPERTIES: &[&str] = &[
  32:     FRAME_DROP_COUNT_PROPERTY,
  33:     DECODER_FRAME_DROP_COUNT_PROPERTY,
  34:     MISTIMED_FRAME_COUNT_PROPERTY,
  35:     VO_DELAYED_FRAME_COUNT_PROPERTY,
  36:     DISPLAY_SYNC_ACTIVE_PROPERTY,
  37:     ESTIMATED_DISPLAY_FPS_PROPERTY,
  38:     HWDEC_CURRENT_PROPERTY,
  39:     AVSYNC_PROPERTY,
  40:     TOTAL_AVSYNC_CHANGE_PROPERTY,
  41:     AUDIO_DELAY_PROPERTY,
  42:     AUDIO_SPEED_CORRECTION_PROPERTY,
  43:     VIDEO_SPEED_CORRECTION_PROPERTY,
  44:     VSYNC_RATIO_PROPERTY,
  45: ];
  46: 
  47: pub(crate) type PropertyMap = BTreeMap<&'static str, Value>;
  48: 
  49: /// Interval gate + last-sample cache for the engine event thread. Pure state
  50: /// so interval gating, load reset, query-failure dedup and final summary are
  51: /// unit-testable without libmpv.
  52: #[derive(Debug)]
  53: pub(crate) struct StatsPoller {
  54:     next_poll: Instant,
  55:     last_sample: Option<PropertyMap>,
  56:     logged_query_failures: BTreeSet<&'static str>,
  57: }
  58: 
  59: impl StatsPoller {
  60:     pub(crate) fn new(now: Instant) -> Self {
  61:         Self {
  62:             next_poll: now + STATS_POLL_INTERVAL,
  63:             last_sample: None,
  64:             logged_query_failures: BTreeSet::new(),
  65:         }
  66:     }
  67: 
  68:     /// Returns true when an interval elapsed and advances the next deadline.
  69:     pub(crate) fn is_due(&mut self, now: Instant) -> bool {
  70:         if now < self.next_poll {
  71:             return false;
  72:         }
  73:         self.next_poll = now + STATS_POLL_INTERVAL;
  74:         true
  75:     }
  76: 
  77:     pub(crate) fn reset_for_load(&mut self, now: Instant) {
  78:         self.last_sample = None;
  79:         self.logged_query_failures.clear();
  80:         self.next_poll = now + STATS_POLL_INTERVAL;
  81:     }
  82: 
  83:     /// True exactly once per property per media load so repeated failed
  84:     /// queries do not spam the debug log every tick.
  85:     pub(crate) fn should_log_query_failure(&mut self, property: &'static str) -> bool {
  86:         self.logged_query_failures.insert(property)
  87:     }
  88: 
  89:     pub(crate) fn record_sample(&mut self, sample: PropertyMap) {
  90:         self.last_sample = Some(sample);
  91:     }
  92: 
  93:     /// Final info line for the ending load, built from the last periodic
  94:     /// sample; clears the cached sample so it is logged at most once.
  95:     pub(crate) fn final_line_and_reset(&mut self) -> Option<String> {
  96:         self.last_sample
  97:             .take()
  98:             .map(|sample| format_stats_line(&sample, true))
  99:     }
 100: }
 101: 
 102: /// Only log stats while video output is configured and playback is not
 103: /// paused; audio-only loads and idle engines stay silent.
 104: pub(crate) fn should_log_stats_sample(properties: &PropertyMap) -> bool {
 105:     properties.get(VO_CONFIGURED_PROPERTY) == Some(&Value::Bool(true))
 106:         && properties.get(PAUSE_PROPERTY) != Some(&Value::Bool(true))
 107: }
 108: 
 109: /// Stable one-line `key=value` format; unavailable/null properties render as
 110: /// `n/a` so the line shape never changes.
 111: pub(crate) fn format_stats_line(properties: &PropertyMap, final_summary: bool) -> String {
 112:     let mut line = format!("module={STATS_MODULE}");
 113:     if final_summary {
 114:         line.push_str(" final=yes");
 115:     }
 116:     for property in STATS_PROPERTIES {
 117:         line.push(' ');
 118:         line.push_str(property);
 119:         line.push('=');
 120:         line.push_str(&format_property(properties.get(property)));
 121:     }
 122:     line
 123: }
 124: 
 125: fn format_property(value: Option<&Value>) -> String {
 126:     match value {
 127:         None | Some(Value::Null) => "n/a".to_string(),
 128:         Some(Value::Bool(flag)) => flag.to_string(),
 129:         Some(Value::Number(number)) => format_number(number),
 130:         Some(Value::String(text)) => {
 131:             let trimmed = text.trim();
 132:             if trimmed.is_empty() {
 133:                 "n/a".to_string()
 134:             } else {
 135:                 trimmed.split_whitespace().collect::<Vec<_>>().join("_")
 136:             }
 137:         }
 138:         Some(_) => "n/a".to_string(),
 139:     }
 140: }
 141: 
 142: fn format_number(number: &serde_json::Number) -> String {
 143:     if let Some(integer) = number.as_i64() {
 144:         return integer.to_string();
 145:     }
 146:     if let Some(unsigned) = number.as_u64() {
 147:         return unsigned.to_string();
 148:     }
 149:     match number.as_f64() {
 150:         Some(value) if value.is_finite() => format_f64(value),
 151:         _ => "n/a".to_string(),
 152:     }
 153: }
 154: 
 155: fn format_f64(value: f64) -> String {
 156:     let rounded = (value * 1000.0).round() / 1000.0;
 157:     let text = format!("{rounded:.3}");
 158:     if text == "-0.000" {
 159:         "0.000".to_string()
 160:     } else {
 161:         text
 162:     }
 163: }
 164: 
 165: #[cfg(test)]
 166: mod tests {
 167:     use super::*;
 168: 
 169:     fn sample(pairs: Vec<(&'static str, Value)>) -> BTreeMap<&'static str, Value> {
 170:         pairs.into_iter().collect()
 171:     }
 172: 
 173:     #[test]
 174:     fn format_stats_line_zero_drops_has_every_required_field() {
 175:         let properties = sample(vec![
 176:             ("frame-drop-count", serde_json::json!(0)),
 177:             ("decoder-frame-drop-count", serde_json::json!(0)),
 178:             ("mistimed-frame-count", serde_json::json!(0)),
 179:             ("vo-delayed-frame-count", serde_json::json!(0)),
 180:             ("display-sync-active", serde_json::json!(true)),
 181:             ("estimated-display-fps", serde_json::json!(59.94)),
 182:             ("hwdec-current", serde_json::json!("no")),
 183:             ("avsync", serde_json::json!(0.0)),
 184:             ("total-avsync-change", serde_json::json!(0.0)),
 185:             ("audio-delay", serde_json::json!(0.0)),
 186:             ("audio-speed-correction", serde_json::json!(1.0)),
 187:             ("video-speed-correction", serde_json::json!(1.0)),
 188:             ("vsync-ratio", serde_json::json!(1.0)),
 189:         ]);
 190:         let line = format_stats_line(&properties, false);
 191:         for expected in [
 192:             "module=player::stats",
 193:             "frame-drop-count=0",
 194:             "decoder-frame-drop-count=0",
 195:             "mistimed-frame-count=0",
 196:             "vo-delayed-frame-count=0",
 197:             "display-sync-active=true",
 198:             "estimated-display-fps=59.940",
 199:             "hwdec-current=no",
 200:             "avsync=0.000",
 201:             "total-avsync-change=0.000",
 202:             "audio-delay=0.000",
 203:             "audio-speed-correction=1.000",
 204:             "video-speed-correction=1.000",
 205:             "vsync-ratio=1.000",
 206:         ] {
 207:             assert!(line.contains(expected), "line={line} expected {expected}");
 208:         }
 209:         assert!(!line.contains("final=yes"));
 210:         let final_line = format_stats_line(&properties, true);
 211:         assert!(final_line.contains("final=yes"), "final={final_line}");
 212:     }
 213: 
 214:     #[test]
 215:     fn format_stats_line_mixed_values_and_missing_fields_use_na() {
 216:         let properties = sample(vec![
 217:             ("frame-drop-count", serde_json::json!(12)),
 218:             ("display-sync-active", serde_json::json!(false)),
 219:             ("estimated-display-fps", serde_json::json!(60.0)),
 220:             ("hwdec-current", serde_json::json!("d3d11va")),
 221:             ("mistimed-frame-count", Value::Null),
 222:             ("vo-delayed-frame-count", serde_json::json!("")),
 223:             ("avsync", serde_json::json!(-0.0256)),
 224:             ("total-avsync-change", serde_json::json!(-0.004)),
 225:             ("audio-delay", serde_json::json!(-0.05)),
 226:             ("audio-speed-correction", serde_json::json!(1.0002)),
 227:             ("vsync-ratio", serde_json::json!(1.041666)),
 228:         ]);
 229:         let line = format_stats_line(&properties, false);
 230:         for expected in [
 231:             "frame-drop-count=12",
 232:             "decoder-frame-drop-count=n/a",
 233:             "mistimed-frame-count=n/a",
 234:             "vo-delayed-frame-count=n/a",
 235:             "display-sync-active=false",
 236:             "estimated-display-fps=60.000",
 237:             "hwdec-current=d3d11va",
 238:             "avsync=-0.026",
 239:             "total-avsync-change=-0.004",
 240:             "audio-delay=-0.050",
 241:             "audio-speed-correction=1.000",
 242:             "video-speed-correction=n/a",
 243:             "vsync-ratio=1.042",
 244:         ] {
 245:             assert!(line.contains(expected), "line={line} expected {expected}");
 246:         }
 247:     }
 248: 
 249:     #[test]
 250:     fn format_stats_line_signs_and_rounds_avsync_values_to_three_decimals() {
 251:         let properties = sample(vec![
 252:             ("avsync", serde_json::json!(0.01234)),
 253:             ("total-avsync-change", serde_json::json!(-0.0001)),
 254:             ("audio-delay", serde_json::json!(-0.0)),
 255:             ("audio-speed-correction", serde_json::json!(0.9996)),
 256:             ("video-speed-correction", serde_json::json!(1.0004)),
 257:             ("vsync-ratio", serde_json::json!(1.23456)),
 258:         ]);
 259:         let line = format_stats_line(&properties, false);
 260:         for expected in [
 261:             "avsync=0.012",
 262:             "total-avsync-change=0.000",
 263:             "audio-delay=0.000",
 264:             "audio-speed-correction=1.000",
 265:             "video-speed-correction=1.000",
 266:             "vsync-ratio=1.235",
 267:         ] {
 268:             assert!(line.contains(expected), "line={line} expected {expected}");
 269:         }
 270:         assert!(!line.contains("-0.000"), "negative zero must render as 0.000: {line}");
 271:     }
 272: 
 273:     #[test]
 274:     fn stats_poller_gates_by_interval_and_resets_on_new_load() {
 275:         let start = Instant::now();
 276:         let mut poller = StatsPoller::new(start);
 277:         assert!(!poller.is_due(start + Duration::from_millis(4_999)));
 278:         assert!(poller.is_due(start + STATS_POLL_INTERVAL));
 279:         assert!(!poller.is_due(start + STATS_POLL_INTERVAL + Duration::from_millis(1)));
 280:         assert!(poller.is_due(start + STATS_POLL_INTERVAL * 2));
 281: 
 282:         let reset_at = start + STATS_POLL_INTERVAL * 2 + Duration::from_secs(1);
 283:         poller.record_sample(sample(vec![("frame-drop-count", serde_json::json!(1))]));
 284:         poller.reset_for_load(reset_at);
 285:         assert!(poller.final_line_and_reset().is_none(), "reset clears the previous load's sample");
 286:         assert!(!poller.is_due(reset_at + Duration::from_secs(1)));
 287:         assert!(poller.is_due(reset_at + STATS_POLL_INTERVAL));
 288:     }
 289: 
 290:     #[test]
 291:     fn stats_poller_logs_each_query_failure_once_per_load() {
 292:         let start = Instant::now();
 293:         let mut poller = StatsPoller::new(start);
 294:         assert!(poller.should_log_query_failure("hwdec-current"));
 295:         assert!(!poller.should_log_query_failure("hwdec-current"));
 296:         assert!(poller.should_log_query_failure("frame-drop-count"));
 297:         poller.reset_for_load(start);
 298:         assert!(
 299:             poller.should_log_query_failure("hwdec-current"),
 300:             "a new load gets its own one-per-property failure log"
 301:         );
 302:     }
 303: 
 304:     #[test]
 305:     fn stats_sample_is_logged_only_while_video_playback_is_active() {
 306:         let mut active = sample(vec![
 307:             (VO_CONFIGURED_PROPERTY, serde_json::json!(true)),
 308:             (PAUSE_PROPERTY, serde_json::json!(false)),
 309:         ]);
 310:         assert!(should_log_stats_sample(&active));
 311: 
 312:         active.insert(PAUSE_PROPERTY, serde_json::json!(true));
 313:         assert!(!should_log_stats_sample(&active), "paused playback is skipped");
 314: 
 315:         active.insert(PAUSE_PROPERTY, serde_json::json!(false));
 316:         active.insert(VO_CONFIGURED_PROPERTY, serde_json::json!(false));
 317:         assert!(!should_log_stats_sample(&active), "audio-only/no VO is skipped");
 318: 
 319:         active.remove(VO_CONFIGURED_PROPERTY);
 320:         assert!(!should_log_stats_sample(&active), "missing VO flag is skipped safely");
 321:     }
 322: 
 323:     #[test]
 324:     fn stats_poller_final_summary_uses_last_sample_and_marks_final() {
 325:         let mut poller = StatsPoller::new(Instant::now());
 326:         poller.record_sample(sample(vec![
 327:             ("frame-drop-count", serde_json::json!(3)),
 328:             ("hwdec-current", serde_json::json!("no")),
 329:         ]));
 330:         let final_line = poller.final_line_and_reset().expect("last sample becomes final summary");
 331:         assert!(final_line.contains("final=yes"), "final={final_line}");
 332:         assert!(final_line.contains("frame-drop-count=3"), "final={final_line}");
 333:         assert!(final_line.contains("hwdec-current=no"), "final={final_line}");
 334:         assert!(poller.final_line_and_reset().is_none(), "final summary logged at most once");
 335:     }
 336: }

================================================================
FILE: src-tauri/src/player/mod.rs (49 lines)
================================================================
   1: //! Player engine dispatcher: routes the four `mpv_*` commands to the
   2: //! in-process libmpv engine by default; the legacy mpv.exe sidecar is used
   3: //! when `DRPLAY_PLAYER_ENGINE=legacy|sidecar` asks for it, when the startup
   4: //! probe cannot find `libmpv-2.dll`, or when libmpv fails to spawn (silent
   5: //! fallback, logged only). The command/event wire contract
   6: //! is frozen in VIDEO-LIBMPV-MIGRATION-PLAN.md ("FROZEN INTERFACE CONTRACT")
   7: //! and is shared with the sidecar through the same `EventSink`/`IpcMessage`
   8: //! types, so both engines emit byte-identical payloads.
   9: 
  10: mod engine;
  11: mod engine_mode;
  12: mod events;
  13: mod ffi;
  14: mod lifecycle;
  15: pub(crate) mod options;
  16: pub(crate) mod pacing;
  17: pub(crate) mod stats;
  18: mod render;
  19: mod surface;
  20: #[cfg(test)]
  21: mod tests;
  22: 
  23: // Engine mode: the single owner of ACTIVE_ENGINE.
  24: pub(crate) use engine_mode::{
  25:     active_engine, initialize_engine_state, is_libmpv_active, set_active_engine, ActiveEngine,
  26: };
  27: // Slice 3 surface: the read-only snapshot exposed by
  28: // `playback_runtime::commands::get_mpv_fallback_status`. Nothing here can
  29: // change the engine decision.
  30: pub(crate) use engine_mode::{engine_state, EngineState, UnavailableReason};
  31: // Lifecycle: the single owner of ENGINE + LIFECYCLE_GATE (gate -> slot).
  32: pub(crate) use lifecycle::{
  33:     command, engine_status, get_property, has_unresolved_engine_failure, shutdown, spawn,
  34:     teardown_for_exit,
  35: };
  36: // Native composition surface: the single owner of SURFACE_* / ACTIVE_SURFACE.
  37: pub(crate) use surface::{
  38:     replay_surface_after_fallback, video_surface_acquire, video_surface_first_frame_presented,
  39:     video_surface_retarget, video_surface_set_rect_from, video_surface_set_visible_from,
  40: };
  41: pub(crate) use surface::RetargetOutcome;
  42: 
  43: #[cfg(test)]
  44: use engine_mode::{preferred_engine_from, startup_engine};
  45: #[cfg(test)]
  46: use lifecycle::{
  47:     ensure_spawned, ensure_spawned_with_window, shutdown_slot, status_from_slot, EngineSlot,
  48:     LIFECYCLE_GATE,
  49: };

================================================================
FILE: src-tauri/src/video_host.rs (305 lines)
================================================================
   1: //! Native child HWND video host: the single paint target mpv renders into,
   2: //! living inside the Tauri main window's client area.
   3: //!
   4: //! Why a child HWND at all (VIDEO-EMBEDDING-ARCHITECTURE.md): a native child
   5: //! window always paints ABOVE the WebView2 surface, so React can never draw on
   6: //! top of the video, and mpv needs no window of its own â€” `--wid` makes it
   7: //! render straight into the handle returned here. DrPlay's own controls stay
   8: //! where they already are, structurally OUTSIDE the video rect.
   9: //!
  10: //! Threading: the window is created by `video_host_acquire`, a SYNCHRONOUS
  11: //! Tauri command. Tauri invokes a sync command inline on the thread that
  12: //! received the webview IPC message â€” the UI/main thread â€” so the child window
  13: //! is created on, and its WndProc dispatched by, the thread that owns the
  14: //! main window. `mpv_spawn` (async, tokio worker) therefore only READS the
  15: //! stored handle; it never creates a window, because a window created on a tokio
  16: //! worker would have no message pump.
  17: //!
  18: //! Right-click: the WND that the mouse actually lands on is subclassed (mpv's
  19: //! own child HWND when it is there, the host otherwise) â€” no overlay window, no
  20: //! per-mousemove work of any kind. See `video_input_wnd_proc`.
  21: //!
  22: //! Every Win32 call that can fail returns `Err`/`false` and is logged with
  23: //! context. Nothing here panics: a missing video host degrades to mpv's own
  24: //! window, which is the pre-slice behavior.
  25: //!
  26: //! Layout: `geometry` holds the pure helpers, `input` owns the one live
  27: //! `SUBCLASS` entry, and `window` owns the one live `HOST` handle; this module
  28: //! is the public entry point (Tauri commands and the crate-facing re-exports).
  29: 
  30: use windows_sys::Win32::Foundation::{COLORREF, HWND};
  31: use windows_sys::Win32::UI::WindowsAndMessaging::{
  32:     SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
  33: };
  34: 
  35: #[cfg(test)]
  36: use geometry::{client_point, screen_point};
  37: #[cfg(test)]
  38: use input::{
  39:     install_subclass, is_context_menu_click, mpv_child, restore_subclass, video_input_wnd_proc,
  40:     window_process,
  41: };
  42: #[cfg(test)]
  43: use std::sync::Mutex;
  44: #[cfg(test)]
  45: use window::{own_visible, register_host_class};
  46: #[cfg(test)]
  47: use windows_sys::Win32::Foundation::{LPARAM, LRESULT, POINT};
  48: #[cfg(test)]
  49: use windows_sys::Win32::UI::WindowsAndMessaging::{
  50:     CreateWindowExW, DestroyWindow, GetWindowLongPtrW, GWLP_WNDPROC, GWL_STYLE, MA_NOACTIVATE,
  51:     WM_MOUSEACTIVATE, WM_RBUTTONUP, WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS, WS_VISIBLE,
  52: };
  53: 
  54: mod geometry;
  55: mod input;
  56: mod window;
  57: 
  58: pub(crate) use geometry::{clamp_rect, wide};
  59: pub(crate) use window::{current_hwnd, destroy, main_window_hwnd};
  60: 
  61: use input::{attach_input_subclass, focus_webview, subclass_slot_is_empty};
  62: use window::{ensure, set_rect_raw, set_visible_raw, HOST};
  63: 
  64: /// Label of the one Tauri window the host is parented to.
  65: const MAIN_WINDOW_LABEL: &str = "main";
  66: 
  67: /// Window class name. Own class (not a built-in one like "STATIC") so the WndProc
  68: /// and the class background are stated here instead of inherited from a class
  69: /// whose behavior we do not control.
  70: const HOST_CLASS_NAME: &str = "DrPlayVideoHost";
  71: 
  72: /// Frontend event carrying a right-click on the video area; payload is
  73: /// `{ "x": i32, "y": i32 }` in PHYSICAL screen pixels. Kept verbatim so the
  74: /// frontend contract (`useVideoContextMenu.ts`) is unaffected by this slice.
  75: const CONTEXT_MENU_EVENT: &str = "video-context-menu";
  76: 
  77: /// How long we wait for mpv to create its child window inside the host before
  78: /// falling back to subclassing the host itself. mpv attaches asynchronously,
  79: /// so the child is NOT there yet when `video_host_acquire` returns (mpv is
  80: /// spawned by a later command).
  81: const MPV_CHILD_ATTACH_TIMEOUT_MS: u32 = 2_000;
  82: 
  83: /// Gap between the child-window probes inside that budget.
  84: const MPV_CHILD_ATTACH_POLL_MS: u32 = 50;
  85: 
  86: /// Win32 error `ERROR_CLASS_ALREADY_EXISTS` (1410, NOT 141 â€” measured: a wrong
  87: /// constant here turns the benign re-registration case into a hard failure).
  88: /// Registering the same class from the same module twice fails with exactly
  89: /// this, and the class is usable either way.
  90: const ERROR_CLASS_ALREADY_EXISTS: u32 = 1410;
  91: 
  92: /// Black class background. The host starts hidden, but between `ShowWindow` and
  93: /// mpv's first present the client area would otherwise hold whatever the parent
  94: /// DC happened to contain (a white flash in the player area). Black is also
  95: /// what a letterboxed video paints there, so a repaint mid-playback is invisible.
  96: const HOST_BACKGROUND_COLOR: COLORREF = 0x0000_0000;
  97: 
  98: /// The WebView2 child's window class (wry/Chromium). It is the only descendant
  99: /// of the Tauri window that ever holds keyboard focus for the app: React's key
 100: /// handlers live in the WebView, so focus must sit here and never on a native
 101: /// window of ours.
 102: const WEBVIEW_CLASS_NAME: &str = "Chrome_RenderWidgetHostHWND";
 103: 
 104: // ---------------------------------------------------------------------------
 105: // Tauri commands
 106: // ---------------------------------------------------------------------------
 107: 
 108: /// Create the child host if needed and return its HWND as an i64, or 0 on
 109: /// failure. A second call returns the SAME handle: exactly one host per app
 110: /// session, so mpv's render target never moves under a running video.
 111: ///
 112: /// Right-click interception is attached here too, on the host: mpv creates its
 113: /// own child inside it asynchronously, so this also covers the window mpv has
 114: /// not created yet. A failure costs only the context menu.
 115: #[tauri::command]
 116: pub fn video_host_acquire(app: tauri::AppHandle) -> i64 {
 117:     if crate::player::is_libmpv_active() {
 118:         // S3: libmpv mode owns the video surface through DirectComposition on
 119:         // the main window; no native host window may ever be created or shown.
 120:         // The DComp target is created with the engine (render thread owns it),
 121:         // so acquire validates the main window and answers the established
 122:         // non-zero "surface available" handle; idempotent, never creates a
 123:         // window.
 124:         return crate::player::video_surface_acquire(&app);
 125:     }
 126:     let parent = match main_window_hwnd(&app) {
 127:         Ok(parent) => Some(parent),
 128:         Err(window_error) => {
 129:             if current_hwnd().is_none() {
 130:                 log::error!("[video-host] cannot acquire: {window_error}");
 131:                 return 0;
 132:             }
 133:             None
 134:         }
 135:     };
 136:     if let Some(existing) = current_hwnd() {
 137:         // Already acquired: mpv may only just have created its child window, so
 138:         // this is the natural retry point for the interception.
 139:         if subclass_slot_is_empty() {
 140:             if let Some(parent) = parent {
 141:                 attach_input_subclass(parent as HWND);
 142:             }
 143:         }
 144:         return existing;
 145:     }
 146:     let Some(parent) = parent else {
 147:         return 0;
 148:     };
 149:     match ensure(&HOST, parent) {
 150:         Ok(hwnd) => {
 151:             log::info!(
 152:                 "[video-host] acquired host {hwnd} under main window {}",
 153:                 parent as usize
 154:             );
 155:             hwnd as i64
 156:         }
 157:         Err(acquire_error) => {
 158:             log::error!("[video-host] acquire failed: {acquire_error}");
 159:             0
 160:         }
 161:     }
 162: }
 163: 
 164: /// Position the host inside the parent window's CLIENT area, in PHYSICAL pixels,
 165: /// as reported by the frontend (`getBoundingClientRect`). Re-raises the host so
 166: /// it keeps painting above the WebView2 child window.
 167: #[tauri::command]
 168: pub fn video_host_set_rect(window: tauri::WebviewWindow, x: i64, y: i64, w: i64, h: i64) {
 169:     video_host_set_rect_for(window.label(), x, y, w, h);
 170: }
 171: 
 172: pub(crate) fn video_host_set_rect_for(owner: &str, x: i64, y: i64, w: i64, h: i64) {
 173:     if crate::player::is_libmpv_active() {
 174:         // S3: forward to the DirectComposition visual rect (physical px,
 175:         // client area). The player rejects requests from a non-owner window.
 176:         crate::player::video_surface_set_rect_from(owner, x, y, w, h);
 177:         return;
 178:     }
 179:     if owner != MAIN_WINDOW_LABEL {
 180:         log::debug!(
 181:             "[video-host] set_rect from '{owner}' rejected: legacy host is owned by '{MAIN_WINDOW_LABEL}'"
 182:         );
 183:         return;
 184:     }
 185:     let Some(hwnd) = current_hwnd() else {
 186:         // Not an error: an audio-only session never acquires a host, and this
 187:         // command can be called before the first video is loaded.
 188:         log::debug!("[video-host] set_rect ignored: no host acquired");
 189:         return;
 190:     };
 191:     let (x, y, width, height) = clamp_rect(x, y, w, h);
 192:     if !set_rect_raw(hwnd as HWND, x, y, width, height) {
 193:         // SAFETY: reading this thread's last-error value; no preconditions.
 194:         let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
 195:         log::warn!("[video-host] SetWindowPos({hwnd}, {x}, {y}, {width}, {height}) failed (win32 error {error})");
 196:         return;
 197:     }
 198:     log::info!("[video-host] rect {x},{y} {width}x{height}");
 199: }
 200: 
 201: /// Show or hide the host. Idempotent both ways.
 202: ///
 203: /// Showing is also where the player surface opens, so it is where the two
 204: /// one-time native wirings happen: right-click interception on the video window
 205: /// (mpv's child if it attached by now, the host otherwise) and keyboard focus
 206: /// on the WebView.
 207: #[tauri::command]
 208: pub fn video_host_set_visible(
 209:     window: tauri::WebviewWindow,
 210:     app: tauri::AppHandle,
 211:     visible: bool,
 212: ) {
 213:     video_host_set_visible_for(window.label(), &app, visible);
 214: }
 215: 
 216: pub(crate) fn video_host_set_visible_for(
 217:     owner: &str,
 218:     app: &tauri::AppHandle,
 219:     visible: bool,
 220: ) {
 221:     if crate::player::is_libmpv_active() {
 222:         // S3: forward to the DirectComposition visual (SetContent surface/null
 223:         // on the render thread). Nothing is created or shown natively here.
 224:         crate::player::video_surface_set_visible_from(owner, visible);
 225:         return;
 226:     }
 227:     if owner != MAIN_WINDOW_LABEL {
 228:         log::debug!(
 229:             "[video-host] set_visible({visible}) from '{owner}' rejected: legacy host is owned by '{MAIN_WINDOW_LABEL}'"
 230:         );
 231:         return;
 232:     }
 233:     let Some(hwnd) = current_hwnd() else {
 234:         log::debug!("[video-host] set_visible({visible}) ignored: no host acquired");
 235:         return;
 236:     };
 237:     if visible {
 238:         // A hidden child loses its place in the parent's z-order, and the
 239:         // WebView2 child would paint over it again, so re-raise on show.
 240:         // SAFETY: `hwnd` is live and owned by this process.
 241:         if unsafe {
 242:             SetWindowPos(
 243:                 hwnd as HWND,
 244:                 HWND_TOP,
 245:                 0,
 246:                 0,
 247:                 0,
 248:                 0,
 249:                 SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
 250:             )
 251:         } == 0
 252:         {
 253:             // SAFETY: reading this thread's last-error value; no preconditions.
 254:             let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
 255:             log::warn!("[video-host] re-raise of {hwnd} failed (win32 error {error})");
 256:         }
 257:     }
 258:     if !set_visible_raw(hwnd as HWND, visible) {
 259:         // SAFETY: reading this thread's last-error value; no preconditions.
 260:         let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
 261:         log::warn!(
 262:             "[video-host] ShowWindow({hwnd}, visible={visible}) failed (win32 error {error})"
 263:         );
 264:     }
 265:     if !visible {
 266:         return;
 267:     }
 268:     // The video window can swallow the right-click while mpv is still attaching
 269:     // its child, so the interception is (re)attached every time the surface is
 270:     // shown; `install_subclass` is a no-op when the same window is already done.
 271:     attach_input_subclass(hwnd as HWND);
 272:     // The video never activates (MA_NOACTIVATE), so it never takes focus away
 273:     // from the WebView â€” but a WebView that was never focused reports
 274:     // document.hasFocus() === false and every keyboard shortcut is dead. Give it
 275:     // the focus explicitly, once, as the player surface opens.
 276:     match main_window_hwnd(app) {
 277:         Ok(parent) => focus_webview(parent),
 278:         Err(window_error) => log::debug!("[video-input] focus skipped: {window_error}"),
 279:     }
 280: }
 281: 
 282: /// Read-only pull complement to the one-shot `video-first-frame` event: has the
 283: /// render thread already handed a frame of the CURRENT media load to the
 284: /// composition surface? The event has no replay (player/render/mod.rs), so a
 285: /// frontend that missed it â€” page reload while the engine kept playing, a
 286: /// listener re-registration racing a warm-engine first present â€” can ask this
 287: /// instead and recover. The push event stays the fast path.
 288: ///
 289: /// The legacy engine has no such signal (no composition surface), so the
 290: /// answer there is always false â€” exactly today's behavior, where the legacy
 291: /// engine never emits the event either.
 292: #[tauri::command]
 293: pub fn video_host_first_frame_presented() -> bool {
 294:     if crate::player::is_libmpv_active() {
 295:         return crate::player::video_surface_first_frame_presented();
 296:     }
 297:     false
 298: }
 299: 
 300: // ---------------------------------------------------------------------------
 301: // Tests
 302: // ---------------------------------------------------------------------------
 303: 
 304: #[cfg(test)]
 305: mod tests;

================================================================
FILE: src-tauri/src/lib.rs (526 lines)
================================================================
   1: use std::sync::atomic::Ordering;
   2: use std::sync::OnceLock;
   3: use tauri::Manager;
   4: 
   5: #[cfg(test)]
   6: use std::path::{Path, PathBuf};
   7: 
   8: pub mod protocol;
   9: mod thumbnail;
  10: mod auth;
  11: mod tray;
  12: mod memory;
  13: mod token_store;
  14: #[cfg(windows)]
  15: mod mpv;
  16: // In-process libmpv engine (S1 migration slice): the default engine; the
  17: // legacy sidecar is opt-in (DRPLAY_PLAYER_ENGINE=legacy) or the silent
  18: // fallback when libmpv cannot start.
  19: #[cfg(windows)]
  20: mod player;
  21: #[cfg(windows)]
  22: mod media_controls;
  23: #[cfg(windows)]
  24: mod video_host;
  25: #[cfg(windows)]
  26: mod context_menu;
  27: #[cfg(windows)]
  28: mod webview_keys;
  29: mod pip_window;
  30: mod pip_window_aspect;
  31: mod stream_proxy;
  32: mod path_scope;
  33: mod drive_resource_key;
  34: mod file_download;
  35: mod telegram;
  36: // Resumable upload engine (P1) + its Tauri commands (P2). The module stays
  37: // `pub` (like `protocol`): the commands are reached through it by path, and the
  38: // engine's `pub` API (chunk-size range, error slugs) is its own contract.
  39: pub mod file_upload;
  40: // Embedded chapter metadata reader (Matroska `Chapters`, MP4 `chpl`): reads a
  41: // few KB of the streaming file through the localhost proxy. Cross-platform on
  42: // purpose â€” it parses bytes, so it has nothing to say about the OS.
  43: mod chapters;
  44: // Audio editor backend (chunked Drive transfer, Symphonia decode/peaks,
  45: // three-thread cpal engine). Commands are reached through the module path.
  46: pub mod audio_editor;
  47: // Optional downloadable mpv.exe fallback (S1 slice): the self-contained
  48: // download/verify/extract/install service plus its two IPC commands. Engine
  49: // SELECTION is not here -- `player::engine_state()` is only read.
  50: #[cfg(windows)]
  51: mod playback_runtime;
  52: 
  53: use auth::{login_google_native, refresh_google_token};
  54: use memory::{apply_window_activity, WindowActivityEvent};
  55: use path_scope::validate_download_path;
  56: #[cfg(test)]
  57: use path_scope::path_starts_with_ci;
  58: #[cfg(windows)]
  59: use mpv::{
  60:     mpv_command, mpv_engine_status, mpv_get_property, mpv_kill_sync_best_effort, mpv_shutdown,
  61:     mpv_spawn,
  62: };
  63: use protocol::cover::{clear_local_cache, clear_thumbnail_dir, get_cache_info};
  64: use tray::{setup_tray, set_tray_labels, update_minimize_to_tray, IS_QUITTING, MINIMIZE_TO_TRAY, restore_main_window};
  65: #[cfg(windows)]
  66: use video_host::{video_host_acquire, video_host_first_frame_presented, video_host_set_rect, video_host_set_visible};
  67: 
  68: #[cfg(windows)]
  69: use context_menu::show_context_menu;
  70: #[cfg(windows)]
  71: use pip_window::{close_pip_window, pip_window_hwnd};
  72: 
  73: pub static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
  74: 
  75: #[cfg(windows)]
  76: #[tauri::command]
  77: fn pip_window_hwnd_cmd(app: tauri::AppHandle) -> i64 {
  78:     pip_window_hwnd(&app).map(|h| h as i64).unwrap_or(0)
  79: }
  80: 
  81: #[cfg(windows)]
  82: #[tauri::command]
  83: fn pip_window_close_cmd(app: tauri::AppHandle) {
  84:     close_pip_window(&app);
  85: }
  86: 
  87: /// Install the native keyboard policy (browser-accelerator off + per-key
  88: /// lever) on the PiP webview. Called once by `PipWindowView` when it mounts,
  89: /// because that window is created from JS and never passes through `setup`.
  90: ///
  91: /// Without it the PiP webview keeps WebView2's default accelerator set: Ctrl+P
  92: /// there opens the PRINT DIALOG before the page ever sees the key.
  93: #[cfg(windows)]
  94: #[tauri::command]
  95: fn pip_install_keys_cmd(app: tauri::AppHandle) {
  96:     pip_window::install_pip_keys(&app);
  97: }
  98: 
  99: /// Lock the PiP client area to a video aspect ratio (`width / height`).
 100: ///
 101: /// There is no `setAspectRatio` in Tauri 2.12.4 nor in `@tauri-apps/api`, so the
 102: /// constraint lives in a `WM_SIZING` subclass on the top-level PiP HWND (see
 103: /// `pip_window_aspect`). Called by the PiP view whenever the loaded video's
 104: /// dimensions are known, and again when the video changes â€” repeating the call
 105: /// only updates the ratio, it never chains a second WndProc.
 106: #[cfg(windows)]
 107: #[tauri::command]
 108: fn pip_set_aspect_cmd(app: tauri::AppHandle, aspect: f64) -> Result<(), String> {
 109:     pip_window_aspect::install(&app, aspect)
 110: }
 111: 
 112: #[cfg(not(windows))]
 113: #[tauri::command]
 114: #[allow(dead_code)]
 115: fn pip_set_aspect_cmd(app: tauri::AppHandle, aspect: f64) -> Result<(), String> {
 116:     pip_window_aspect::install(&app, aspect)
 117: }
 118: 
 119: #[cfg(windows)]
 120: #[tauri::command]
 121: async fn video_surface_retarget_to_pip_cmd(
 122:     app: tauri::AppHandle,
 123: ) -> Result<crate::player::RetargetOutcome, String> {
 124:     // The HWND can only come from the Tauri-managed webview window with the
 125:     // "pip" label â€” never from a frontend-supplied value.
 126:     let hwnd = pip_window_hwnd(&app)?;
 127:     // The retarget waits for an acknowledged switch on the render thread;
 128:     // keep that blocking work off the Tauri UI/main thread.
 129:     tauri::async_runtime::spawn_blocking(move || {
 130:         crate::player::video_surface_retarget(hwnd, "pip")
 131:     })
 132:     .await
 133:     .map_err(|join_error| format!("pip retarget task failed: {join_error}"))?
 134: }
 135: 
 136: #[cfg(windows)]
 137: #[tauri::command]
 138: async fn video_surface_retarget_to_main_cmd(
 139:     app: tauri::AppHandle,
 140: ) -> Result<crate::player::RetargetOutcome, String> {
 141:     // Only the Tauri-managed webview window with the "main" label can be a
 142:     // retarget destination.
 143:     let hwnd = crate::video_host::main_window_hwnd(&app)
 144:         .map_err(|window_error| window_error.to_string())?;
 145:     let hwnd = hwnd as usize;
 146:     // Same as to-pip: the acknowledged switch blocks, so run it on the
 147:     // blocking pool instead of the UI/main thread.
 148:     tauri::async_runtime::spawn_blocking(move || {
 149:         crate::player::video_surface_retarget(hwnd, "main")
 150:     })
 151:     .await
 152:     .map_err(|join_error| format!("main retarget task failed: {join_error}"))?
 153: }
 154: 
 155: #[tauri::command(async)]
 156: fn register_download_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
 157:     use tauri_plugin_fs::FsExt;
 158:     let canonical = validate_download_path(&path)?;
 159:     if !canonical.is_dir() {
 160:         return Err(format!("cannot extend fs scope: download path must be a directory: \"{path}\""));
 161:     }
 162:     // The fs scope only steers the fs plugin; the Rust download commands write
 163:     // through std/tokio fs, so they need the root itself. Keeping the canonical
 164:     // form here means a later symlink swap cannot move the comparison target.
 165:     // A filesystem root (D:\, a UNC share root) is a valid download folder but
 166:     // must never hand the webview fs scope the whole drive.
 167:     if canonical.parent().is_some() {
 168:         let scope = app.fs_scope();
 169:         scope
 170:             .allow_directory(path, true)
 171:             .map_err(|e| format!("failed to extend fs scope for download dir: {e}"))?;
 172:     }
 173:     crate::file_download::set_download_root(canonical);
 174:     Ok(())
 175: }
 176: 
 177: fn apply_window_activity_for_window(window: &tauri::Window, event: WindowActivityEvent) {
 178:     // Only the main window owns the WebView2 activity state. PiP focus,
 179:     // resize or minimize events must never pause/trim the main player.
 180:     if window.label() != "main" {
 181:         return;
 182:     }
 183:     if let Some(webview_window) = window.get_webview_window("main") {
 184:         apply_window_activity(&webview_window, event);
 185:     }
 186: }
 187: 
 188: /// Log file size cap before the plugin rotates (KeepOne: only the newest file
 189: /// survives) â€” bounded log dir by design.
 190: const LOG_MAX_FILE_SIZE_BYTES: u128 = 5 * 1024 * 1024;
 191: 
 192: /// Default log level; overridable at runtime via `DRPLAY_LOG_LEVEL` (an
 193: /// invalid value falls back to Warn). INFO records (engine startup, surface
 194: /// changes, stream-proxy binds, ...) are hidden by default so the log file
 195: /// and terminal only show warnings and errors; set `DRPLAY_LOG_LEVEL=info`
 196: /// (or `debug`/`trace`) to bring them back when debugging. Before R05-6 the
 197: /// app had no logger at all, so every `log::*` call site was silently dropped.
 198: fn log_level_from_env() -> log::LevelFilter {
 199:     std::env::var("DRPLAY_LOG_LEVEL")
 200:         .ok()
 201:         .and_then(|raw| raw.parse().ok())
 202:         .unwrap_or(log::LevelFilter::Warn)
 203: }
 204: 
 205: #[cfg_attr(mobile, tauri::mobile_entry_point)]
 206: pub fn run() {
 207:     // Single-instance guard MUST be registered before anything else so a second
 208:     // launch never spins up its own session/player/tray. It restores the main
 209:     // window of the already-running instance and exits the second one.
 210:     let builder = tauri::Builder::default().plugin(
 211:         tauri_plugin_single_instance::init(|app, _argv, _cwd| {
 212:             restore_main_window(app);
 213:         }),
 214:     );
 215:     let app_result = protocol::register(builder)
 216:         .plugin(tauri_plugin_opener::init())
 217:         .plugin(tauri_plugin_dialog::init())
 218:         .plugin(tauri_plugin_fs::init())
 219:         .plugin(tauri_plugin_keepawake::init())
 220:         .plugin(tauri_plugin_clipboard_manager::init())
 221:         .plugin(
 222:             tauri_plugin_log::Builder::new()
 223:                 // File target: OS log dir (Windows:
 224:                 // %LOCALAPPDATA%/<bundle id>/logs/drplay.log) + stdout so dev
 225:                 // runs still see records in the terminal.
 226:                 .targets([
 227:                     tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
 228:                         file_name: Some("drplay".to_string()),
 229:                     }),
 230:                     tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
 231:                 ])
 232:                 .max_file_size(LOG_MAX_FILE_SIZE_BYTES)
 233:                 .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
 234:                 .level(log_level_from_env())
 235:                 .build(),
 236:         )
 237:         .setup(|app| {
 238:             APP_HANDLE.set(app.handle().clone()).ok();
 239: 
 240:             // One engine decision for the whole session, BEFORE the frontend
 241:             // acquires the video surface: libmpv by default, the installed
 242:             // sidecar when the DLL probe fails (or the env var asks for it),
 243:             // and an explicit "unavailable" when neither can run.
 244:             #[cfg(windows)]
 245:             crate::player::initialize_engine_state(app.handle());
 246: 
 247:             // A crash during an install leaves a staging directory behind; it
 248:             // is dead weight (and disk) until the next install. Best effort
 249:             // only: startup must never be blocked or failed by housekeeping.
 250:             #[cfg(windows)]
 251:             if let Ok(local_data) = app.path().app_local_data_dir() {
 252:                 let removed = crate::playback_runtime::cleanup_stale_staging(&local_data);
 253:                 if removed > 0 {
 254:                     log::info!("[playback_runtime] removed {removed} stale staging directorie(s)");
 255:                 }
 256:             } else {
 257:                 log::warn!(
 258:                     "[playback_runtime] app_local_data_dir unavailable - stale staging not cleaned"
 259:                 );
 260:             }
 261: 
 262:             // WebView2 browser accelerators (Ctrl+P, Ctrl+F, Ctrl+=, F12,
 263:             // Alt+Left/Right, ...) are handled inside WebView2, not reliably
 264:             // stoppable from a JavaScript keydown handler. The native module
 265:             // owns the whole keyboard policy: it turns the browser
 266:             // accelerator set off and keeps F5 for the app's ordered
 267:             // reload flow (session save -> mpv shutdown -> WebView reload).
 268:             #[cfg(windows)]
 269:             webview_keys::install(app.handle());
 270: 
 271:             if let Ok(cache_dir) = app.path().app_cache_dir() {
 272:                 // S3: on-disk cover cache root + background GC thread (runs
 273:                 // once now, then every GC_INTERVAL_SECS; detached, never
 274:                 // blocks setup and dies with the process).
 275:                 let covers_root = cache_dir.join("covers");
 276:                 crate::protocol::cover::init_covers_root(covers_root.clone());
 277:                 crate::protocol::cover::spawn_covers_gc(covers_root);
 278:             } else {
 279:                 eprintln!(
 280:                     "[drplay] app_cache_dir unavailable - cover cache and thumbnail GC will not be initialized"
 281:                 );
 282:             }
 283: 
 284:             // Audio editor state: chunked source files live under app data,
 285:             // PCM/peaks/seek caches under app cache.
 286:             if let (Ok(data_dir), Ok(cache_dir)) =
 287:                 (app.path().app_data_dir(), app.path().app_cache_dir())
 288:             {
 289:                 let editor_root = data_dir.join("audio_editor");
 290:                 let editor_cache = cache_dir.join("audio_editor");
 291:                 app.manage(crate::audio_editor::AudioEditorState::new(
 292:                     editor_root,
 293:                     editor_cache,
 294:                 ));
 295:             } else {
 296:                 log::warn!(
 297:                     "[audio_editor] app data/cache dir unavailable - audio editor state disabled"
 298:                 );
 299:             }
 300: 
 301:             // Telegram MTProto login state (session/profile/avatar under app data).
 302:             match app.path().app_data_dir() {
 303:                 Ok(data_dir) => {
 304:                     app.manage(telegram::TelegramState::init(
 305:                         app.handle().clone(),
 306:                         data_dir.join("telegram"),
 307:                     ));
 308:                 }
 309:                 Err(err) => {
 310:                     log::warn!(
 311:                         "[telegram] app data dir unavailable; Telegram login disabled: {err}"
 312:                     );
 313:                     app.manage(telegram::TelegramState::unavailable());
 314:                 }
 315:             }
 316: 
 317:             setup_tray(app)?;
 318: 
 319:             // Windows media flyout (SMTC): the app-owned session must be
 320:             // registered after the main window exists. A failure only costs
 321:             // the flyout â€” playback and the tray keep working.
 322:             #[cfg(windows)]
 323:             if let Err(controls_error) = media_controls::init(app.handle()) {
 324:                 log::warn!("[media-controls] init failed: {controls_error}");
 325:             }
 326: 
 327:             Ok(())
 328:         })
 329:         .on_window_event(|window, event| match event {
 330:             tauri::WindowEvent::CloseRequested { api, .. } => {
 331:                 // Minimize-to-tray applies to the main window only. The PiP
 332:                 // window must stay closable: hiding it here would leave a
 333:                 // live native surface with no visible window.
 334:                 if window.label() == "main"
 335:                     && !IS_QUITTING.load(std::sync::atomic::Ordering::SeqCst)
 336:                     && MINIMIZE_TO_TRAY.load(std::sync::atomic::Ordering::SeqCst)
 337:                 {
 338:                     let _ = window.hide();
 339:                     apply_window_activity_for_window(window, WindowActivityEvent::HiddenToTray);
 340:                     api.prevent_close();
 341:                 }
 342:             }
 343:             tauri::WindowEvent::Focused(focused) => {
 344:                 let event = if *focused { WindowActivityEvent::Focused } else { WindowActivityEvent::Unfocused };
 345:                 apply_window_activity_for_window(window, event);
 346:             }
 347:             tauri::WindowEvent::Resized(size) => {
 348:                 let event = if size.width == 0 || size.height == 0 {
 349:                     WindowActivityEvent::Minimized
 350:                 } else {
 351:                     WindowActivityEvent::ResizedToNormal
 352:                 };
 353:                 apply_window_activity_for_window(window, event);
 354:             }
 355:             tauri::WindowEvent::Destroyed => {
 356:                 // The PiP webview owns its own accelerator handler; its token
 357:                 // is useless once the window is gone, and dropping the slot is
 358:                 // what lets a RE-CREATED PiP window install cleanly.
 359:                 #[cfg(windows)]
 360:                 if window.label() == "pip" {
 361:                     crate::webview_keys::uninstall_for(window.app_handle(), "pip");
 362:                     // Same lifecycle for the aspect lock: the ratio is stored per
 363:                     // window, so it must not leak into a re-created PiP window,
 364:                     // and putting the original WndProc back keeps the slot clean
 365:                     // for the next install.
 366:                     crate::pip_window_aspect::restore(window.app_handle());
 367:                 }
 368:                 // With minimize-to-tray disabled, closing the main window must
 369:                 // not leave a lone PiP window as the only video surface: tear
 370:                 // it down deterministically. A no-op when no PiP exists.
 371:                 if window.label() == "main" {
 372:                     crate::pip_window::close_pip_window(window.app_handle());
 373:                 }
 374:             }
 375:             _ => {}
 376:         })
 377:         .invoke_handler(tauri::generate_handler![
 378:             login_google_native,
 379:             refresh_google_token,
 380:             register_download_path,
 381:             file_download::start_file_download,
 382:             file_download::pause_file_download,
 383:             file_download::resume_file_download,
 384:             file_download::cancel_file_download,
 385:             file_download::file_download_free_space,
 386:             file_download::ensure_download_directory,
 387:             file_upload::commands::start_file_upload,
 388:             file_upload::commands::pause_upload,
 389:             file_upload::commands::resume_upload,
 390:             file_upload::commands::cancel_upload,
 391:             file_upload::commands::register_upload_path,
 392:             file_upload::commands::scan_upload_tree,
 393:             file_upload::commands::hash_upload_file,
 394:             update_minimize_to_tray,
 395:             set_tray_labels,
 396:             clear_local_cache,
 397:             get_cache_info,
 398:             clear_thumbnail_dir,
 399:             token_store::set_refresh_token,
 400:             token_store::get_refresh_token,
 401:             token_store::delete_refresh_token,
 402:             stream_proxy::stream_proxy_start,
 403:             stream_proxy::stream_proxy_clear_token,
 404:             // Embedded chapter metadata: reads the chapter list of the track
 405:             // the player is streaming, through the same proxy URL.
 406:             chapters::read_chapters,
 407:             audio_editor::audio_editor_prepare_source,
 408:             audio_editor::audio_editor_download_chunk,
 409:             audio_editor::audio_editor_open_source,
 410:             audio_editor::audio_editor_decode_chunk,
 411:             audio_editor::audio_editor_peaks_range,
 412:             audio_editor::audio_editor_build_peaks_step,
 413:             audio_editor::audio_editor_pcm_window,
 414:             audio_editor::audio_editor_chunk_for_frame,
 415:             audio_editor::audio_editor_set_view_pins,
 416:             audio_editor::audio_editor_release_owner,
 417:             audio_editor::audio_editor_release_source,
 418:             audio_editor::audio_editor_sync_source_refs,
 419:             audio_editor::audio_editor_engine_device_info,
 420:             audio_editor::audio_editor_engine_configure,
 421:             audio_editor::audio_editor_engine_update_tracks,
 422:             audio_editor::audio_editor_engine_play,
 423:             audio_editor::audio_editor_engine_pause,
 424:             audio_editor::audio_editor_engine_seek,
 425:             audio_editor::audio_editor_engine_state,
 426:             audio_editor::audio_editor_enter_workspace,
 427:             audio_editor::audio_editor_leave_workspace,
 428:             audio_editor::audio_editor_set_workspace_retention,
 429:             audio_editor::audio_editor_sweep_workspaces,
 430:             audio_editor::audio_editor_dispose,
 431:             audio_editor::audio_editor_render_export,
 432:             audio_editor::audio_editor_discard_export,
 433:             audio_editor::audio_editor_save_project,
 434:             audio_editor::audio_editor_load_project,
 435:             #[cfg(windows)] mpv_spawn,
 436:             #[cfg(windows)] mpv_engine_status,
 437:             #[cfg(windows)] mpv_command,
 438:             #[cfg(windows)] mpv_get_property,
 439:             #[cfg(windows)] mpv_shutdown,
 440:             #[cfg(windows)] media_controls::media_controls_update,
 441:             #[cfg(windows)] video_host_acquire,
 442:             #[cfg(windows)] video_host_set_rect,
 443:             #[cfg(windows)] video_host_set_visible,
 444:             #[cfg(windows)] video_host_first_frame_presented,
 445:             #[cfg(windows)] show_context_menu,
 446:             #[cfg(windows)] pip_window_hwnd_cmd,
 447:             #[cfg(windows)] pip_window_close_cmd,
 448:             #[cfg(windows)] pip_install_keys_cmd,
 449:             #[cfg(windows)] pip_set_aspect_cmd,
 450:             #[cfg(windows)] video_surface_retarget_to_pip_cmd,
 451:             #[cfg(windows)] video_surface_retarget_to_main_cmd,
 452:             // Optional fallback engine: read-only status, the single install
 453:             // entry point, and the removal entry point. There is deliberately
 454:             // no "switch engine" command.
 455:             #[cfg(windows)] playback_runtime::commands::get_mpv_fallback_status,
 456:             #[cfg(windows)] playback_runtime::commands::install_mpv_fallback,
 457:             #[cfg(windows)] playback_runtime::commands::remove_mpv_fallback,
 458:             telegram::telegram_status,
 459:             telegram::telegram_request_code,
 460:             telegram::telegram_resend_code,
 461:             telegram::telegram_sign_in,
 462:             telegram::telegram_check_password,
 463:             telegram::telegram_cancel_login,
 464:             telegram::telegram_refresh_profile,
 465:             telegram::telegram_logout,
 466:             telegram::telegram_list_joined_chats,
 467:             telegram::telegram_list_forum_topics,
 468:             telegram::telegram_fetch_audio_page,
 469:             telegram::telegram_transfer_prepare,
 470:             telegram::telegram_set_premium,
 471:             telegram::telegram_set_playback,
 472:             telegram::telegram_clear_playback,
 473:             telegram::telegram_report_buffer,
 474:             telegram::telegram_prefetch_track,
 475:             telegram::telegram_start_download,
 476:             telegram::telegram_pause_download,
 477:             telegram::telegram_resume_download,
 478:             telegram::telegram_cancel_download,
 479:             telegram::copy::telegram_copy_start,
 480:             telegram::copy::telegram_copy_inspect,
 481:             telegram::copy::telegram_copy_pause,
 482:             telegram::copy::telegram_copy_resume,
 483:             telegram::copy::telegram_copy_cancel,
 484:             telegram::copy::telegram_copy_clear_sessions,
 485:         ])
 486:         .build(tauri::generate_context!());
 487: 
 488:     let app = match app_result {
 489:         Ok(app) => app,
 490:         Err(e) => {
 491:             eprintln!("[drplay] failed to build tauri application: {e}");
 492:             std::process::exit(1);
 493:         }
 494:     };
 495: 
 496:     app.run(|app_handle, event| match event {
 497:             tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
 498:                 IS_QUITTING.store(true, Ordering::SeqCst);
 499:                 // Belt-and-suspenders next to the Job Object guarantee: signal
 500:                 // mpv now (sync; cannot await mpv_shutdown here) so the child
 501:                 // is gone within ~ms on graceful quit. Abrupt deaths that skip
 502:                 // this handler entirely are still covered by KILL_ON_JOB_CLOSE.
 503:                 #[cfg(windows)]
 504:                 mpv_kill_sync_best_effort(app_handle);
 505:                 // Drop the native keyboard handlers while the WebViews still
 506:                 // exist; the controllers release them on teardown anyway, but
 507:                 // an explicit unsubscribe keeps one owner of each registration.
 508:                 #[cfg(windows)]
 509:                 webview_keys::uninstall_all(app_handle);
 510:                 // In-process engine counterpart: ordered destroy (event thread
 511:                 // join + mpv_destroy). No-op when no engine was spawned.
 512:                 #[cfg(windows)]
 513:                 player::teardown_for_exit();
 514:                 // The video host is OUR child window, not mpv's, so nothing
 515:                 // else reclaims it: destroying it here is what keeps a
 516:                 // painting surface from outliving the app. A no-op when no host
 517:                 // was ever acquired (audio-only session).
 518:                 #[cfg(windows)]
 519:                 video_host::destroy();
 520:             }
 521:             _ => {}
 522:     });
 523: }
 524: 
 525: #[cfg(test)]
 526: mod tests;

================================================================
FILE: src-tauri/src/memory.rs (237 lines)
================================================================
   1: //! WebView2 memory usage target management (Windows only).
   2: //!
   3: //! When the window becomes inactive (minimized / hidden to tray / unfocused),
   4: //! the WebView2 memory usage target level is lowered to reduce memory
   5: //! footprint; when the window becomes active again, the level is restored.
   6: //!
   7: //! On non-Windows platforms these functions are no-ops and the module still
   8: //! compiles.
   9: 
  10: use std::sync::atomic::{AtomicU8, Ordering};
  11: 
  12: /// Memory usage target level, mirroring
  13: /// `COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL` (Low=1, Normal=0).
  14: #[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
  15: pub enum MemoryUsageTarget {
  16:     #[default]
  17:     Normal,
  18:     Low,
  19: }
  20: 
  21: const TARGET_CODE_NORMAL: u8 = 0;
  22: const TARGET_CODE_LOW: u8 = 1;
  23: 
  24: impl MemoryUsageTarget {
  25:     fn as_u8(&self) -> u8 {
  26:         match self {
  27:             MemoryUsageTarget::Normal => TARGET_CODE_NORMAL,
  28:             MemoryUsageTarget::Low => TARGET_CODE_LOW,
  29:         }
  30:     }
  31: }
  32: 
  33: /// Window activity events the memory manager reacts to.
  34: #[derive(Debug, Clone, Copy, PartialEq, Eq)]
  35: pub enum WindowActivityEvent {
  36:     /// Window was minimized.
  37:     Minimized,
  38:     /// Close requested while minimize-to-tray is on -> window hidden.
  39:     HiddenToTray,
  40:     /// Window shown again from the tray.
  41:     ShownFromTray,
  42:     /// Window gained focus.
  43:     Focused,
  44:     /// Window lost focus (still exists).
  45:     Unfocused,
  46:     /// Window resized to a normal (non-zero) size.
  47:     ResizedToNormal,
  48: }
  49: 
  50: /// Decides which memory usage target the given window activity event maps to.
  51: ///
  52: /// Pure function so it can be unit-tested without a real window.
  53: pub fn target_level_for_event(event: &WindowActivityEvent) -> MemoryUsageTarget {
  54:     match event {
  55:         WindowActivityEvent::Minimized
  56:         | WindowActivityEvent::HiddenToTray
  57:         | WindowActivityEvent::Unfocused => MemoryUsageTarget::Low,
  58:         WindowActivityEvent::ShownFromTray
  59:         | WindowActivityEvent::Focused
  60:         | WindowActivityEvent::ResizedToNormal => MemoryUsageTarget::Normal,
  61:     }
  62: }
  63: 
  64: /// Last applied target, used to skip redundant WebView2 API calls.
  65: static CURRENT_TARGET: AtomicU8 = AtomicU8::new(TARGET_CODE_NORMAL);
  66: 
  67: /// Applies the target implied by `event` to the given webview.
  68: ///
  69: /// Deduplicated: if the implied target equals the last applied one, nothing
  70: /// happens. On non-Windows platforms this is a no-op.
  71: pub fn apply_window_activity(window: &tauri::WebviewWindow, event: WindowActivityEvent) {
  72:     let target = target_level_for_event(&event);
  73:     let code = target.as_u8();
  74:     if CURRENT_TARGET.load(Ordering::SeqCst) == code {
  75:         return;
  76:     }
  77:     #[cfg(target_os = "windows")]
  78:     {
  79:         if !apply_windows_target(window, target) {
  80:             // Apply failed (e.g. webview not ready yet, COM error): do NOT
  81:             // mark the target as applied, so the next event with the same
  82:             // target is not deduplicated away and gets a retry.
  83:             return;
  84:         }
  85:     }
  86:     // On non-Windows: mark as applied anyway so repeated calls stay cheap
  87:     // and behavior is consistent across platforms.
  88:     CURRENT_TARGET.store(code, Ordering::SeqCst);
  89: }
  90: 
  91: /// Applies the target to the WebView2. Returns `true` when the target was
  92: /// applied successfully, `false` when any step failed (dispatch, webview
  93: /// lookup, COM, cast or the call itself) so the caller can keep the dedupe
  94: /// state stale and retry on the next event.
  95: #[cfg(target_os = "windows")]
  96: fn apply_windows_target(window: &tauri::WebviewWindow, target: MemoryUsageTarget) -> bool {
  97:     use std::sync::atomic::AtomicBool;
  98:     use std::sync::Arc;
  99:     use webview2_com::Microsoft::Web::WebView2::Win32::{
 100:         COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
 101:         COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL, ICoreWebView2_19,
 102:     };
 103:     use windows_core::Interface;
 104: 
 105:     let level_const = match target {
 106:         MemoryUsageTarget::Normal => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
 107:         MemoryUsageTarget::Low => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
 108:     };
 109: 
 110:     // `with_webview` takes a `FnOnce + Send + 'static` closure returning
 111:     // `()`, so the outcome is communicated back through a flag captured by
 112:     // the closure. All call sites run on the main thread, where the closure
 113:     // executes synchronously before `with_webview` returns; when the webview
 114:     // no longer exists the closure is dropped without running and the flag
 115:     // stays `false`.
 116:     let applied = Arc::new(AtomicBool::new(false));
 117:     let applied_flag = Arc::clone(&applied);
 118: 
 119:     let dispatch = window.as_ref().with_webview(move |platform| {
 120:         let controller = platform.controller();
 121:         match unsafe { controller.CoreWebView2() } {
 122:             Err(e) => log_memory(
 123:                 "with_webview",
 124:                 &format!("CoreWebView2() failed (COM error): {e:?}"),
 125:             ),
 126:             Ok(core) => match core.cast::<ICoreWebView2_19>() {
 127:                 Err(e) => log_memory(
 128:                     "with_webview",
 129:                     &format!(
 130:                         "cast to ICoreWebView2_19 failed (WebView2 Runtime older than 114.0.1823.32?): {e:?}"
 131:                     ),
 132:                 ),
 133:                 Ok(webview19) => {
 134:                     if let Err(e) = unsafe { webview19.SetMemoryUsageTargetLevel(level_const) } {
 135:                         log_memory(
 136:                             "with_webview",
 137:                             &format!("SetMemoryUsageTargetLevel({target:?}) failed: {e:?}"),
 138:                         );
 139:                     } else {
 140:                         applied_flag.store(true, Ordering::Relaxed);
 141:                     }
 142:                 }
 143:             },
 144:         }
 145:     });
 146:     match dispatch {
 147:         Err(e) => {
 148:             log_memory("apply_windows_target", &format!("with_webview dispatch failed: {e:?}"));
 149:             false
 150:         }
 151:         Ok(()) => applied.load(Ordering::Relaxed),
 152:     }
 153: }
 154: 
 155: /// Logs a message with module context and timestamp. No secrets/PII by design.
 156: fn log_memory(scope: &str, msg: &str) {
 157:     let ts = std::time::SystemTime::now()
 158:         .duration_since(std::time::UNIX_EPOCH)
 159:         .map(|d| d.as_millis())
 160:         .unwrap_or(0);
 161:     eprintln!("[drplay][memory][{scope}] (t={ts}) {msg}");
 162: }
 163: 
 164: #[cfg(test)]
 165: mod tests {
 166:     use super::*;
 167: 
 168:     #[test]
 169:     fn minimized_means_low() {
 170:         assert_eq!(
 171:             target_level_for_event(&WindowActivityEvent::Minimized),
 172:             MemoryUsageTarget::Low
 173:         );
 174:     }
 175: 
 176:     #[test]
 177:     fn hidden_to_tray_means_low() {
 178:         assert_eq!(
 179:             target_level_for_event(&WindowActivityEvent::HiddenToTray),
 180:             MemoryUsageTarget::Low
 181:         );
 182:     }
 183: 
 184:     #[test]
 185:     fn unfocused_means_low() {
 186:         assert_eq!(
 187:             target_level_for_event(&WindowActivityEvent::Unfocused),
 188:             MemoryUsageTarget::Low
 189:         );
 190:     }
 191: 
 192:     #[test]
 193:     fn focused_means_normal() {
 194:         assert_eq!(
 195:             target_level_for_event(&WindowActivityEvent::Focused),
 196:             MemoryUsageTarget::Normal
 197:         );
 198:     }
 199: 
 200:     #[test]
 201:     fn shown_from_tray_means_normal() {
 202:         assert_eq!(
 203:             target_level_for_event(&WindowActivityEvent::ShownFromTray),
 204:             MemoryUsageTarget::Normal
 205:         );
 206:     }
 207: 
 208:     #[test]
 209:     fn resized_to_normal_means_normal() {
 210:         assert_eq!(
 211:             target_level_for_event(&WindowActivityEvent::ResizedToNormal),
 212:             MemoryUsageTarget::Normal
 213:         );
 214:     }
 215: 
 216:     #[test]
 217:     fn default_target_is_normal() {
 218:         assert_eq!(MemoryUsageTarget::default(), MemoryUsageTarget::Normal);
 219:     }
 220: 
 221:     #[test]
 222:     fn target_codes_match_corewebview2_constants() {
 223:         assert_eq!(MemoryUsageTarget::Normal.as_u8(), TARGET_CODE_NORMAL);
 224:         assert_eq!(MemoryUsageTarget::Low.as_u8(), TARGET_CODE_LOW);
 225:     }
 226: 
 227:     #[test]
 228:     fn dedupe_skips_repeated_same_target() {
 229:         // The pure decision is deterministic: same event, same target.
 230:         // (The atomic dedupe guard lives in apply_window_activity and is not
 231:         // unit-testable without a real window.)
 232:         let first = target_level_for_event(&WindowActivityEvent::Focused).as_u8();
 233:         let second = target_level_for_event(&WindowActivityEvent::Focused).as_u8();
 234:         assert_eq!(first, second);
 235:         assert_eq!(first, TARGET_CODE_NORMAL);
 236:     }
 237: }

================================================================
FILE: src-tauri/src/pip_window.rs (52 lines)
================================================================
   1: #[cfg(windows)]
   2: use tauri::{AppHandle, Manager};
   3: 
   4: #[cfg(windows)]
   5: pub fn pip_window_hwnd(app: &AppHandle) -> Result<usize, String> {
   6:     let window = app
   7:         .get_webview_window("pip")
   8:         .ok_or_else(|| "pip window not found".to_string())?;
   9:     let hwnd = window.hwnd().map_err(|e| e.to_string())?;
  10:     Ok(hwnd.0 as usize)
  11: }
  12: 
  13: #[cfg(windows)]
  14: pub fn close_pip_window(app: &AppHandle) {
  15:     if let Some(window) = app.get_webview_window("pip") {
  16:         // destroy() bypasses CloseRequested entirely: neither the global
  17:         // minimize-to-tray handler nor a JS close-request listener can turn a
  18:         // programmatic PiP teardown into a hidden-but-alive window.
  19:         if let Err(error) = window.destroy() {
  20:             log::error!("[pip] failed to destroy pip window: {error}");
  21:         }
  22:     }
  23: }
  24: 
  25: /// Apply the app's keyboard policy to the PiP webview.
  26: ///
  27: /// Why an explicit command instead of the `tauri://webview-created` event: the
  28: /// event fires from inside `attach_webview`, i.e. while the window creation is
  29: /// still on the stack. Installing from there would re-enter Tauri's event-loop
  30: /// dispatch synchronously (`with_webview` short-circuits to
  31: /// `handle_user_message` when already on the main thread). Doing it from the
  32: /// PiP view's own mount is one queued message on an idle loop instead, and it
  33: /// is exactly the moment the window is known to be alive.
  34: ///
  35: /// Idempotent per label, and the registration slot is dropped on window
  36: /// destroy (see `lib.rs` `WindowEvent::Destroyed`), so closing and reopening
  37: /// the PiP window installs again.
  38: #[cfg(windows)]
  39: pub fn install_pip_keys(app: &AppHandle) {
  40:     crate::webview_keys::install_for_pip(app);
  41: }
  42: 
  43: #[cfg(not(windows))]
  44: pub fn install_pip_keys(_app: &tauri::AppHandle) {}
  45: 
  46: #[cfg(not(windows))]
  47: pub fn pip_window_hwnd(_app: &tauri::AppHandle) -> Result<usize, String> {
  48:     Err("pip window unsupported on this platform".to_string())
  49: }
  50: 
  51: #[cfg(not(windows))]
  52: pub fn close_pip_window(_app: &tauri::AppHandle) {}

================================================================
FILE: src-tauri/src/pip_window_aspect.rs (52 lines)
================================================================
   1: //! Aspect-ratio lock for the PiP window: a `WM_SIZING` WndProc subclass on the
   2: //! top-level PiP HWND.
   3: //!
   4: //! WHY A NATIVE SUBCLASS: neither `tauri` 2.12.4 nor `@tauri-apps/api` exposes
   5: //! `setAspectRatio` (checked against the crate sources and the bundled JS
   6: //! bindings â€” zero occurrences of `aspect_ratio`/`setAspectRatio`), so the only
   7: //! place to constrain the rectangle while the user drags an edge is
   8: //! `WM_SIZING`, whose `lParam` is a `RECT*` the window procedure is allowed to
   9: //! mutate in place.
  10: //!
  11: //! WHY THE TOP-LEVEL WINDOW OF THIS PROCESS: the PiP window is created by JS as
  12: //! `decorations: false`, which makes `tauri-runtime-wry`'s
  13: //! `undecorated_resizing` module create private child HWNDs
  14: //! (`TAURI_DRAG_RESIZE_BORDERS` / `TAURI_DRAG_RESIZE_WINDOW`) that answer
  15: //! `WM_NCHITTEST` with the 8 resize codes on the parent's behalf. Those are
  16: //! dependency internals and must not be subclassed; they also only ever see
  17: //! `WM_SIZE`, never `WM_SIZING`. The top-level HWND is ours (same process), and
  18: //! `WM_SIZING` is delivered to it â€” see `video_host/input.rs`'s doc comment for
  19: //! why a WndProc address must never be written into another process's window.
  20: //!
  21: //! Everything except `WM_SIZING` is forwarded unchanged through
  22: //! `CallWindowProcW` to the procedure that was installed before us, so
  23: //! `tauri-runtime-wry`'s own `SetWindowSubclass` chain keeps working.
  24: //!
  25: //! Layout: `geometry` holds the pure rectangle math (`constrain_rect`, with no
  26: //! Win32 types, so it is unit-testable without a window) and `win32` owns the
  27: //! subclass, its statics and `install`/`restore`. This file re-exports the two
  28: //! entry points and carries the non-Windows stubs the crate builds against.
  29: 
  30: /// The pure rectangle math, compiled only where it is used (Windows) or tested.
  31: #[cfg(any(windows, test))]
  32: mod geometry;
  33: 
  34: #[cfg(windows)]
  35: mod win32;
  36: 
  37: #[cfg(windows)]
  38: pub(crate) use win32::{install, restore};
  39: 
  40: /// Non-Windows counterpart, mirroring `pip_window.rs`: the module still builds,
  41: /// the feature is simply unavailable.
  42: #[cfg(not(windows))]
  43: pub(crate) fn install(_app: &tauri::AppHandle, _aspect: f64) -> Result<(), String> {
  44:     Err("pip aspect lock unsupported on this platform".to_string())
  45: }
  46: 
  47: /// Non-Windows counterpart, mirroring `pip_window.rs`: nothing was ever
  48: /// installed, so teardown is a no-op. Not reached from `lib.rs` on that platform
  49: /// (the whole `Destroyed` arm is Windows-only), hence the `dead_code` allowance.
  50: #[cfg(not(windows))]
  51: #[allow(dead_code)]
  52: pub(crate) fn restore(_app: &tauri::AppHandle) {}

================================================================
FILE: src-tauri/src/webview_keys.rs (328 lines)
================================================================
   1: //! Native WebView2 keyboard policy: browser accelerators + the app's own
   2: //! reload chord.
   3: //!
   4: //! WebView2 behaves like a browser unless the host says otherwise: Ctrl+P
   5: //! opens the print dialog, Ctrl+F/F3 the find bar, Ctrl+R/F5 reload,
   6: //! Ctrl+=/-/0 zoom, F12/Ctrl+Shift+I open DevTools and Alt+Left/Right walk
   7: //! the webview history. A JavaScript `keydown` + `preventDefault()` is not a
   8: //! reliable defence: WebView2 can consume an accelerator before the page
   9: //! sees it.
  10: //!
  11: //! Two levers are used, in this order:
  12: //! - `ICoreWebView2Settings3::SetAreBrowserAcceleratorKeysEnabled(false)`
  13: //!   turns off the whole browser-accelerator set (Microsoft's spec:
  14: //!   <https://github.com/MicrosoftEdge/WebView2Feedback/blob/main/specs/AreBrowserAcceleratorKeysEnabled.md>).
  15: //!   The key STILL reaches the page, so every app shortcut and every text
  16: //!   editing key keeps working.
  17: //! - `ICoreWebView2AcceleratorKeyPressedEventArgs2::SetIsBrowserAcceleratorKeyEnabled(false)`
  18: //!   is the per-key lever for chords Microsoft does not list (Ctrl+U /
  19: //!   view-source). It skips the browser feature and keeps the key in the
  20: //!   page.
  21: //!
  22: //! `SetHandled(true)` is used for ONE chord only: the app's own reload
  23: //! (a plain F5), which must run DrPlay's ordered reload flow instead of the
  24: //! browser's refresh. That flow lives in `src/player/reloadPlayer.ts` â€” ONE
  25: //! orchestration shared with the JS path.
  26: //!
  27: //! Every other variant (Shift+F5, Ctrl+F5, Ctrl+R, Ctrl+Shift+R) is NOT a
  28: //! reload: the browser accelerator set is off, so those chords do nothing at
  29: //! all. F5 alone is the app's refresh key.
  30: //!
  31: //! The policy is PER WEBVIEW, not per process: DrPlay has two WebView2
  32: //! controllers (the `main` window and the JS-created `pip` window) and each one
  33: //! keeps its own accelerator settings + its own event token. Installing on
  34: //! `main` alone left the PiP webview behaving like a browser â€” Ctrl+P there
  35: //! opened WebView2's print dialog and never reached the page.
  36: 
  37: mod classifier;
  38: mod registration;
  39: 
  40: use tauri::{Emitter, Manager};
  41: use webview2_com::AcceleratorKeyPressedEventHandler;
  42: use webview2_com::Microsoft::Web::WebView2::Win32::{
  43:     ICoreWebView2AcceleratorKeyPressedEventArgs, ICoreWebView2AcceleratorKeyPressedEventArgs2,
  44:     ICoreWebView2Controller, ICoreWebView2Settings3, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
  45:     COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
  46: };
  47: use windows_core::Interface;
  48: use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
  49:     GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
  50: };
  51: 
  52: use classifier::{action_for, classify_chord, Action, Chord};
  53: use registration::{abort_install, begin_install, finish_install, handlers, take_registration};
  54: 
  55: const MAIN_WINDOW_LABEL: &str = "main";
  56: /// Label of the JS-created floating window (see `src/lib/pipWindow.ts`). It
  57: /// needs the same browser-accelerator policy as main, but not the reload chord.
  58: const PIP_WINDOW_LABEL: &str = "pip";
  59: /// Frontend event: run `requestPlayerReload()` now. The page owns the ordered
  60: /// flow (save session -> await `mpv_shutdown` -> reload the WebView).
  61: const RELOAD_REQUEST_EVENT: &str = "player-reload-requested";
  62: 
  63: fn key_is_down(vk: i32) -> bool {
  64:     // SAFETY: plain read of the calling thread's keyboard state; this runs on
  65:     // the UI thread while the key event is being delivered.
  66:     unsafe { GetKeyState(vk) < 0 }
  67: }
  68: 
  69: /// The chord of the current accelerator event, or `None` when the event is
  70: /// not a key press we act on.
  71: fn chord_of(args: &ICoreWebView2AcceleratorKeyPressedEventArgs) -> Option<Chord> {
  72:     let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
  73:     if unsafe { args.KeyEventKind(&mut kind) }.is_err() {
  74:         return None;
  75:     }
  76:     if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
  77:         && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
  78:     {
  79:         return None;
  80:     }
  81:     let mut virtual_key = 0u32;
  82:     if unsafe { args.VirtualKey(&mut virtual_key) }.is_err() {
  83:         return None;
  84:     }
  85:     Some(classify_chord(
  86:         virtual_key,
  87:         key_is_down(VK_CONTROL as i32),
  88:         key_is_down(VK_MENU as i32),
  89:         key_is_down(VK_SHIFT as i32),
  90:     ))
  91: }
  92: 
  93: /// Auto-repeated key events must still be blocked (`Handled`) but must not
  94: /// start a second reload request.
  95: fn is_auto_repeat(args: &ICoreWebView2AcceleratorKeyPressedEventArgs) -> bool {
  96:     let mut status = Default::default();
  97:     match unsafe { args.PhysicalKeyStatus(&mut status) } {
  98:         Ok(()) => status.RepeatCount > 1,
  99:         Err(_) => false,
 100:     }
 101: }
 102: 
 103: /// Apply the per-key browser-accelerator lever to the current event. The key
 104: /// keeps reaching the page; only the browser feature behind it is skipped.
 105: /// A missing interface or a failed call is logged, never fatal.
 106: fn set_browser_accelerator_key_enabled(
 107:     args: &ICoreWebView2AcceleratorKeyPressedEventArgs,
 108:     enabled: bool,
 109:     chord: &str,
 110: ) {
 111:     match args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>() {
 112:         Ok(args2) => {
 113:             if let Err(set_error) = unsafe { args2.SetIsBrowserAcceleratorKeyEnabled(enabled) } {
 114:                 log::warn!(
 115:                     "[keys] {chord}: cannot set the per-key browser accelerator flag: {set_error}"
 116:                 );
 117:             }
 118:         }
 119:         Err(cast_error) => {
 120:             log::warn!(
 121:                 "[keys] {chord}: cast to ICoreWebView2AcceleratorKeyPressedEventArgs2 failed: {cast_error}"
 122:             );
 123:         }
 124:     }
 125: }
 126: 
 127: /// Turn off the WebView2 browser accelerator set (print, find, zoom,
 128: /// DevTools, history, ...). The keys still reach the page, so the app's own
 129: /// shortcuts and every text-editing key keep working.
 130: fn disable_browser_accelerator_keys(controller: &ICoreWebView2Controller) {
 131:     let core = match unsafe { controller.CoreWebView2() } {
 132:         Ok(core) => core,
 133:         Err(core_error) => {
 134:             log::warn!(
 135:                 "[keys] CoreWebView2() failed: {core_error}; browser accelerator keys stay enabled"
 136:             );
 137:             return;
 138:         }
 139:     };
 140:     let settings = match unsafe { core.Settings() } {
 141:         Ok(settings) => settings,
 142:         Err(settings_error) => {
 143:             log::warn!(
 144:                 "[keys] CoreWebView2.Settings() failed: {settings_error}; browser accelerator keys stay enabled"
 145:             );
 146:             return;
 147:         }
 148:     };
 149:     let settings3 = match settings.cast::<ICoreWebView2Settings3>() {
 150:         Ok(settings3) => settings3,
 151:         Err(cast_error) => {
 152:             log::warn!(
 153:                 "[keys] cast to ICoreWebView2Settings3 failed: {cast_error}; browser accelerator keys stay enabled"
 154:             );
 155:             return;
 156:         }
 157:     };
 158:     if let Err(set_error) = unsafe { settings3.SetAreBrowserAcceleratorKeysEnabled(false) } {
 159:         log::warn!(
 160:             "[keys] SetAreBrowserAcceleratorKeysEnabled(false) failed: {set_error}; browser accelerator keys stay enabled"
 161:         );
 162:         return;
 163:     }
 164:     let mut enabled = windows_core::BOOL::default();
 165:     match unsafe { settings3.AreBrowserAcceleratorKeysEnabled(&mut enabled) } {
 166:         Ok(()) => log::info!(
 167:             "[keys] browser accelerator keys disabled (readback={})",
 168:             enabled.0
 169:         ),
 170:         Err(read_error) => log::warn!(
 171:             "[keys] browser accelerator keys disabled but the readback failed: {read_error}"
 172:         ),
 173:     }
 174: }
 175: 
 176: /// Register the native keyboard policy on the MAIN WebView2 controller.
 177: /// Called once from `setup` on the UI thread, after the main window exists.
 178: pub(crate) fn install(app: &tauri::AppHandle) {
 179:     install_for(app, MAIN_WINDOW_LABEL, true);
 180: }
 181: 
 182: /// Install the native keyboard policy on ONE webview window.
 183: /// `owns_reload` is true only for the main window: it is the single window
 184: /// whose F5 runs the app's ordered reload flow. A secondary window (PiP) has
 185: /// nothing to reload â€” a plain F5 there is just a dead chord.
 186: ///
 187: /// Idempotent per label: an `Installing`/`Installed` entry makes a second call
 188: /// a no-op, so one F5 can never drive two shutdown flows and a window that is
 189: /// opened twice never accumulates two handlers.
 190: pub(crate) fn install_for(app: &tauri::AppHandle, label: &str, owns_reload: bool) {
 191:     let generation = match begin_install(&mut handlers(), label) {
 192:         Some(generation) => generation,
 193:         None => return,
 194:     };
 195:     let Some(window) = app.get_webview_window(label) else {
 196:         abort_install(&mut handlers(), label, generation);
 197:         log::warn!("[keys] {label} WebView not found; browser accelerator keys stay enabled");
 198:         return;
 199:     };
 200:     let app_for_handler = app.clone();
 201:     let label_for_handler = label.to_string();
 202:     let dispatched = window.as_ref().with_webview(move |platform| {
 203:         let controller = platform.controller();
 204:         // Global switch first: the browser accelerator set is off for every
 205:         // chord, the page still receives all of them. This is the layer that
 206:         // stops WebView2's own Ctrl+P print dialog in the PiP window.
 207:         disable_browser_accelerator_keys(&controller);
 208:         let handler = AcceleratorKeyPressedEventHandler::create(Box::new(
 209:             move |_sender, args: Option<ICoreWebView2AcceleratorKeyPressedEventArgs>| {
 210:                 let Some(args) = args else {
 211:                     return Ok(());
 212:                 };
 213:                 match action_for(
 214:                     chord_of(&args).unwrap_or(Chord::Passthrough),
 215:                     owns_reload,
 216:                 ) {
 217:                     Action::RunAppReload => {
 218:                         // Synchronous suppression: from here the ONLY refresh is
 219:                         // the app's ordered flow, never WebView2's own reload.
 220:                         if let Err(handled_error) = unsafe { args.SetHandled(true) } {
 221:                             log::error!("[keys] cannot suppress the reload accelerator: {handled_error}");
 222:                             return Ok(());
 223:                         }
 224:                         if !is_auto_repeat(&args) {
 225:                             let _ = app_for_handler.emit(RELOAD_REQUEST_EVENT, ());
 226:                         }
 227:                     }
 228:                     Action::SkipBrowserFeature => {
 229:                         // Ctrl+U is not on Microsoft's off-list: skip the
 230:                         // browser feature per key, the key stays in the page.
 231:                         set_browser_accelerator_key_enabled(&args, false, "Ctrl+U");
 232:                     }
 233:                     Action::AllowBrowserFeature => {
 234:                         // Debug builds keep F12 / Ctrl+Shift+I working: the
 235:                         // per-key lever re-enables the browser feature for THIS
 236:                         // key only (it wins over the global setting). Release
 237:                         // builds have no DevTools at all (wry disables them
 238:                         // outside debug_assertions), so there is nothing to
 239:                         // re-enable.
 240:                         #[cfg(debug_assertions)]
 241:                         set_browser_accelerator_key_enabled(&args, true, "DevTools");
 242:                     }
 243:                     // Includes a Reload chord on a window that does not own the
 244:                     // reload (the PiP window): deliberately neither swallowed
 245:                     // nor re-emitted, so the key reaches the page untouched.
 246:                     Action::Passthrough => {}
 247:                 }
 248:                 Ok(())
 249:             },
 250:         ));
 251:         let mut token = 0i64;
 252:         match unsafe { controller.add_AcceleratorKeyPressed(&handler, &mut token) } {
 253:             Ok(()) => {
 254:                 if finish_install(&mut handlers(), &label_for_handler, generation, token) {
 255:                     log::info!(
 256:                         "[keys] native accelerator handler installed for {label_for_handler}"
 257:                     );
 258:                 } else {
 259:                     // The window went away while the registration was in
 260:                     // flight: the slot is gone, so this token must not stay
 261:                     // registered on a controller nobody owns any more.
 262:                     if let Err(remove_error) = unsafe {
 263:                         controller.remove_AcceleratorKeyPressed(token)
 264:                     } {
 265:                         log::warn!(
 266:                             "[keys] cannot drop the late handler for {label_for_handler}: {remove_error}"
 267:                         );
 268:                     }
 269:                     log::info!(
 270:                         "[keys] discarded a late accelerator registration for {label_for_handler}"
 271:                     );
 272:                 }
 273:             }
 274:             Err(add_error) => {
 275:                 abort_install(&mut handlers(), &label_for_handler, generation);
 276:                 log::error!(
 277:                     "[keys] cannot register the accelerator handler for {label_for_handler}: {add_error}"
 278:                 );
 279:             }
 280:         }
 281:     });
 282:     if let Err(dispatch_error) = dispatched {
 283:         abort_install(&mut handlers(), label, generation);
 284:         log::error!(
 285:             "[keys] cannot dispatch the accelerator registration for {label}: {dispatch_error}"
 286:         );
 287:     }
 288: }
 289: 
 290: /// Register the native keyboard policy on the PiP webview. The PiP window is
 291: /// created from JS on demand, so it cannot be covered by the `setup` install.
 292: ///
 293: /// `owns_reload` is false: that window has nothing to reload, so a plain F5
 294: /// there must stay a dead chord instead of asking the main window to refresh.
 295: pub(crate) fn install_for_pip(app: &tauri::AppHandle) {
 296:     install_for(app, PIP_WINDOW_LABEL, false);
 297: }
 298: 
 299: /// Remove the handler of ONE window before that WebView is destroyed, and drop
 300: /// its slot so a re-created window (close PiP -> open PiP) installs cleanly.
 301: /// Safe to call when nothing was installed; a removal failure is logged, never
 302: /// fatal.
 303: pub(crate) fn uninstall_for(app: &tauri::AppHandle, label: &str) {
 304:     let Some(token) = take_registration(&mut handlers(), label) else {
 305:         return;
 306:     };
 307:     let Some(window) = app.get_webview_window(label) else {
 308:         return;
 309:     };
 310:     let dispatched = window.as_ref().with_webview(move |platform| {
 311:         if let Err(remove_error) =
 312:             unsafe { platform.controller().remove_AcceleratorKeyPressed(token) }
 313:         {
 314:             log::warn!("[keys] cannot remove the accelerator handler: {remove_error}");
 315:         }
 316:     });
 317:     if let Err(dispatch_error) = dispatched {
 318:         log::warn!("[keys] cannot dispatch the accelerator removal: {dispatch_error}");
 319:     }
 320: }
 321: 
 322: /// Remove every registered handler (process exit).
 323: pub(crate) fn uninstall_all(app: &tauri::AppHandle) {
 324:     let labels: Vec<String> = handlers().keys().cloned().collect();
 325:     for label in labels {
 326:         uninstall_for(app, &label);
 327:     }
 328: }

================================================================
FILE: scripts/fetch-mpv.mjs (582 lines)
================================================================
   1: // Downloads the NEWEST mpv Windows build (x86_64) from zhongfly/mpv-winbuild
   2: // into src-tauri/bin/.
   3: //
   4: // MODES (production is libmpv-only):
   5: //   node scripts/fetch-mpv.mjs                  libmpv only  <- default (production/CI)
   6: //   node scripts/fetch-mpv.mjs --libmpv-only    explicit alias of the default
   7: //   node scripts/fetch-mpv.mjs --with-sidecar   libmpv + mpv.exe sidecar (dev/integration)
   8: //   node scripts/fetch-mpv.mjs --sidecar        same as --with-sidecar
   9: //   append --force to refresh the artifacts selected by the mode to the newest
  10: //   upstream build
  11: //
  12: // Production bundles only libmpv-2.dll (`bundle.resources` in tauri.conf.json).
  13: // The MSI no longer ships mpv.exe because `bundle.externalBin` is empty; users
  14: // install the external mpv player on demand from Settings. The sidecar exe is
  15: // therefore a DEVELOPMENT/integration artifact only: it is never shipped, and
  16: // the default (production) path never resolves, downloads, verifies or touches
  17: // it. Idempotence is per-mode: libmpv mode is satisfied by a valid libmpv-2.dll
  18: // alone, regardless of whether the sidecar exists.
  19: //
  20: // The release is resolved fresh on every run from the upstream `latest` channel:
  21: // nothing is pinned in this file, so a build never fails just because upstream
  22: // pruned or renamed a release. zhongfly/mpv-winbuild drops old releases
  23: // continuously, and a committed tag therefore bought no reproducibility anyway -
  24: // it decayed into a permanent 404 that forced a `latest` fallback (and its
  25: // warning) on every single run while the shipped DLL was already whatever
  26: // `latest` happened to be.
  27: //
  28: // The bytes are still verified, just against the source of truth for the
  29: // download rather than a hash copied into this repo: GitHub publishes a
  30: // per-asset `digest` (`sha256:<hex>`) in the release API response, and the
  31: // archive must match it exactly, in addition to the size floors and the
  32: // asset-name patterns below. A release asset without a digest is refused
  33: // outright - an archive we cannot verify is never installed.
  34: //
  35: // The deliberate trade: builds are no longer byte-for-byte reproducible, and a
  36: // future upstream build can change behaviour under us. That is the owner's
  37: // explicit choice - shipping the current mpv beats a build that breaks whenever
  38: // upstream tidies its release list. MPV_TAG exists to pin a single run when
  39: // reproducing an old report or when a new mpv misbehaves; it is an escape
  40: // hatch, not a policy.
  41: //
  42: // Mirror support: set MPV_RELEASES_URL to a GitHub-compatible releases API base
  43: // (for example a DrPlay-controlled mirror repo). Asset names, digest
  44: // verification and the size floors still apply; this only changes where metadata
  45: // and archives are fetched from.
  46: //
  47: // Requires: Node >= 18, Windows.
  48: import { spawnSync } from "node:child_process";
  49: import { createHash } from "node:crypto";
  50: import {
  51:   existsSync,
  52:   mkdirSync,
  53:   copyFileSync,
  54:   statSync,
  55:   rmSync,
  56:   readFileSync,
  57: } from "node:fs";
  58: import { tmpdir } from "node:os";
  59: import { join, resolve, dirname } from "node:path";
  60: import { fileURLToPath } from "node:url";
  61: 
  62: // ---------------------------------------------------------------------------
  63: // METADATA â€” upstream release channel + asset sanity checks.
  64: // ---------------------------------------------------------------------------
  65: // `latest` is the only supported channel. Upstream prunes releases, so any
  66: // pinned tag eventually 404s and turns every build into a warning-then-fallback;
  67: // tracking `latest` removes that failure mode instead of relabelling it.
  68: const RELEASE_CHANNEL = "latest";
  69: const MPV_WINBUILD_RELEASES_URL =
  70:   (process.env.MPV_RELEASES_URL || "").trim() ||
  71:   "https://api.github.com/repos/zhongfly/mpv-winbuild/releases";
  72: 
  73: // Asset-name patterns narrow "some .7z in the release" to the exact artifact
  74: // family we want; the size floors below catch an archive that extracted to a
  75: // stub. Both are cheap structural checks that survive a version bump, unlike a
  76: // hash of a specific build.
  77: const MPV_ASSET_PATTERN = /^mpv-x86_64-\d{8}-git-[0-9a-f]+\.7z$/;
  78: const MIN_MPV_EXE_BYTES = 100 * 1024 * 1024;
  79: 
  80: const LIBMPV_ASSET_PATTERN = /^mpv-dev-x86_64-\d{8}-git-[0-9a-f]+\.7z$/;
  81: const MIN_LIBMPV_DLL_BYTES = 80 * 1024 * 1024;
  82: 
  83: // 7-Zip standalone console extractor used to unpack both archives. The same
  84: // release bytes are published on two hosts: the versioned GitHub release asset
  85: // (ip7z/7zip is Igor Pavlov's own org) and the rolling www.7-zip.org/a/7zr.exe
  86: // URL. The GitHub asset is tried first because www.7-zip.org intermittently
  87: // fails DNS resolution from GitHub-hosted runners (`curl: (6) Could not resolve
  88: // host`), and that failure used to abort the build here - before the mpv
  89: // release was even looked up - so every re-run looked like a random flake.
  90: // Both hosts must reproduce the SAME pin below: a mismatch is never silently
  91: // absorbed, because a republished or tampered file has exactly that signature,
  92: // and falling through quietly would hide it. Measured 2026-10-29 ->
  93: // "7-Zip (r) 26.04 (x86)". When 7-Zip publishes a new r-build, re-download,
  94: // re-measure and update SEVENZIP_SHA256 + SEVENZIP_BYTES (and the release tag),
  95: // so the script fails loudly instead of executing an unverified binary.
  96: const SEVENZIP_RELEASE_TAG = "26.04";
  97: const SEVENZIP_URLS = [
  98:   `https://github.com/ip7z/7zip/releases/download/${SEVENZIP_RELEASE_TAG}/7zr.exe`,
  99:   "https://www.7-zip.org/a/7zr.exe",
 100: ];
 101: const SEVENZIP_SHA256 =
 102:   "256feca8e274e5da655e2a284fabafd9f554365eb164862089dacd4e8276d282";
 103: const SEVENZIP_BYTES = 602624;
 104: // ---------------------------------------------------------------------------
 105: 
 106: const DOWNLOAD_MAX_TIME_SECS = 1800;
 107: const CURL_RETRIES = 5;
 108: const HTTP_TIMEOUT_SECS = 60;
 109: const SIDECAR_RELPATH = join(
 110:   "src-tauri",
 111:   "bin",
 112:   "mpv-x86_64-pc-windows-msvc.exe",
 113: );
 114: const LIBMPV_DLL_RELPATH = join("src-tauri", "bin", "libmpv-2.dll");
 115: 
 116: const scriptDir = dirname(fileURLToPath(import.meta.url));
 117: const repoRoot = resolve(scriptDir, "..");
 118: const workDir = join(tmpdir(), "drplay-mpv-fetch");
 119: 
 120: const TOOLS_DIR = join(tmpdir(), "drplay-mpv-tools");
 121: 
 122: const ARTIFACTS = {
 123:   libmpv: {
 124:     key: "libmpv",
 125:     label: "libmpv DLL",
 126:     path: join(repoRoot, LIBMPV_DLL_RELPATH),
 127:     pattern: LIBMPV_ASSET_PATTERN,
 128:     minBytes: MIN_LIBMPV_DLL_BYTES,
 129:     member: "libmpv-2.dll",
 130:   },
 131:   sidecar: {
 132:     key: "sidecar",
 133:     label: "mpv sidecar",
 134:     path: join(repoRoot, SIDECAR_RELPATH),
 135:     pattern: MPV_ASSET_PATTERN,
 136:     minBytes: MIN_MPV_EXE_BYTES,
 137:     member: "mpv.exe",
 138:   },
 139: };
 140: 
 141: const MODE_FLAGS = new Set([
 142:   "--force",
 143:   "--with-sidecar",
 144:   "--sidecar",
 145:   "--libmpv-only",
 146: ]);
 147: 
 148: class Abort extends Error {}
 149: 
 150: function fail(stage, error) {
 151:   console.error(`[fetch-mpv] ${stage} failed: ${error}`);
 152:   throw new Abort();
 153: }
 154: 
 155: function sha256Of(filePath) {
 156:   return createHash("sha256").update(readFileSync(filePath)).digest("hex");
 157: }
 158: 
 159: // Single spawn of curl.exe. Returns null on success, or a short human-readable
 160: // reason on failure (spawn error / non-zero exit incl. stderr). Callers that
 161: // must abort wrap it in curl(); callers that want to try another source use the
 162: // reason to build a diagnostic instead of dying on the first miss.
 163: function tryCurl(url, outFile, timeoutSecs) {
 164:   const result = spawnSync(
 165:     "curl.exe",
 166:     [
 167:       "-L",
 168:       "--fail",
 169:       "--silent",
 170:       "--show-error",
 171:       "--retry",
 172:       String(CURL_RETRIES),
 173:       "--retry-delay",
 174:       "2",
 175:       "--retry-all-errors",
 176:       "--max-time",
 177:       String(timeoutSecs),
 178:       "-A",
 179:       "drplay-fetch",
 180:       ...(process.env.GITHUB_TOKEN
 181:         ? ["-H", `Authorization: Bearer ${process.env.GITHUB_TOKEN}`]
 182:         : []),
 183:       "-o",
 184:       outFile,
 185:       url,
 186:     ],
 187:     { timeout: (timeoutSecs + CURL_RETRIES * 2) * 1000 },
 188:   );
 189:   // Deliberately never echo the argument list: it may carry GITHUB_TOKEN.
 190:   if (result.error) return result.error.message;
 191:   if (result.status !== 0)
 192:     return `curl exited ${result.status}: ${result.stderr}`;
 193:   return null;
 194: }
 195: 
 196: function curl(url, outFile, timeoutSecs) {
 197:   const error = tryCurl(url, outFile, timeoutSecs);
 198:   if (error) fail("download", `${url}: ${error}`);
 199: }
 200: 
 201: // curl repeats its stderr once per --retry attempt, so a single failure can be a
 202: // dozen physical lines saying the same thing. The per-source 7zr diagnostics are
 203: // meant to be scanned in a CI log one source per line, so identical lines are
 204: // collapsed (order kept, nothing dropped); curl() itself keeps the raw message.
 205: function oneLine(message) {
 206:   const lines = message
 207:     .split(/\r?\n/)
 208:     .map((line) => line.trim())
 209:     .filter((line) => line.length > 0);
 210:   return [...new Set(lines)].join(" ");
 211: }
 212: 
 213: function downloadVerified(asset) {
 214:   const archivePath = join(workDir, asset.name);
 215:   curl(asset.browser_download_url, archivePath, DOWNLOAD_MAX_TIME_SECS);
 216:   const bytes = statSync(archivePath).size;
 217:   if (bytes !== asset.size) {
 218:     fail(
 219:       "download",
 220:       `${asset.name}: size mismatch got ${bytes} bytes, expected ${asset.size} (url ${asset.browser_download_url})`,
 221:     );
 222:   }
 223:   const sha = sha256Of(archivePath);
 224:   // findAsset() refuses a release asset without a digest, so this comparison is
 225:   // the normal path rather than an optional extra. Comparing the full
 226:   // `sha256:<hex>` string also rejects a digest of any other algorithm.
 227:   if (asset.digest !== `sha256:${sha}`) {
 228:     fail(
 229:       "download",
 230:       `${asset.name}: GitHub asset digest ${asset.digest} does not match downloaded content sha256:${sha} (url ${asset.browser_download_url})`,
 231:     );
 232:   }
 233:   return { archivePath, sha };
 234: }
 235: 
 236: function fetchRelease(url) {
 237:   const tmp = join(workDir, "release.json");
 238:   const result = spawnSync(
 239:     "curl.exe",
 240:     [
 241:       "-L",
 242:       "--fail",
 243:       "--silent",
 244:       "--show-error",
 245:       "--retry",
 246:       String(CURL_RETRIES),
 247:       "--retry-delay",
 248:       "2",
 249:       "--max-time",
 250:       String(HTTP_TIMEOUT_SECS),
 251:       "-A",
 252:       "drplay-fetch",
 253:       ...(process.env.GITHUB_TOKEN
 254:         ? ["-H", `Authorization: Bearer ${process.env.GITHUB_TOKEN}`]
 255:         : []),
 256:       "-w",
 257:       "%{http_code}",
 258:       "-o",
 259:       tmp,
 260:       url,
 261:     ],
 262:     {
 263:       timeout: (HTTP_TIMEOUT_SECS + CURL_RETRIES * 2) * 1000,
 264:       encoding: "utf8",
 265:     },
 266:   );
 267:   if (result.error) fail("release lookup", `${url}: ${result.error.message}`);
 268:   const httpCode = Number((result.stdout || "").trim());
 269:   if (result.status !== 0) {
 270:     if (httpCode === 404 || httpCode === 410) return null;
 271:     fail(
 272:       "release lookup",
 273:       `${url}: curl exited ${result.status}: ${result.stderr}`,
 274:     );
 275:   }
 276:   return JSON.parse(readFileSync(tmp, "utf8"));
 277: }
 278: 
 279: // Resolves the upstream release to install from. The default channel is
 280: // `latest`, resolved fresh on every run so the script can never depend on a tag
 281: // that upstream may have pruned. MPV_TAG narrows this to one specific release
 282: // for a single run (reproducing an old bug report, or backing out of a new mpv
 283: // that broke playback).
 284: //
 285: // A manually requested tag that upstream no longer serves is a dead end, not a
 286: // reason to fail a build: the caller wanted a specific build that no longer
 287: // exists, and the newest build is still a valid thing to ship, so we warn
 288: // loudly and continue on `latest`. Only a failed `latest` lookup is fatal.
 289: function resolveRelease() {
 290:   const requested = process.env.MPV_TAG?.trim() || RELEASE_CHANNEL;
 291:   const isChannel = requested === RELEASE_CHANNEL;
 292: 
 293:   let release = fetchRelease(
 294:     isChannel
 295:       ? `${MPV_WINBUILD_RELEASES_URL}/latest`
 296:       : `${MPV_WINBUILD_RELEASES_URL}/tags/${requested}`,
 297:   );
 298: 
 299:   let fellBackToLatest = false;
 300:   if (!release && !isChannel) {
 301:     console.warn(
 302:       `[fetch-mpv] WARNING: requested tag ${requested} is gone from upstream (pruned).`,
 303:     );
 304:     console.warn(
 305:       "[fetch-mpv] WARNING: falling back to the newest upstream build; unset MPV_TAG to track the latest channel, " +
 306:         "or pass a tag that still exists to pin this run.",
 307:     );
 308:     fellBackToLatest = true;
 309:     release = fetchRelease(`${MPV_WINBUILD_RELEASES_URL}/latest`);
 310:   }
 311: 
 312:   if (!release) {
 313:     fail(
 314:       "release lookup",
 315:       `no release returned by ${isChannel ? `${MPV_WINBUILD_RELEASES_URL}/latest` : `${MPV_WINBUILD_RELEASES_URL}/tags/${requested}`} (404/410)` +
 316:         (fellBackToLatest
 317:           ? ` and the fallback ${MPV_WINBUILD_RELEASES_URL}/latest also returned 404/410`
 318:           : ""),
 319:     );
 320:   }
 321:   if (typeof release.tag_name !== "string" || !Array.isArray(release.assets)) {
 322:     fail(
 323:       "release lookup",
 324:       `unexpected GitHub API response (tag ${release.tag_name ?? "unknown"}, releases url ${MPV_WINBUILD_RELEASES_URL})`,
 325:     );
 326:   }
 327:   if (fellBackToLatest) {
 328:     console.warn(
 329:       `[fetch-mpv] WARNING: resolved ${release.tag_name} from the latest channel instead.`,
 330:     );
 331:   }
 332:   return release;
 333: }
 334: 
 335: function findAsset(release, artifact) {
 336:   const asset = release.assets.find((candidate) =>
 337:     artifact.pattern.test(candidate.name),
 338:   );
 339:   if (!asset) {
 340:     fail(
 341:       "release lookup",
 342:       `no ${artifact.pattern} asset in release ${release.tag_name} (releases url ${MPV_WINBUILD_RELEASES_URL})`,
 343:     );
 344:   }
 345:   // The digest is the only thing that proves the archive is the bytes GitHub
 346:   // describes, and it is the sole substitute for the old committed hash. There
 347:   // is no safe default when it is missing, so refuse loudly: a release that
 348:   // cannot be verified is a release we do not ship.
 349:   if (!asset.digest) {
 350:     fail(
 351:       "download",
 352:       `release ${release.tag_name} publishes ${asset.name} without an asset digest; ` +
 353:         `refusing to install an unverified archive (url ${asset.browser_download_url}). ` +
 354:         "Wait for the next upstream release or point MPV_RELEASES_URL at a mirror that publishes digests.",
 355:     );
 356:   }
 357:   return asset;
 358: }
 359: 
 360: // Downloads the pinned 7-Zip console extractor and verifies it before any
 361: // execution. Cached in a temp tools dir across runs, re-verified on every use.
 362: // The cache is trusted only on an exact size AND sha match, so no code path can
 363: // hand back an unverified binary; anything else is deleted and re-downloaded.
 364: function ensureSevenZip() {
 365:   mkdirSync(TOOLS_DIR, { recursive: true });
 366:   const sevenZipPath = join(TOOLS_DIR, "7zr.exe");
 367:   if (existsSync(sevenZipPath)) {
 368:     const cachedBytes = statSync(sevenZipPath).size;
 369:     const cachedSha =
 370:       cachedBytes === SEVENZIP_BYTES ? sha256Of(sevenZipPath) : null;
 371:     if (cachedBytes === SEVENZIP_BYTES && cachedSha === SEVENZIP_SHA256) {
 372:       console.log(
 373:         `[fetch-mpv] 7zr cached and verified: sha256 ${cachedSha} (${cachedBytes} bytes)`,
 374:       );
 375:       return sevenZipPath;
 376:     }
 377:     console.warn(
 378:       `[fetch-mpv] WARNING: cached 7zr at ${sevenZipPath} does not match the pin ` +
 379:         `(got ${cachedBytes} bytes${cachedSha ? `, sha256 ${cachedSha}` : ""}, ` +
 380:         `expected ${SEVENZIP_BYTES} bytes / sha256 ${SEVENZIP_SHA256}); deleting it`,
 381:     );
 382:     rmSync(sevenZipPath, { force: true });
 383:   }
 384: 
 385:   const attempts = [];
 386:   for (const url of SEVENZIP_URLS) {
 387:     // A failed `curl -o` can leave a partial file behind, and a stale file must
 388:     // never be mistaken for the verified download below.
 389:     rmSync(sevenZipPath, { force: true });
 390: 
 391:     const downloadError = tryCurl(url, sevenZipPath, HTTP_TIMEOUT_SECS);
 392:     if (downloadError) {
 393:       const reason = oneLine(downloadError);
 394:       attempts.push(`${url} -> ${reason}`);
 395:       console.warn(
 396:         `[fetch-mpv] WARNING: 7zr download from ${url} failed (${reason}); trying next source`,
 397:       );
 398:       continue;
 399:     }
 400: 
 401:     const bytes = statSync(sevenZipPath).size;
 402:     if (bytes !== SEVENZIP_BYTES) {
 403:       attempts.push(
 404:         `${url} -> size mismatch: got ${bytes} bytes, expected ${SEVENZIP_BYTES}`,
 405:       );
 406:       console.warn(
 407:         `[fetch-mpv] WARNING: 7zr from ${url} has ${bytes} bytes, expected ${SEVENZIP_BYTES}; trying next source`,
 408:       );
 409:       continue;
 410:     }
 411: 
 412:     const sha = sha256Of(sevenZipPath);
 413:     if (sha !== SEVENZIP_SHA256) {
 414:       // Supply-chain signal, not a transient failure: this host served bytes
 415:       // that do not match the pin. Warn loudly even if the next source works,
 416:       // so a republished or tampered asset is visible in the build log.
 417:       attempts.push(
 418:         `${url} -> sha256 mismatch: got ${sha}, expected ${SEVENZIP_SHA256}`,
 419:       );
 420:       console.warn(
 421:         `[fetch-mpv] WARNING: 7zr from ${url} has sha256 ${sha}, expected ${SEVENZIP_SHA256}. ` +
 422:           "This is a supply-chain signal (republished or tampered asset), not a retryable error; trying next source",
 423:       );
 424:       continue;
 425:     }
 426: 
 427:     console.log(
 428:       `[fetch-mpv] 7zr verified from ${url}: sha256 ${sha} (${bytes} bytes)`,
 429:     );
 430:     return sevenZipPath;
 431:   }
 432: 
 433:   fail(
 434:     "7zr download",
 435:     `no source served the pinned 7zr.exe (${SEVENZIP_BYTES} bytes, sha256 ${SEVENZIP_SHA256}).\n` +
 436:       `  attempts:\n${attempts.map((attempt) => `    - ${attempt}`).join("\n")}\n` +
 437:       "  If 7-Zip published a new r-build, re-download 7zr.exe, re-measure its " +
 438:       "size + sha256 and update SEVENZIP_SHA256 + SEVENZIP_BYTES (and " +
 439:       "SEVENZIP_RELEASE_TAG for the GitHub asset) in the METADATA block.",
 440:   );
 441: }
 442: 
 443: function extractMember(sevenZipPath, archivePath, member, outDir) {
 444:   rmSync(outDir, { recursive: true, force: true });
 445:   mkdirSync(outDir, { recursive: true });
 446:   const result = spawnSync(
 447:     sevenZipPath,
 448:     ["e", archivePath, "-o" + outDir, member, "-y"],
 449:     {
 450:       timeout: 10 * 60 * 1000,
 451:     },
 452:   );
 453:   if (result.error) fail("extract", `7zr.exe: ${result.error.message}`);
 454:   if (result.status !== 0)
 455:     fail(
 456:       "extract",
 457:       `7zr.exe exited ${result.status} extracting ${member} from ${archivePath}: ${result.stderr}`,
 458:     );
 459:   const extractedPath = join(outDir, member);
 460:   if (!existsSync(extractedPath))
 461:     fail("extract", `${member} missing from ${archivePath}`);
 462:   return extractedPath;
 463: }
 464: 
 465: function installArtifact(artifact, release, sevenZipPath) {
 466:   const asset = findAsset(release, artifact);
 467:   console.log(
 468:     `[fetch-mpv] ${artifact.label}: release ${release.tag_name} -> ${asset.name} (${Math.round(asset.size / 1048576)}MB)`,
 469:   );
 470: 
 471:   const { archivePath, sha } = downloadVerified(asset);
 472:   console.log(
 473:     `[fetch-mpv] ${artifact.label} archive verified against GitHub asset digest: sha256:${sha} (${asset.name}, tag ${release.tag_name})`,
 474:   );
 475: 
 476:   const extractedPath = extractMember(
 477:     sevenZipPath,
 478:     archivePath,
 479:     artifact.member,
 480:     join(workDir, "out", artifact.key),
 481:   );
 482:   const extractedBytes = statSync(extractedPath).size;
 483:   if (extractedBytes < artifact.minBytes) {
 484:     fail(
 485:       "extract",
 486:       `${artifact.member} suspiciously small (${extractedBytes} bytes, expected at least ${artifact.minBytes}, tag ${release.tag_name})`,
 487:     );
 488:   }
 489:   mkdirSync(dirname(artifact.path), { recursive: true });
 490:   copyFileSync(extractedPath, artifact.path);
 491:   // Nothing is pinned in this repo any more, so this line is the entire audit
 492:   // trail: it records which upstream build shipped, from which archive, and the
 493:   // digest it was verified against. Quote it in bug reports.
 494:   console.log(
 495:     `[fetch-mpv] ${artifact.label}: installed ${artifact.path} ` +
 496:       `(${Math.round(statSync(artifact.path).size / 1048576)}MB) from ${asset.name} ` +
 497:       `tag ${release.tag_name} verified sha256:${sha}`,
 498:   );
 499: }
 500: 
 501: function parseMode(argv) {
 502:   for (const arg of argv.filter((value) => value.startsWith("--"))) {
 503:     if (!MODE_FLAGS.has(arg))
 504:       fail(
 505:         "args",
 506:         `unknown flag ${arg}; usage: node scripts/fetch-mpv.mjs [--libmpv-only | --with-sidecar] [--force]`,
 507:       );
 508:   }
 509:   const wantsSidecar =
 510:     argv.includes("--with-sidecar") || argv.includes("--sidecar");
 511:   if (wantsSidecar && argv.includes("--libmpv-only")) {
 512:     fail("args", "--with-sidecar and --libmpv-only are mutually exclusive");
 513:   }
 514:   return wantsSidecar ? "both" : "libmpv";
 515: }
 516: 
 517: function main() {
 518:   if (process.platform !== "win32") {
 519:     fail(
 520:       "platform",
 521:       "this script downloads a Windows mpv build; run it on Windows",
 522:     );
 523:   }
 524: 
 525:   const force = process.argv.includes("--force");
 526:   const mode = parseMode(process.argv.slice(2));
 527:   const selected =
 528:     mode === "both"
 529:       ? [ARTIFACTS.libmpv, ARTIFACTS.sidecar]
 530:       : [ARTIFACTS.libmpv];
 531:   const modeLabel = selected.map((artifact) => artifact.label).join(" + ");
 532:   console.log(`[fetch-mpv] mode: ${mode} (${modeLabel})`);
 533: 
 534:   const pending = [];
 535:   for (const artifact of selected) {
 536:     if (!existsSync(artifact.path)) {
 537:       pending.push(artifact);
 538:       continue;
 539:     }
 540:     if (force) {
 541:       pending.push(artifact);
 542:       continue;
 543:     }
 544:     const bytes = statSync(artifact.path).size;
 545:     if (bytes < artifact.minBytes) {
 546:       fail(
 547:         "verify",
 548:         `${artifact.label} present at ${artifact.path} but only ${bytes} bytes (expected at least ${artifact.minBytes}); delete it or run --force to refresh it to the newest upstream build`,
 549:       );
 550:     }
 551:     console.log(
 552:       `[fetch-mpv] ${artifact.label} already present: ${artifact.path}`,
 553:     );
 554:   }
 555: 
 556:   if (pending.length === 0) {
 557:     console.log(
 558:       `[fetch-mpv] ${modeLabel} up to date (--force refreshes to the newest upstream build)`,
 559:     );
 560:     return;
 561:   }
 562: 
 563:   mkdirSync(workDir, { recursive: true });
 564:   const sevenZipPath = ensureSevenZip();
 565:   const release = resolveRelease();
 566:   for (const artifact of pending) {
 567:     installArtifact(artifact, release, sevenZipPath);
 568:   }
 569:   console.log(`[fetch-mpv] done (${pending.map((a) => a.label).join(", ")})`);
 570: }
 571: 
 572: try {
 573:   main();
 574:   process.exitCode = 0;
 575: } catch (error) {
 576:   if (!(error instanceof Abort)) {
 577:     console.error(`[fetch-mpv] unexpected failure: ${error?.stack ?? error}`);
 578:   }
 579:   process.exitCode = 1;
 580: } finally {
 581:   rmSync(workDir, { recursive: true, force: true });
 582: }

================================================================
FILE: src/ui/NowPlaying/hooks/useVideoSurfaceGeometry.ts (223 lines)
================================================================
   1: import { useCallback, useEffect, useRef } from "react";
   2: import type { RefObject } from "react";
   3: import {
   4:   getVideoHostOwner,
   5:   sameRect,
   6:   setVideoHostRect,
   7:   toPhysicalRect,
   8:   type PhysicalRect,
   9: } from "../../../lib/videoHost";
  10: import { clearHoleRect, publishHoleRect } from "../components/videoHostHole";
  11: 
  12: /** Longest transition in the app is `duration-1000`; the tracker never runs
  13:  *  longer than this even if its end event is lost. */
  14: export const TRANSITION_TRACK_CAP_MS = 1400;
  15: 
  16: export interface UseVideoSurfaceGeometryOptions {
  17:   /** Which window owns the native surface; must equal getVideoHostOwner() to act. */
  18:   owner: "main" | "pip";
  19:   /** Native host currently shown; gates the per-frame transition tracker. */
  20:   active: boolean;
  21: }
  22: 
  23: export interface VideoSurfaceGeometry {
  24:   /** Drop the physical-rect dedupe and measure now (owner changed / retarget). */
  25:   resendRect: () => void;
  26: }
  27: 
  28: /**
  29:  * Owns the ONE rect measurement pipeline for the native video host: the
  30:  * rAF-coalesced send, the ResizeObserver / window resize / DPI triggers and the
  31:  * per-frame transition tracker. The component only supplies its box ref and may
  32:  * only ask for a re-measure via `resendRect`, so there is never a second
  33:  * scheduler or listener.
  34:  */
  35: export function useVideoSurfaceGeometry(
  36:   boxRef: RefObject<HTMLDivElement | null>,
  37:   { owner, active }: UseVideoSurfaceGeometryOptions,
  38: ): VideoSurfaceGeometry {
  39:   const lastSentRef = useRef<PhysicalRect | null>(null);
  40:   // One rAF is in flight at most; every trigger coalesces into it, so a
  41:   // maximize drag or a cascade of resize events can never turn into a stream
  42:   // of IPC calls. rAF (not a debounce) because the value we need is a LAYOUT
  43:   // read: it must happen after style/layout for the frame is settled.
  44:   const frameRef = useRef<number | null>(null);
  45: 
  46:   const sendRect = useCallback(() => {
  47:     frameRef.current = null;
  48:     const box = boxRef.current;
  49:     if (!box) return;
  50:     if (owner !== getVideoHostOwner()) return;
  51:     const domRect = box.getBoundingClientRect();
  52:     // S4: the CSS hole follows every measured position, even one the physical
  53:     // dedupe below would drop (e.g. a sub-pixel move).
  54:     publishHoleRect(box, domRect);
  55:     const rect = toPhysicalRect(domRect, window.devicePixelRatio);
  56:     // A collapsed rect (minimized window, pre-layout read) is not a window:
  57:     // skip it rather than asking Rust to clamp a zero size.
  58:     if (rect === null) return;
  59:     if (sameRect(lastSentRef.current, rect)) return;
  60:     lastSentRef.current = rect;
  61:     setVideoHostRect(rect);
  62:   }, [boxRef, owner]);
  63: 
  64:   const scheduleRect = useCallback(() => {
  65:     if (frameRef.current !== null) return;
  66:     frameRef.current = window.requestAnimationFrame(sendRect);
  67:   }, [sendRect]);
  68: 
  69:   /** Owner changed / retargeted: the old rect may be identical in physical
  70:    *  pixels but belong to another window, so drop the dedupe and measure. */
  71:   const resendRect = useCallback(() => {
  72:     lastSentRef.current = null;
  73:     sendRect();
  74:   }, [sendRect]);
  75: 
  76:   // Rect triggers. Every path a box can move or a scale can change:
  77:   //  1. first mount with a real size (also the react-commit measure)
  78:   //  2. the element resizing  -> ResizeObserver
  79:   //  3. window resize / maximize / restore / minimize -> resize event
  80:   //     (minimize collapses the box, which sendRect drops; restore resizes it)
  81:   //  4. devicePixelRatio changing (DPI / monitor move). A ResizeObserver does
  82:   //     NOT fire on a pure scale change, so it needs its own trigger:
  83:   //     matchMedia on the RESOLVED ratio (`(resolution: 1.5dppx)`) flips
  84:   //     exactly when the DPR changes, and we re-arm it after each change.
  85:   //     Tauri's own `onScaleChanged` event exists but is not reachable from
  86:   //     this component's dependency set, and matchMedia needs no IPC.
  87:   useEffect(() => {
  88:     sendRect();
  89: 
  90:     let observer: ResizeObserver | null = null;
  91:     if (typeof ResizeObserver === "function") {
  92:       observer = new ResizeObserver(scheduleRect);
  93:       if (boxRef.current) observer.observe(boxRef.current);
  94:     }
  95: 
  96:     const onResize = (): void => {
  97:       scheduleRect();
  98:     };
  99:     window.addEventListener("resize", onResize);
 100: 
 101:     let mql: MediaQueryList | null = null;
 102:     const onScaleChange = (): void => {
 103:       scheduleRect();
 104:       armScaleQuery();
 105:     };
 106:     const armScaleQuery = (): void => {
 107:       // jsdom does not implement matchMedia (verified on jsdom 29) â€” the same
 108:       // guard useResponsiveItems.ts uses. Without it the surface still syncs
 109:       // on mount, resize and element-resize.
 110:       if (typeof window.matchMedia !== "function") return;
 111:       mql?.removeEventListener("change", onScaleChange);
 112:       mql = window.matchMedia(
 113:         `(resolution: ${String(window.devicePixelRatio)}dppx)`,
 114:       );
 115:       mql.addEventListener("change", onScaleChange);
 116:     };
 117:     armScaleQuery();
 118: 
 119:     return () => {
 120:       observer?.disconnect();
 121:       window.removeEventListener("resize", onResize);
 122:       mql?.removeEventListener("change", onScaleChange);
 123:       if (frameRef.current !== null) {
 124:         window.cancelAnimationFrame(frameRef.current);
 125:         frameRef.current = null;
 126:       }
 127:       // S4: no consumer survives this component, so the published hole would
 128:       // only be stale state for a later mount.
 129:       clearHoleRect();
 130:     };
 131:   }, [boxRef, scheduleRect, sendRect]);
 132: 
 133:   // Transform-based movement â€” the Now Playing overlay slides with
 134:   // `translate-y` â€” changes the box's POSITION without changing its size, so
 135:   // none of the triggers above fire: ResizeObserver reports layout size (not
 136:   // transforms), no `resize`, no DPR change. Without this the host would keep
 137:   // the rect from before the slide until some unrelated event.
 138:   //
 139:   // GATED ON `active`: while the host is hidden nothing is presented, the CSS
 140:   // hole is not cut, and every frame of a collapse transition would cost two
 141:   // forced layout reads, four root custom-property writes and an IPC for a
 142:   // rect nobody consumes. Re-arming on `active` sends the current rect once on
 143:   // the way back in, which covers a box that moved while hidden (and is a
 144:   // no-op when it did not, because of the dedupe above).
 145:   useEffect(() => {
 146:     if (!active) return;
 147:     sendRect();
 148: 
 149:     let rafId: number | null = null;
 150:     let deadline = 0;
 151:     const track = (): void => {
 152:       rafId = null;
 153:       sendRect();
 154:       if (performance.now() >= deadline) {
 155:         rafId = window.requestAnimationFrame(settle);
 156:         return;
 157:       }
 158:       rafId = window.requestAnimationFrame(track);
 159:     };
 160:     // The frame AFTER the loop stopped. Stopping the loop is NOT the same as
 161:     // having SENT the settled rect: the last in-loop frame can read a
 162:     // mid-transition position (an end event cancels the remaining motion, so
 163:     // the box only reaches its resting place on the frames that follow), and
 164:     // the slide changed position without changing size â€” no ResizeObserver, no
 165:     // resize, no DPI change â€” so no other trigger would ever correct it. The
 166:     // host would stay parked at the intermediate rect, off-screen, until
 167:     // something unrelated moved the box again (observed live: ~970px below the
 168:     // surface after a fullscreen toggle). Reading one frame later guarantees
 169:     // the browser has applied the final transform first.
 170:     //
 171:     // Exactly one such frame, never a poll: only `track`'s cap branch and the
 172:     // end-event handler arm it, at most one frame is in flight, and it
 173:     // re-enters the loop only when a new transition extended the deadline in
 174:     // the meantime.
 175:     const settle = (): void => {
 176:       rafId = null;
 177:       sendRect();
 178:       if (performance.now() < deadline) {
 179:         rafId = window.requestAnimationFrame(track);
 180:       }
 181:     };
 182:     // Tailwind v4 emits `translate-y-*` as the CSS `translate` property (not
 183:     // `transform`), so the event that matters here is propertyName
 184:     // "translate" â€” verified against the live app's computed transition
 185:     // property list: "transform, translate, scale, rotate".
 186:     const isMovement = (e: TransitionEvent): boolean =>
 187:       e.propertyName === "translate" ||
 188:       e.propertyName === "transform" ||
 189:       e.propertyName === "all";
 190:     const onTransitionRun = (e: TransitionEvent): void => {
 191:       if (!isMovement(e)) return;
 192:       deadline = performance.now() + TRANSITION_TRACK_CAP_MS;
 193:       if (rafId !== null) return;
 194:       rafId = window.requestAnimationFrame(track);
 195:     };
 196:     const onTransitionEnd = (e: TransitionEvent): void => {
 197:       if (!isMovement(e)) return;
 198:       // Read the settled position on the next frame, then stop. The loop may
 199:       // already have spent its cap, leaving NO frame in flight: setting the
 200:       // deadline alone would arm nothing and the settled rect would never be
 201:       // sent, so the settle read is armed here too (it is a no-op frame when a
 202:       // frame is already pending â€” that one covers it).
 203:       deadline = performance.now();
 204:       if (rafId === null) rafId = window.requestAnimationFrame(settle);
 205:     };
 206:     window.addEventListener("transitionrun", onTransitionRun);
 207:     window.addEventListener("transitionstart", onTransitionRun);
 208:     window.addEventListener("transitionend", onTransitionEnd);
 209:     window.addEventListener("transitioncancel", onTransitionEnd);
 210:     return () => {
 211:       window.removeEventListener("transitionrun", onTransitionRun);
 212:       window.removeEventListener("transitionstart", onTransitionRun);
 213:       window.removeEventListener("transitionend", onTransitionEnd);
 214:       window.removeEventListener("transitioncancel", onTransitionEnd);
 215:       if (rafId !== null) {
 216:         window.cancelAnimationFrame(rafId);
 217:         rafId = null;
 218:       }
 219:     };
 220:   }, [active, sendRect]);
 221: 
 222:   return { resendRect };
 223: }

================================================================
FILE: src/ui/NowPlayingOverlay.tsx (247 lines)
================================================================
   1: import {
   2:   useCallback,
   3:   useInsertionEffect,
   4:   useLayoutEffect,
   5:   useRef,
   6:   useState,
   7: } from "react";
   8: import { NowPlayingView } from "./NowPlaying/NowPlayingView";
   9: import { SeekLabelHostContext } from "./components/seekLabelPlacement";
  10: import type { PlayMode, Track } from "../types";
  11: import type { MenuSection } from "../player/menuModel";
  12: import type { VideoMenuAnchor } from "../player/useVideoMenu";
  13: import type { ChromeHoverHandlers } from "../player/useFullscreenChrome";
  14: 
  15: interface NowPlayingOverlayProps {
  16:   isOpen: boolean;
  17:   currentTrack: Track | null;
  18:   isPlaying: boolean;
  19:   onTogglePlay: () => void;
  20:   onNextTrack: () => void;
  21:   onPrevTrack: () => void;
  22:   playMode: PlayMode;
  23:   onTogglePlayMode: () => void;
  24:   onBack: () => void;
  25:   token: string | null;
  26:   isShellLocked: boolean;
  27:   /** Player fullscreen â€” a refinement of this overlay, never a second surface. */
  28:   isFullscreen?: boolean;
  29:   onToggleFullscreen?: (() => void) | undefined;
  30:   /** Video playerbar More button: open the DrPlay video menu (Slice 2). */
  31:   onOpenPlayerMenu?:
  32:     ((section: MenuSection, anchor: VideoMenuAnchor) => void) | undefined;
  33:   /** Right-click on the video area opens the same menu at the pointer. */
  34:   onOpenVideoMenuAt?: ((x: number, y: number) => void) | undefined;
  35:   /** Fullscreen chrome visibility, owned by App's useFullscreenChrome. */
  36:   chromeVisible?: boolean | undefined;
  37:   /** Player activity inside the video area reveals the chrome. */
  38:   onRevealChrome?: (() => void) | undefined;
  39:   /**
  40:    * "The pointer is resting on a chrome control" seam, owned by the same hook.
  41:    * Suspends the auto-hide so the control under the cursor stays clickable.
  42:    */
  43:   chromeHoverHandlers?: ChromeHoverHandlers | undefined;
  44:   /** The PiP window owns the native video surface (see NowPlayingView). */
  45:   isPipActive?: boolean;
  46: }
  47: 
  48: export function NowPlayingOverlay({
  49:   isOpen,
  50:   currentTrack,
  51:   isPlaying,
  52:   onTogglePlay,
  53:   onNextTrack,
  54:   onPrevTrack,
  55:   playMode,
  56:   onTogglePlayMode,
  57:   onBack,
  58:   token,
  59:   isShellLocked,
  60:   isFullscreen = false,
  61:   onToggleFullscreen,
  62:   onOpenPlayerMenu,
  63:   onOpenVideoMenuAt,
  64:   chromeVisible,
  65:   onRevealChrome,
  66:   chromeHoverHandlers,
  67:   isPipActive = false,
  68: }: NowPlayingOverlayProps) {
  69:   const shellRef = useRef<HTMLDivElement | null>(null);
  70:   const animRef = useRef<Animation | null>(null);
  71:   const didMountRef = useRef(false);
  72:   // Native video host gate: the host is only shown once the slide is at rest
  73:   // (open). During the slide the panel does not cover the viewport, so showing
  74:   // the host early would expose the globally-cleared/transparent page behind
  75:   // the moving panel. A close hides immediately: reset on the closing render.
  76:   const [openSettled, setOpenSettled] = useState(isOpen);
  77:   if (!isOpen && openSettled) setOpenSettled(false);
  78:   const motionReduced =
  79:     typeof window.matchMedia === "function" &&
  80:     window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  81:   const canAnimate =
  82:     typeof Element !== "undefined" &&
  83:     typeof Element.prototype.animate === "function";
  84:   const overlaySettled =
  85:     isOpen && (openSettled || motionReduced || !canAnimate);
  86: 
  87:   // Rail labels (hover tooltip, skip prompt) portal into this overlay, not into
  88:   // `document.body`. WHY: the overlay is a `z-[9999]` layer painting OVER the
  89:   // body, so a body-level label would be hidden behind it â€” while INSIDE the
  90:   // overlay the label still has to escape its own `overflow-hidden` /
  91:   // `overflow-y-auto` content wrappers, which a `position: fixed` portal
  92:   // achieves without leaving this stacking context. Held as STATE, not a ref:
  93:   // the host element only exists after the first commit, and a ref read during
  94:   // render would stay permanently `null` (the labels would fall back to the
  95:   // body and be buried).
  96:   const [labelHost, setLabelHost] = useState<HTMLDivElement | null>(null);
  97:   const attachShell = useCallback((element: HTMLDivElement | null) => {
  98:     shellRef.current = element;
  99:     setLabelHost(element);
 100:   }, []);
 101: 
 102:   // WAAPI on purpose: the CSS `transition-[translate]` entering transition
 103:   // proved unreliable in WebView2 â€” the class flip and the first paint could
 104:   // coalesce, so opening appeared instantly while closing animated. An
 105:   // explicit animation always runs, whatever the paint timing.
 106:   //
 107:   // ONE property: `translate` (Tailwind v4's `transition-transform` expands to
 108:   // transform/translate/scale/rotate and `transition-all` takes geometry too;
 109:   // animating anything else makes the video look resized under the page).
 110:   // 280ms, open ease-in-out (settles softly) / close ease-in (leaves
 111:   // accelerating â€” the panel is already off-screen when it lands).
 112:   // Reduced motion: no animation at all, the resting classes own both states.
 113:   //
 114:   // `useLayoutEffect` (not `useEffect`) so the animation is installed BEFORE
 115:   // the browser paints the class flip; otherwise the open frame would flash at
 116:   // its final position for one frame before the slide starts.
 117:   useInsertionEffect(() => {
 118:     // The initial state is already correct in the resting className â€” do not
 119:     // animate mounting (the ref is written here, in the effect, never during
 120:     // render: `react-hooks/refs`).
 121:     if (!didMountRef.current) {
 122:       didMountRef.current = true;
 123:       return;
 124:     }
 125: 
 126:     const el = shellRef.current;
 127:     if (!el) return;
 128:     if (typeof el.animate !== "function") return;
 129:     // jsdom does not implement matchMedia (same `typeof` guard as
 130:     // useResponsiveItems), so tests can stub it and the app never crashes.
 131:     if (
 132:       typeof window.matchMedia === "function" &&
 133:       window.matchMedia("(prefers-reduced-motion: reduce)").matches
 134:     ) {
 135:       return;
 136:     }
 137: 
 138:     // Continue from wherever the panel actually is mid-flight (rapid toggle);
 139:     // after the class flip the computed value is already the DESTINATION, so
 140:     // only a live animation is a trustworthy source. Otherwise the resting
 141:     // class of the OPPOSITE state is the start.
 142:     const inFlight = animRef.current;
 143:     const computedTranslate = inFlight ? getComputedStyle(el).translate : "";
 144:     const from =
 145:       inFlight && computedTranslate && computedTranslate !== "none"
 146:         ? computedTranslate
 147:         : isOpen
 148:           ? "0 100%"
 149:           : "0 0";
 150:     const to = isOpen ? "0 0" : "0 100%";
 151: 
 152:     inFlight?.oncancel?.(undefined as unknown as AnimationPlaybackEvent);
 153: 
 154:     const anim = el.animate([{ translate: from }, { translate: to }], {
 155:       duration: 280,
 156:       easing: isOpen
 157:         ? "cubic-bezier(0.4, 0, 0.2, 1)"
 158:         : "cubic-bezier(0.4, 0, 1, 1)",
 159:       fill: "both",
 160:     });
 161:     let finished = false;
 162:     const finish = (type: "transitionend" | "transitioncancel") => {
 163:       if (finished) return;
 164:       finished = true;
 165:       window.dispatchEvent(
 166:         new TransitionEvent(type, { propertyName: "translate", bubbles: true }),
 167:       );
 168:       anim.cancel();
 169:       if (animRef.current === anim) animRef.current = null;
 170:       // Only a completed OPEN slide unlocks the host. A cancelled animation
 171:       // (rapid toggle / unmount) or a finished close must not show it.
 172:       if (isOpen && type === "transitionend") setOpenSettled(true);
 173:     };
 174:     anim.onfinish = () => {
 175:       finish("transitionend");
 176:     };
 177:     anim.oncancel = () => {
 178:       finish("transitioncancel");
 179:     };
 180:     animRef.current = anim;
 181:     // VideoSurface tracks the native host rect off CSS transition events; the
 182:     // overlay now drives the slide through WAAPI, so mirror the lifecycle onto
 183:     // window events it already listens for. Dispatching after the animation is
 184:     // registered keeps the start frame from being missed.
 185:     window.dispatchEvent(
 186:       new TransitionEvent("transitionrun", {
 187:         propertyName: "translate",
 188:         bubbles: true,
 189:       }),
 190:     );
 191:   }, [isOpen]);
 192: 
 193:   useLayoutEffect(
 194:     () => () => {
 195:       animRef.current?.oncancel?.(
 196:         undefined as unknown as AnimationPlaybackEvent,
 197:       );
 198:       animRef.current = null;
 199:     },
 200:     [],
 201:   );
 202: 
 203:   return (
 204:     // drplay-host-clear (S4): redundant while NowPlayingView paints (it
 205:     // always covers this shell), but must not paint over the host rect â€”
 206:     // App.css drops it while the video host is visible.
 207:     //
 208:     // The resting classes are the end states (and the only fallback when the
 209:     // Web Animations API is unavailable or reduced motion is requested). No
 210:     // CSS transition classes: the slide is driven by the WAAPI effect above.
 211:     <div
 212:       ref={attachShell}
 213:       aria-hidden={!isOpen}
 214:       inert={!isOpen}
 215:       className={`drplay-host-clear fixed inset-0 z-[9999] bg-white dark:bg-[#121212] flex flex-col ${
 216:         isOpen ? "translate-y-0" : "translate-y-full pointer-events-none"
 217:       }`}
 218:     >
 219:       <SeekLabelHostContext.Provider
 220:         value={{ element: labelHost, enabled: isOpen }}
 221:       >
 222:         <NowPlayingView
 223:           currentTrack={currentTrack}
 224:           isPlaying={isPlaying}
 225:           isOverlaySettled={overlaySettled}
 226:           onTogglePlay={onTogglePlay}
 227:           onNextTrack={onNextTrack}
 228:           onPrevTrack={onPrevTrack}
 229:           playMode={playMode}
 230:           onTogglePlayMode={onTogglePlayMode}
 231:           onBack={onBack}
 232:           isOpen={isOpen}
 233:           token={token}
 234:           isShellLocked={isShellLocked}
 235:           isFullscreen={isFullscreen}
 236:           onToggleFullscreen={onToggleFullscreen}
 237:           onOpenPlayerMenu={onOpenPlayerMenu}
 238:           onOpenVideoMenuAt={onOpenVideoMenuAt}
 239:           chromeVisible={chromeVisible}
 240:           onRevealChrome={onRevealChrome}
 241:           chromeHoverHandlers={chromeHoverHandlers}
 242:           isPipActive={isPipActive}
 243:         />
 244:       </SeekLabelHostContext.Provider>
 245:     </div>
 246:   );
 247: }

================================================================
FILE: src/ui/NowPlaying/NowPlayingView.tsx (192 lines)
================================================================
   1: import type { CSSProperties } from "react";
   2: import type { PlayMode, Track } from "../../types";
   3: import { memo } from "react";
   4: 
   5: import type { MenuSection } from "../../player/menuModel";
   6: import type { VideoMenuAnchor } from "../../player/useVideoMenu";
   7: import type { ChromeHoverHandlers } from "../../player/useFullscreenChrome";
   8: import { NowPlayingEmptyState } from "./NowPlayingEmptyState";
   9: import { NowPlayingStage } from "./NowPlayingStage";
  10: import { useNowPlayingViewModel } from "./useNowPlayingViewModel";
  11: 
  12: interface NowPlayingViewProps {
  13:   currentTrack: Track | null;
  14:   isPlaying: boolean;
  15:   onTogglePlay: () => void;
  16:   onNextTrack: () => void;
  17:   onPrevTrack: () => void;
  18:   playMode: PlayMode;
  19:   onTogglePlayMode: () => void;
  20:   onBack: () => void;
  21:   isOpen: boolean;
  22:   /**
  23:    * The overlay's slide has finished and the panel is at rest. The native
  24:    * video host may only be shown then: while the 280ms slide runs the panel
  25:    * does not cover the viewport, and the global `drplay-host-visible` marker
  26:    * clears/hides the app shell, so an early host would show a bare/translucent
  27:    * frame with no shell behind the still-moving panel. Omitted (direct
  28:    * callers/tests) means "treat isOpen as already settled".
  29:    */
  30:   isOverlaySettled?: boolean | undefined;
  31:   token: string | null;
  32:   /** A full-screen modal covers the shell (login / folder selection). The
  33:    *  native video host must hide then: CSS cannot blur or clip native child
  34:    *  content, so the host would punch an unblurred hole through the modal. */
  35:   isShellLocked: boolean;
  36:   /**
  37:    * Player fullscreen. A REFINEMENT of this overlay, not a second surface: it
  38:    * is only ever true while `isOpen` (App opens the overlay when entering it),
  39:    * and it never changes what `shouldShowVideoHost` decides. Owned by App so
  40:    * the Escape handler (useNowPlayingShortcuts) can peel one layer at a time.
  41:    */
  42:   isFullscreen?: boolean;
  43:   /** Enter/leave fullscreen. Omitted => no toggle is offered.
  44:    *  Spelled `| undefined` rather than `?:` so a caller that has no handler
  45:    *  can pass `undefined` through under exactOptionalPropertyTypes. */
  46:   onToggleFullscreen?: (() => void) | undefined;
  47:   /**
  48:    * Open the DrPlay video menu (Slice 2) for `section`. The bar's More button
  49:    * passes the measured trigger anchor; the video area's right-click passes a
  50:    * pointer anchor through `onOpenVideoMenuAt`. Both reach the SAME renderer
  51:    * and the SAME menuModel tree â€” the anchor is the only difference.
  52:    * Optional so the view still renders without a menu owner; the bar's menu
  53:    * button is a safe no-op then.
  54:    */
  55:   onOpenPlayerMenu?:
  56:     ((section: MenuSection, anchor: VideoMenuAnchor) => void) | undefined;
  57:   /**
  58:    * Right-click on the video area opens the same menu at the pointer. Optional
  59:    * (the audio surface has no menu at all).
  60:    */
  61:   onOpenVideoMenuAt?: ((x: number, y: number) => void) | undefined;
  62:   /**
  63:    * Should the floating fullscreen bar be painted? Owned by
  64:    * useFullscreenChrome in App and threaded down unchanged; omitted (or false)
  65:    * outside fullscreen has no effect on the windowed layout, which is a plain
  66:    * in-flow row that is always visible.
  67:    */
  68:   chromeVisible?: boolean | undefined;
  69:   /**
  70:    * Player activity inside the video area (Slice 1/C): pointer movement or a
  71:    * click. Optional so the view renders without the chrome owner (the bar
  72:    * simply never auto-hides then).
  73:    */
  74:   onRevealChrome?: (() => void) | undefined;
  75:   /**
  76:    * "The pointer is resting on a chrome control" seam (bar root + collapse
  77:    * chevron). Suspends useFullscreenChrome's auto-hide so the control under the
  78:    * cursor is not faded out from under the click. Deliberately NOT on the video
  79:    * column: the picture is not a control.
  80:    */
  81:   chromeHoverHandlers?: ChromeHoverHandlers | undefined;
  82:   /**
  83:    * The PiP window currently OWNS the native video surface. This window then
  84:    * has nothing to measure or show: the picture lives in another window, and
  85:    * mounting a second `VideoSurface` here would toggle the global
  86:    * `html.drplay-host-visible` class (that component has no owner guard on the
  87:    * root class), which App.css turns into "hide the sidebar and the content
  88:    * area" â€” the shell would ghost out behind an overlay that is only a
  89:    * placeholder. So the view paints a black panel instead of the surface and
  90:    * never punches the host hole in its background layer.
  91:    */
  92:   isPipActive?: boolean;
  93: }
  94: 
  95: export const NowPlayingView = memo(function NowPlayingView({
  96:   currentTrack,
  97:   isPlaying,
  98:   onTogglePlay,
  99:   onNextTrack,
 100:   onPrevTrack,
 101:   playMode,
 102:   onTogglePlayMode,
 103:   onBack,
 104:   isOpen,
 105:   isOverlaySettled,
 106:   token,
 107:   isShellLocked,
 108:   isFullscreen = false,
 109:   onToggleFullscreen,
 110:   onOpenPlayerMenu,
 111:   onOpenVideoMenuAt,
 112:   chromeVisible = true,
 113:   onRevealChrome,
 114:   chromeHoverHandlers,
 115:   isPipActive = false,
 116: }: NowPlayingViewProps) {
 117:   // The native host only becomes visible once the overlay slide has settled;
 118:   // during the slide it stays hidden so the normal page background/shell can
 119:   // paint behind the panel instead of the global transparency clearing it.
 120:   const hostOpen = isOpen && (isOverlaySettled ?? true);
 121:   const vm = useNowPlayingViewModel({
 122:     currentTrack,
 123:     token,
 124:     isOpen: hostOpen,
 125:     isShellLocked,
 126:     isPipActive,
 127:     onTogglePlay,
 128:     onNextTrack,
 129:     onPrevTrack,
 130:   });
 131: 
 132:   if (!currentTrack) {
 133:     return <NowPlayingEmptyState onBack={onBack} />;
 134:   }
 135: 
 136:   // Fullscreen is offered for the VIDEO surface only: it exists to give the
 137:   // video the window's space. Enlarging the audio cover-art square is not the
 138:   // same affordance and is not asked for, so the toggle stays hidden there.
 139:   // The header copy of that toggle is gone (user decision): the floating bar
 140:   // carries its own, and `f` / Escape exist.
 141: 
 142:   // S4: the player background. VIDEO mode moves it off <main> onto the
 143:   // dedicated layer inside NowPlayingStage, which clips the native host rect
 144:   // out while the host is visible â€” the DComp video visual composites BELOW the
 145:   // webview (VIDEO-RENDER-ARCHITECTURE-ADR), so nothing in the page may paint
 146:   // over that rect. AUDIO mode keeps the paint inline on <main> exactly as
 147:   // before.
 148:   const playerBackgroundStyle: CSSProperties =
 149:     vm.bgPalette.length === 4
 150:       ? {
 151:           background: `
 152:           linear-gradient(to bottom, transparent 65%, var(--player-bg-fade) 100%),
 153:           radial-gradient(circle at 0% 0%, ${vm.bgPalette[0] ?? ""} 0%, transparent 75%),
 154:           radial-gradient(circle at 100% 0%, ${vm.bgPalette[1] ?? ""} 0%, transparent 75%),
 155:           radial-gradient(circle at 0% 100%, ${vm.bgPalette[2] ?? ""} 0%, transparent 75%),
 156:           radial-gradient(circle at 100% 100%, ${vm.bgPalette[3] ?? ""} 0%, transparent 75%),
 157:           var(--player-bg-solid)
 158:         `,
 159:         }
 160:       : {
 161:           background: vm.bgColor
 162:             ? `linear-gradient(to bottom, ${vm.bgColor} 0%, var(--player-bg-solid) 100%)`
 163:             : "var(--player-bg-solid)",
 164:         };
 165: 
 166:   return (
 167:     <NowPlayingStage
 168:       vm={vm}
 169:       currentTrack={currentTrack}
 170:       playback={{
 171:         isPlaying,
 172:         playMode,
 173:         onTogglePlayMode,
 174:         isOpen,
 175:       }}
 176:       chrome={{
 177:         isFullscreen,
 178:         chromeVisible,
 179:         onToggleFullscreen,
 180:         onRevealChrome,
 181:         chromeHoverHandlers,
 182:         onBack,
 183:       }}
 184:       menu={{
 185:         onOpenPlayerMenu,
 186:         onOpenVideoMenuAt,
 187:       }}
 188:       backgroundStyle={playerBackgroundStyle}
 189:       isPipActive={isPipActive}
 190:     />
 191:   );
 192: });

================================================================
FILE: src/ui/NowPlaying/components/VideoSurface.tsx (236 lines)
================================================================
   1: // @vitest-environment jsdom
   2: import { useEffect, useRef } from "react";
   3: import { LoaderCircle } from "lucide-react";
   4: import { useTranslation } from "react-i18next";
   5: import { getVideoHostOwner, setVideoHostVisible } from "../../../lib/videoHost";
   6: import { useVideoSurfaceGeometry } from "../hooks/useVideoSurfaceGeometry";
   7: 
   8: /** S4 (libmpv composition plumbing): marker class toggled on <html> exactly
   9:  *  while the native host is visible. The DComp video visual composites BELOW
  10:  *  the webview (VIDEO-RENDER-ARCHITECTURE-ADR), so every full-viewport layer
  11:  *  the page paints above it (html/body, app root, Now Playing overlay) must
  12:  *  drop its background then â€” the App.css rules key on this class. This
  13:  *  component is the only toggler because it owns host visibility. */
  14: const HOST_VISIBLE_ROOT_CLASS = "drplay-host-visible";
  15: 
  16: export const VIDEO_HOST_OWNER_CHANGED_EVENT = "drplay:video-host-owner-changed";
  17: 
  18: interface VideoSurfaceProps {
  19:   /** Which window owns the native surface. Defaults to "main". */
  20:   owner?: "main" | "pip";
  21:   /**
  22:    * Whether the native host should be SHOWN over this box. The surface itself
  23:    * stays mounted whenever a track is loaded so the geometry hook keeps
  24:    * tracking the box; only the host's visibility follows this flag.
  25:    */
  26:   active: boolean;
  27:   /**
  28:    * Player fullscreen (a refinement of the Now Playing overlay, never a second
  29:    * surface): drop the `min(560px, 60vh)` cap so the video takes the space the
  30:    * window actually has. The box keeps its `aspect-video`, so mpv still
  31:    * letterboxes inside it exactly as before â€” only the box grew.
  32:    */
  33:   fullscreen?: boolean;
  34:   /**
  35:    * Fill the parent's box instead of the fixed 16:9 ladder (D3 media-player
  36:    * layout): the Now Playing video mode owns a flexible area and puts its bar
  37:    * outside it, so the surface takes exactly that area â€” no `aspect-video`
  38:    * (spec Â§16), with square corners (rounded-none) in windowed and fullscreen
  39:    * alike. Default `false` keeps every existing class for other callers.
  40:    */
  41:   fill?: boolean;
  42:   /** Playback is running (paused is NOT loading â€” see the spinner condition). */
  43:   isPlaying?: boolean;
  44:   /** mpv's `paused-for-cache` is set (the engine buffering event). */
  45:   isBuffering?: boolean;
  46:   /** The pre-load intent window (track selected, stream not started yet). */
  47:   isDownloading?: boolean;
  48:   /** The current track failed; the app renders its error surface instead. */
  49:   hasError?: boolean;
  50:   /** mpv reported end-of-file for this track. */
  51:   isEnded?: boolean;
  52:   /**
  53:    * The render thread has presented at least one frame of THIS media load
  54:    * (`useVideoFirstFrame`). Until then the box paints solid opaque black over
  55:    * the video rect: the DComp visual composites BELOW the webview, so painting
  56:    * there is legal, and it is the only thing that can keep the (deliberately
  57:    * transparent) page behind an empty video rect from showing through.
  58:    */
  59:   hasFirstFrame?: boolean;
  60: }
  61: 
  62: /**
  63:  * The placeholder React measures so the native video host can be positioned
  64:  * over it (Slice 2 of VIDEO-EMBEDDING-ARCHITECTURE.md).
  65:  *
  66:  * It is deliberately NOT a <video> element: the pixels come from a Win32 child
  67:  * HWND that Rust positions underneath. Because a native child always paints
  68:  * ABOVE the WebView2 surface, nothing in React may overlap this box â€” which
  69:  * the Now Playing layout guarantees structurally (title / controls / seekbar
  70:  * all live BELOW it, as they already sat below the cover-art square).
  71:  *
  72:  * Layout reuses the cover-art container's design language verbatim (same
  73:  * sizing ladder, rounded-2xl, same shadow, overflow-hidden) with ONE change:
  74:  * `aspect-video` instead of `aspect-square`, because a 16:9 box is the natural
  75:  * media-player shape and 16:9 is what mpv renders. A square box would
  76:  * letterbox every video into a small centered strip. Letterboxing *inside* the
  77:  * box stays mpv's job â€” no CSS crop/zoom here.
  78:  */
  79: export function VideoSurface({
  80:   owner = "main",
  81:   active,
  82:   fullscreen = false,
  83:   fill = false,
  84:   isPlaying = false,
  85:   isBuffering = false,
  86:   isDownloading = false,
  87:   hasError = false,
  88:   isEnded = false,
  89:   hasFirstFrame = false,
  90: }: VideoSurfaceProps) {
  91:   const { t } = useTranslation();
  92:   const boxRef = useRef<HTMLDivElement | null>(null);
  93:   const { resendRect } = useVideoSurfaceGeometry(boxRef, { owner, active });
  94: 
  95:   // Visibility. Idempotent on the Rust side, and video -> video deliberately
  96:   // sends nothing here at all: `active` does not change, so there is no
  97:   // hide/show flicker and no re-acquire.
  98:   useEffect(() => {
  99:     if (owner !== getVideoHostOwner()) return;
 100:     setVideoHostVisible(active);
 101:   }, [active, owner]);
 102: 
 103:   useEffect(() => {
 104:     const onOwnerChanged = (): void => {
 105:       if (owner !== getVideoHostOwner()) return;
 106:       resendRect();
 107:       setVideoHostVisible(active);
 108:     };
 109:     window.addEventListener(VIDEO_HOST_OWNER_CHANGED_EVENT, onOwnerChanged);
 110:     return () => {
 111:       window.removeEventListener(
 112:         VIDEO_HOST_OWNER_CHANGED_EVENT,
 113:         onOwnerChanged,
 114:       );
 115:     };
 116:   }, [active, owner, resendRect]);
 117: 
 118:   // S4: mirror `active` onto <html> for the global transparency rules
 119:   // (App.css). Same single owner as the visibility call above, so the class
 120:   // can never disagree with what Rust has been told.
 121:   useEffect(() => {
 122:     const root = document.documentElement;
 123:     root.classList.toggle(HOST_VISIBLE_ROOT_CLASS, active);
 124:     return () => {
 125:       root.classList.remove(HOST_VISIBLE_ROOT_CLASS);
 126:     };
 127:   }, [active]);
 128: 
 129:   // Unmount is its OWN transition, not a change of `active`: switching to an
 130:   // audio track (or to no track) unmounts this surface while `active` was true,
 131:   // and a bare unmount would otherwise leave the host painted over the
 132:   // cover-art square. Hide exactly once, on the way out.
 133:   useEffect(() => {
 134:     return () => {
 135:       if (owner === getVideoHostOwner()) setVideoHostVisible(false);
 136:     };
 137:   }, [owner]);
 138: 
 139:   // The gradient + spinner is what the user sees between "video track
 140:   // selected" and mpv's first present, and it sits behind the HWND the moment
 141:   // that present lands. So the spinner must only be there while something is
 142:   // ACTUALLY loading â€” otherwise, whenever the host is hidden (overlay closed,
 143:   // error, ended) the user is left watching a spinner that means nothing.
 144:   //
 145:   // Three loading facts, all of them owned by the engine or by the intent:
 146:   //  * isDownloading â€” the pre-load intent window (track selected, the
 147:   //    stream has not started yet). The engine has nothing to say yet.
 148:   //  * isBuffering â€” the ENGINE's signal and the single source of truth for
 149:   //    "the engine is waiting": its startup loader (up from the loadfile
 150:   //    until the playback chain is confirmed) or a confirmed cache stall.
 151:   //    The engine guarantees it is never raised while the user paused (a
 152:   //    pause settles the tracker, and a later `paused-for-cache` push is
 153:   //    suppressed until the resume â€” see mpvAudio.ts), so a deliberately
 154:   //    paused video never shows a spinner.
 155:   //  * isPlaying && !hasFirstFrame â€” the video is selected and running, but
 156:   //    no frame of THIS load has been presented yet. The surface must keep
 157:   //    the spinner here: without it the user stares at an empty (transparent)
 158:   //    video rect with no sign that anything is happening.
 159:   // A failed or finished video is not loading, and neither is a paused one:
 160:   // the engine settles its buffering on a user pause, so both branches go
 161:   // false together.
 162:   const isLoading =
 163:     !hasError &&
 164:     !isEnded &&
 165:     (isDownloading || isBuffering || (isPlaying && !hasFirstFrame));
 166: 
 167:   // Fill mode (D3): the parent already owns the space, so the box follows it
 168:   // (`w-full h-full`) with square corners (rounded-none) â€” windowed and
 169:   // fullscreen alike. Default mode keeps the cover-art ladder verbatim, with
 170:   // `aspect-video` instead of `aspect-square`.
 171:   const sizeClasses = fill
 172:     ? "w-full h-full rounded-none"
 173:     : `${
 174:         fullscreen
 175:           ? "w-full max-w-full max-h-full"
 176:           : "w-[min(16rem,60vh)] md:w-[min(20rem,60vh)] lg:w-[min(480px,60vh)] xl:w-[min(560px,60vh)] max-w-full"
 177:       } aspect-video h-auto rounded-2xl shadow-[0_12px_30px_rgba(0,0,0,0.15)] dark:shadow-[0_20px_40px_rgba(0,0,0,0.4)]`;
 178: 
 179:   return (
 180:     // Measuring box. The rect synchroniser above is size-agnostic, so it
 181:     // re-sends the new rect on the same rAF-coalesced path as any other
 182:     // resize â€” fill mode only changes the class box.
 183:     //
 184:     // S4 + visual polish:
 185:     //  * host hidden, NO frame yet -> the old placeholder gradient (unchanged).
 186:     //  * host hidden, frame
 187:     //    presented                 -> paint NOTHING: the overlay is sliding
 188:     //                                 open/closed and the host is gate-hidden
 189:     //                                 until the slide settles; painting the
 190:     //                                 placeholder tint over the video rect
 191:     //                                 would show a coloured rectangle for the
 192:     //                                 whole transition instead of the player
 193:     //                                 background behind it.
 194:     //  * host visible, NO
 195:     //    frame yet                 -> solid opaque black. The DComp visual
 196:     //                                 composites BELOW the webview, so this
 197:     //                                 paint is legal and it is what hides the
 198:     //                                 transparent page (and any stale frame of
 199:     //                                 the previous item) behind an empty video
 200:     //                                 rect.
 201:     //  * host visible, frame
 202:     //    presented                 -> paint NOTHING; the DComp visual shows
 203:     //                                 through.
 204:     //
 205:     // No `transition-all` here: it cross-faded the black first-frame cover into
 206:     // the live picture over 700ms (the box looked like it faded in) and it also
 207:     // animated the box's own size on a fullscreen toggle, i.e. the "the video
 208:     // is resizing" artefact. The overlay's slide is the only motion of an
 209:     // open/close; the cover/picture swap is a single frame.
 210:     <div
 211:       ref={boxRef}
 212:       data-testid="video-surface"
 213:       className={`${sizeClasses} overflow-hidden ${
 214:         !active
 215:           ? hasFirstFrame
 216:             ? ""
 217:             : "bg-gradient-to-br from-brand-primary/10 to-[#34A853]/10"
 218:           : hasFirstFrame
 219:             ? ""
 220:             : "bg-black"
 221:       } flex items-center justify-center`}
 222:     >
 223:       {isLoading && (
 224:         <>
 225:           <span className="sr-only" role="status">
 226:             {t("loading")}
 227:           </span>
 228:           <LoaderCircle
 229:             aria-hidden="true"
 230:             className="w-10 h-10 animate-spin text-brand-text stroke-[1.5]"
 231:           />
 232:         </>
 233:       )}
 234:     </div>
 235:   );
 236: }

================================================================
FILE: src/ui/NowPlaying/components/videoHostHole.ts (33 lines)
================================================================
   1: /** S4: custom properties carrying the host rect (CSS px, relative to <main>)
   2:  *  that the player background layer clips its transparent hole with. Left
   3:  *  unset they resolve to the layer's 0/0 corner => zero-size hole => opaque,
   4:  *  which is the safe placeholder state before the first measurement. */
   5: const HOLE_VARS = [
   6:   "--drplay-hole-l",
   7:   "--drplay-hole-t",
   8:   "--drplay-hole-r",
   9:   "--drplay-hole-b",
  10: ] as const;
  11: 
  12: /** S4: publish the host rect for the background layer's clip hole. The
  13:  *  consumer is an absolutely-positioned child of <main>, so the coordinates
  14:  *  are made relative to that box â€” the overlay slide translates the whole
  15:  *  subtree, and a viewport-relative rect would drift by the slide offset
  16:  *  while a main-relative one stays exact. */
  17: export function publishHoleRect(box: HTMLElement, rect: DOMRect): void {
  18:   const main = box.closest("main");
  19:   if (!main) return;
  20:   const origin = main.getBoundingClientRect();
  21:   const left = Math.max(0, rect.left - origin.left);
  22:   const top = Math.max(0, rect.top - origin.top);
  23:   const style = document.documentElement.style;
  24:   style.setProperty(HOLE_VARS[0], `${String(left)}px`);
  25:   style.setProperty(HOLE_VARS[1], `${String(top)}px`);
  26:   style.setProperty(HOLE_VARS[2], `${String(left + rect.width)}px`);
  27:   style.setProperty(HOLE_VARS[3], `${String(top + rect.height)}px`);
  28: }
  29: 
  30: export function clearHoleRect(): void {
  31:   const style = document.documentElement.style;
  32:   for (const name of HOLE_VARS) style.removeProperty(name);
  33: }

================================================================
FILE: src/lib/videoHost.ts (246 lines)
================================================================
   1: /**
   2:  * React side of the native video host (VIDEO-EMBEDDING-ARCHITECTURE.md,
   3:  * Slice 2). The pixels come from a Win32 child HWND that Rust creates and
   4:  * positions; this module owns the three IPC calls plus the pure geometry /
   5:  * visibility decisions, so both the engine (ordering) and the surface
   6:  * (rect + visibility) share one source of truth.
   7:  *
   8:  * NOT a <video> element and never one: the HWND paints above the WebView2
   9:  * surface, so React cannot draw over it and must never overlap the rect.
  10:  */
  11: 
  12: import { invoke } from "@tauri-apps/api/core";
  13: import { captureError } from "../utils/errorLog";
  14: 
  15: export const VIDEO_HOST_COMMANDS = {
  16:   acquire: "video_host_acquire",
  17:   setRect: "video_host_set_rect",
  18:   setVisible: "video_host_set_visible",
  19:   firstFramePresented: "video_host_first_frame_presented",
  20: } as const;
  21: 
  22: const LOGGER_SOURCE = "videoHost";
  23: 
  24: /** Physical-pixel rect, relative to the Tauri window's CLIENT area. */
  25: export interface PhysicalRect {
  26:   x: number;
  27:   y: number;
  28:   w: number;
  29:   h: number;
  30: }
  31: 
  32: /** Shared acquire attempt. `null` = not started, so a failure can be retried;
  33:  *  a resolved handle memoizes for the whole session (Rust acquire is
  34:  *  idempotent, but one IPC per session is still one IPC less). */
  35: let acquireInFlight: Promise<number> | null = null;
  36: 
  37: /**
  38:  * Create-or-reuse the host HWND. MUST complete before the first `mpv_spawn`:
  39:  * mpv reads `--wid` only at spawn, so a spawn that wins the race renders into
  40:  * mpv's own top-level window for that whole engine session. The engine awaits
  41:  * this immediately before spawning (mpvAudio.startEngine); App also calls it on
  42:  * startup so the host exists even in a session that never plays video.
  43:  *
  44:  * Resolves 0 when the host is unavailable â€” a missing host degrades to mpv's
  45:  * own window (the pre-Slice-1 behavior), never to a thrown error that would
  46:  * take playback down with it.
  47:  */
  48: export function ensureVideoHostAcquired(): Promise<number> {
  49:   acquireInFlight ??= invoke<number>(VIDEO_HOST_COMMANDS.acquire)
  50:     .then((hwnd) => (typeof hwnd === "number" ? hwnd : 0))
  51:     .catch((e: unknown) => {
  52:       void captureError({
  53:         level: "warn",
  54:         source: LOGGER_SOURCE,
  55:         message: `acquire-failed: ${e instanceof Error ? e.message : String(e)}`,
  56:         kind: "video-host-acquire-failed",
  57:       });
  58:       return 0;
  59:     })
  60:     .then((hwnd) => {
  61:       // A 0 must not be memoized forever: the window may not have been ready.
  62:       if (hwnd === 0) acquireInFlight = null;
  63:       return hwnd;
  64:     });
  65:   return acquireInFlight;
  66: }
  67: 
  68: /** Move/resize the host. Fire-and-forget: a failed rect call must never break
  69:  *  a render, and Rust logs the real cause. */
  70: export function setVideoHostRect(rect: PhysicalRect): void {
  71:   void invoke(VIDEO_HOST_COMMANDS.setRect, {
  72:     x: rect.x,
  73:     y: rect.y,
  74:     w: rect.w,
  75:     h: rect.h,
  76:   }).catch((e: unknown) => {
  77:     void captureError({
  78:       level: "warn",
  79:       source: LOGGER_SOURCE,
  80:       message: `set-rect-failed: ${e instanceof Error ? e.message : String(e)}`,
  81:       kind: "video-host-set-rect-failed",
  82:     });
  83:   });
  84: }
  85: 
  86: /** Show/hide the host. Idempotent on the Rust side, so this is safe to send on
  87:  *  every transition. */
  88: export function setVideoHostVisible(visible: boolean): void {
  89:   void invoke(VIDEO_HOST_COMMANDS.setVisible, { visible }).catch(
  90:     (e: unknown) => {
  91:       void captureError({
  92:         level: "warn",
  93:         source: LOGGER_SOURCE,
  94:         message: `set-visible-failed: ${String(visible)} / ${e instanceof Error ? e.message : String(e)}`,
  95:         kind: "video-host-set-visible-failed",
  96:       });
  97:     },
  98:   );
  99: }
 100: 
 101: /**
 102:  * Pull complement to the one-shot `video-first-frame` event: has the render
 103:  * thread already handed a frame of the CURRENT media load to the composition
 104:  * surface? The event has no replay, so a listener that (re)registered after
 105:  * the emit â€” page reload while the engine kept playing, a warm-engine media
 106:  * switch â€” asks this instead and recovers the signal.
 107:  *
 108:  * Resolves false on any failure (legacy engine, no engine, IPC error): "no
 109:  * frame yet" is the safe answer, and the push event remains the fast path.
 110:  */
 111: export function firstFramePresented(): Promise<boolean> {
 112:   return invoke<boolean>(VIDEO_HOST_COMMANDS.firstFramePresented).catch(
 113:     (e: unknown) => {
 114:       void captureError({
 115:         level: "warn",
 116:         source: LOGGER_SOURCE,
 117:         message: `first-frame-pull-failed: ${e instanceof Error ? e.message : String(e)}`,
 118:         kind: "video-host-first-frame-pull-failed",
 119:       });
 120:       return false;
 121:     },
 122:   );
 123: }
 124: 
 125: /**
 126:  * CSS px (from getBoundingClientRect, viewport-relative) -> physical px
 127:  * (relative to the window's client area).
 128:  *
 129:  * The multiply by devicePixelRatio is exact for this app: tao puts the process
 130:  * in PER_MONITOR_AWARE_V2 mode, so GetClientRect returns PHYSICAL pixels with
 131:  * no DPI virtualization, and wry sizes the WebView2 child window to exactly
 132:  * that client rect at client origin (0,0) â€” see the report for the code
 133:  * evidence. So `physical = css * devicePixelRatio` with zero offset.
 134:  *
 135:  * Returns null for a collapsed box (minimized window, or a rect read before
 136:  * first layout): a zero/negative size is not a window, so it must never reach
 137:  * Rust.
 138:  */
 139: export function toPhysicalRect(
 140:   rect: { left: number; top: number; width: number; height: number },
 141:   devicePixelRatio: number,
 142: ): PhysicalRect | null {
 143:   if (
 144:     !Number.isFinite(devicePixelRatio) ||
 145:     devicePixelRatio <= 0 ||
 146:     !Number.isFinite(rect.left) ||
 147:     !Number.isFinite(rect.top) ||
 148:     !Number.isFinite(rect.width) ||
 149:     !Number.isFinite(rect.height)
 150:   ) {
 151:     return null;
 152:   }
 153:   const x = Math.round(rect.left * devicePixelRatio);
 154:   const y = Math.round(rect.top * devicePixelRatio);
 155:   const w = Math.round(rect.width * devicePixelRatio);
 156:   const h = Math.round(rect.height * devicePixelRatio);
 157:   if (w <= 0 || h <= 0) return null;
 158:   return { x, y, w, h };
 159: }
 160: 
 161: export function sameRect(a: PhysicalRect | null, b: PhysicalRect): boolean {
 162:   return a !== null && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
 163: }
 164: 
 165: export interface VideoHostVisibilityInput {
 166:   /** A track is loaded (nothing to show before the first one). */
 167:   hasTrack: boolean;
 168:   /** The loaded track is a VIDEO, per classifyMediaKind. */
 169:   isVideo: boolean;
 170:   /** The Now Playing overlay is open â€” video lives in that surface only. */
 171:   isOpen: boolean;
 172:   /** A full-screen modal covers the shell (login / folder selection). */
 173:   isShellLocked: boolean;
 174:   /** The current track errored. */
 175:   hasError: boolean;
 176:   /** mpv reported end-of-file for the current track. */
 177:   hasEnded: boolean;
 178: }
 179: 
 180: /**
 181:  * The whole show/hide rule in one predicate â€” the SINGLE owner of host
 182:  * visibility. Fullscreen is deliberately NOT a term here: it is a refinement
 183:  * of the overlay, not a second surface, so it cannot change this decision.
 184:  *
 185:  * `hasError` hides the host deliberately: native child content cannot be
 186:  * covered by CSS, so ErrorToast and the retry affordance would be painted
 187:  * OVER by the host. Hiding is the only way to keep the error surface readable.
 188:  *
 189:  * `hasEnded` hides it for the same class of reason (the visible surface must
 190:  * stay truthful), plus one more: after end-file there is no live frame, so
 191:  * leaving the host up freezes the last frame on screen and it looks like it is
 192:  * still playing while the queue advances underneath it.
 193:  *
 194:  * The Media Information dialog is deliberately NOT a term. It is a React
 195:  * overlay (fixed inset-0, z-[10000]) and the DComp video composites BELOW the
 196:  * webview, so the dialog simply draws on top of a still-rendering video. The
 197:  * old hide-during-dialog term belonged to the native-child era (CSS could not
 198:  * cover a native child HWND) and was removed with it.
 199:  */
 200: export type VideoHostOwner = "main" | "pip";
 201: 
 202: let videoHostOwner: VideoHostOwner = "main";
 203: 
 204: export function setVideoHostOwner(owner: VideoHostOwner): void {
 205:   videoHostOwner = owner;
 206: }
 207: 
 208: export function getVideoHostOwner(): VideoHostOwner {
 209:   return videoHostOwner;
 210: }
 211: 
 212: /**
 213:  * Whether the native presentation pipeline is KNOWN to work.
 214:  *
 215:  * Deliberately NOT folded into `videoHostOwner`: the owner is the last
 216:  * CONFIRMED owner of the surface, while this says whether a pipeline to that
 217:  * owner is known to exist. The two can disagree on purpose â€” a retarget can
 218:  * fail after tearing the old pipeline down (`detached`), leaving the owner
 219:  * unchanged while the picture is gone; and a hand-off that never answered
 220:  * (`unresolved`) tells us nothing about either. Collapsing them into one value
 221:  * would make "who owns it" lie whenever the answer is "nobody knows".
 222:  */
 223: export type VideoPresentationStatus = "healthy" | "detached" | "unresolved";
 224: 
 225: let videoPresentationStatus: VideoPresentationStatus = "healthy";
 226: 
 227: export function setVideoPresentationStatus(
 228:   status: VideoPresentationStatus,
 229: ): void {
 230:   videoPresentationStatus = status;
 231: }
 232: 
 233: export function getVideoPresentationStatus(): VideoPresentationStatus {
 234:   return videoPresentationStatus;
 235: }
 236: 
 237: export function shouldShowVideoHost(input: VideoHostVisibilityInput): boolean {
 238:   return (
 239:     input.hasTrack &&
 240:     input.isVideo &&
 241:     input.isOpen &&
 242:     !input.isShellLocked &&
 243:     !input.hasError &&
 244:     !input.hasEnded
 245:   );
 246: }

================================================================
FILE: src/lib/pipWindow.ts (29 lines)
================================================================
   1: export {
   2:   closePipWindow,
   3:   isPipWindowOpen,
   4:   notifyPipReady,
   5:   openPipWindow,
   6:   openPipWindowAndWaitReady,
   7:   teardownPipForReload,
   8: } from "./pipWindow/lifecycle";
   9: export { releasePipWindow, requestPipOwner } from "./pipWindow/ownership";
  10: export {
  11:   handoffSurfaceToMain,
  12:   handoffSurfaceToPip,
  13: } from "./pipWindow/retarget";
  14: export type {
  15:   PipHandoffResult,
  16:   PipRetargetOutcome,
  17: } from "./pipWindow/retarget";
  18: export { PIP_EVENTS, PIP_WINDOW_LABEL } from "./pipWindow/shared";
  19: export type {
  20:   BufferedRangePayload,
  21:   PipActionEvent,
  22:   PipActionName,
  23:   PipChapter,
  24:   PipOwner,
  25:   PipSkipPrompt,
  26:   PipSkipSegment,
  27:   PipStatePayload,
  28:   PipWindowOptions,
  29: } from "./pipWindow/shared";

================================================================
FILE: src/ui/PipWindowView.tsx (421 lines)
================================================================
   1: import { useEffect, useMemo } from "react";
   2: import { useTranslation } from "react-i18next";
   3: import type {
   4:   PipChapter,
   5:   PipSkipPrompt,
   6:   PipSkipSegment,
   7: } from "../lib/pipWindow";
   8: import {
   9:   SKIP_CATEGORIES,
  10:   type ActiveSkipSegment,
  11:   type SkipCategory,
  12: } from "../utils/skipSegments/types";
  13: import { CHAPTER_KINDS } from "../utils/chapters/types";
  14: import type { ChapterKind, ClassifiedChapter } from "../utils/chapters/types";
  15: import { VideoSurface } from "./NowPlaying/components/VideoSurface";
  16: import { useVideoFirstFrame } from "../player/useVideoFirstFrame";
  17: import { PipControls } from "./PipWindow/PipControls";
  18: import { safeTime, safeVolume } from "./PipWindow/pipWindowSizing";
  19: import { usePipDragCursor } from "./PipWindow/usePipDragCursor";
  20: import {
  21:   setPipSkipPromptPresent,
  22:   usePipAspectLock,
  23:   usePipChromeAutoHide,
  24:   usePipWindowBridge,
  25: } from "./PipWindow/usePipViewLifecycle";
  26: 
  27: /**
  28:  * Narrow a wire string back to the `SkipCategory` union WITHOUT a cast: the
  29:  * PiP window only ever receives a category that main already validated, but a
  30:  * stale/newer publisher could still send something unknown, and an unknown
  31:  * category would index `SKIP_CATEGORY_STYLE` with `undefined` (a crash during
  32:  * render). Landing on "other" keeps the band paintable with the neutral colour.
  33:  */
  34: function toSkipCategory(value: string): SkipCategory {
  35:   return SKIP_CATEGORIES.find((category) => category === value) ?? "other";
  36: }
  37: 
  38: /**
  39:  * Rebuild the `ActiveSkipSegment` shape `SeekRail` paints, from the flattened
  40:  * wire payload.
  41:  *
  42:  * WHY placeholder fields are acceptable: the rail reads ONLY `id`, `start`,
  43:  * `end`, `category` and `label` â€” it converts them to percentages and picks a
  44:  * colour class. `scope`/`enabled`/timestamps are persistence bookkeeping that
  45:  * never reaches a rendered pixel, and the PiP window has no persistence to
  46:  * consult anyway. `source: "file"` is the same kind of placeholder: it exists so
  47:  * the type is satisfied, and nothing in this window branches on it. Sending
  48:  * those fields over IPC would be wire weight with no consumer.
  49:  */
  50: function toRailSegment(segment: PipSkipSegment): ActiveSkipSegment {
  51:   return {
  52:     id: segment.id,
  53:     scope: { kind: "file", trackId: "" },
  54:     start: segment.start,
  55:     end: segment.end,
  56:     category: toSkipCategory(segment.category),
  57:     enabled: true,
  58:     createdAt: 0,
  59:     updatedAt: 0,
  60:     source: "file",
  61:   };
  62: }
  63: 
  64: function toRailSegments(
  65:   segments: readonly PipSkipSegment[] | undefined,
  66: ): ActiveSkipSegment[] | undefined {
  67:   if (segments === undefined) return undefined;
  68:   return segments.map(toRailSegment);
  69: }
  70: 
  71: /**
  72:  * Narrow a wire `kind` back to the `ChapterKind` union WITHOUT a cast, or
  73:  * `null` when the chapter is main content (or the string is one this build does
  74:  * not know).
  75:  *
  76:  * An UNKNOWN kind has to become `null`, not a guess: the rail paints from
  77:  * `SKIP_CATEGORY_STYLE[kind].bar`, so an unrecognised value would index a
  78:  * missing entry and crash the render â€” whereas `null` is the safe, meaningful
  79:  * answer ("name it, never paint it"), which is exactly what an unrecognised
  80:  * classification deserves.
  81:  *
  82:  * `"other"` is excluded by the `ChapterKind` union (a chapter classifier may not
  83:  * emit the hand-drawn catch-all), so it narrows to `null` here too.
  84:  */
  85: function toChapterKind(value: string | null): ChapterKind | null {
  86:   if (value === null) return null;
  87:   return CHAPTER_KINDS.find((kind) => kind === value) ?? null;
  88: }
  89: 
  90: /**
  91:  * Rebuild the `ClassifiedChapter` shape the shared rail + hover machine paint
  92:  * from the flattened wire payload.
  93:  *
  94:  * WHY the placeholders are acceptable (same reasoning as `toRailSegment`): the
  95:  * rail reads ONLY `start`, `end`, `kind` and `title` â€” it converts times to
  96:  * percentages, picks a colour class and writes the title into the tooltip.
  97:  * `duration`/`score`/`reason` are classification inputs and evidence that exist
  98:  * only in the main window: the PiP document has no classifier to re-run, and
  99:  * nothing rendered here branches on them. Sending them would be wire weight with
 100:  * no consumer.
 101:  */
 102: function toRailChapter(chapter: PipChapter): ClassifiedChapter {
 103:   return {
 104:     title: chapter.title,
 105:     start: chapter.start,
 106:     end: chapter.end,
 107:     duration: 0,
 108:     kind: toChapterKind(chapter.kind),
 109:     score: 0,
 110:     reason: "pip-state",
 111:   };
 112: }
 113: 
 114: function toRailChapters(
 115:   chapters: readonly PipChapter[] | undefined,
 116: ): ClassifiedChapter[] | undefined {
 117:   if (chapters === undefined) return undefined;
 118:   return chapters.map(toRailChapter);
 119: }
 120: 
 121: function toRailPrompt(
 122:   prompt: PipSkipPrompt | null | undefined,
 123: ): ActiveSkipSegment | null {
 124:   if (prompt === null || prompt === undefined) return null;
 125:   return {
 126:     ...toRailSegment({
 127:       id: prompt.id,
 128:       start: prompt.start,
 129:       end: prompt.end,
 130:       category: prompt.category,
 131:     }),
 132:     label: prompt.label,
 133:   };
 134: }
 135: 
 136: export function PipWindowView() {
 137:   const { t } = useTranslation();
 138:   // Order matters: the chrome hook installs the CAPTURE-phase key block, and
 139:   // the bridge installs the bubble-phase Ctrl+P listener. React runs effects in
 140:   // declaration order, so keeping this call first preserves "block first, then
 141:   // the one exception".
 142:   const {
 143:     rootRef,
 144:     controlsVisible,
 145:     compact,
 146:     revealControls,
 147:     scheduleHide,
 148:     cancelHide,
 149:   } = usePipChromeAutoHide();
 150:   // Declared AFTER the chrome hook on purpose: that one owns the ordering
 151:   // comment above. This hook only tracks "a native move is in progress", which
 152:   // the cursor needs in both nodes (bar = when the press is on it, root = for
 153:   // the whole gesture).
 154:   const { isDragging: dragActive, handlePointerDown: handleDragPointerDown } =
 155:     usePipDragCursor();
 156:   const {
 157:     state,
 158:     playhead,
 159:     ownerActive,
 160:     surfaceGeneration,
 161:     sendAction,
 162:     patchCurrentTime,
 163:     patchVolume,
 164:     toggleMute,
 165:   } = usePipWindowBridge();
 166: 
 167:   const hasTrack = state.hasTrack === true;
 168:   const isVideo = state.isVideo === true;
 169:   const hasError = state.hasError === true;
 170:   const hasEnded = state.hasEnded === true;
 171:   const isPlaying = state.isPlaying === true;
 172:   const isBuffering = state.isBuffering === true;
 173:   const isMuted = state.isMuted === true;
 174:   const isDownloading = state.isDownloading === true;
 175:   const volume = safeVolume(state.volume);
 176:   // NO `currentTime` here: the playhead is not React state (see `PipPlayhead`).
 177:   // It reaches the two leaves that display it through the channel, so a publish
 178:   // that only moves the position does not re-render this view.
 179:   const duration = safeTime(state.duration);
 180: 
 181:   // Trigger key for the aspect apply. `state.trackId` is the STABLE identity of
 182:   // the loaded media (`Track.id`), so two item-switches that happen to share a
 183:   // title and a duration are still distinguishable â€” title+duration alone
 184:   // silently skipped the re-apply for those and left the previous ratio locked
 185:   // on a differently-shaped video. Time/buffering/volume/play-state updates do
 186:   // not touch `trackId`, so the key stays identical while the same item plays
 187:   // and no re-apply is triggered by ordinary playback traffic. The two gates
 188:   // stay in the key because the apply is meaningful only for a loaded video.
 189:   const aspectKey = [
 190:     String(hasTrack),
 191:     String(isVideo),
 192:     state.trackId ?? "",
 193:     (state.title ?? "").trim(),
 194:     String(duration),
 195:   ].join("|");
 196: 
 197:   usePipAspectLock({ hasTrack, isVideo, aspectKey });
 198: 
 199:   // Real first-frame readiness for the current PiP media load: the existing
 200:   // push/pull hook listens for the render thread's `video-first-frame`
 201:   // broadcast (Tauri `emit` reaches this WebviewWindow too) and pulls the
 202:   // current load's state on mount, so a PiP opened after the first frame shows
 203:   // immediately. Keyed on `trackId#loadAttempt` like the main window's
 204:   // `trackId#attempt`: no key until the engine reports the current load's
 205:   // attempt, which keeps a pull from answering with the previous load's frame.
 206:   const loadAttempt =
 207:     typeof state.loadAttempt === "number" ? state.loadAttempt : null;
 208:   const firstFrameKey =
 209:     hasTrack &&
 210:     isVideo &&
 211:     state.trackId !== null &&
 212:     state.trackId !== undefined &&
 213:     loadAttempt !== null
 214:       ? `${state.trackId}#${String(loadAttempt)}`
 215:       : null;
 216:   const hasFirstFrame = useVideoFirstFrame(firstFrameKey);
 217: 
 218:   // Buffered segments travel as plain data (see BufferedRangePayload); a
 219:   // missing field on an older publish degrades to "no buffer drawn" instead of
 220:   // crashing the render.
 221:   const buffered = state.buffered ?? [];
 222:   // Chapters reach the rail through a memo keyed on the WIRE array. That
 223:   // identity is meaningful within one document render pass, but it is NOT a
 224:   // cross-process signal: `pip-state` is structured-cloned, so every publish
 225:   // arrives as a fresh array even when the chapters are identical. The
 226:   // publisher's own reuse therefore bounds what leaves main; here the memo only
 227:   // avoids rebuilding on unrelated local re-renders (hover, drag, volume, the
 228:   // bridge's own time patch), which is the traffic that actually re-renders
 229:   // this view between publishes.
 230:   const wireChapters = state.chapters;
 231:   const railChapters = useMemo(
 232:     () => toRailChapters(wireChapters),
 233:     [wireChapters],
 234:   );
 235:   const videoActive = hasTrack && isVideo && !hasError && !hasEnded;
 236:   const hostActive = ownerActive && videoActive;
 237:   const displayTitle =
 238:     (state.title ?? "").trim() || t("player.picture_in_picture");
 239: 
 240:   // Optimistic local echo: the main window answers a seek with a fresh
 241:   // pip-state, but that round-trip (and the engine's own timeupdate) can land
 242:   // 250ms+ later, so waiting for it would leave the bar frozen where the user
 243:   // released. Patch the local copy so the next render already shows the target
 244:   // and the real payload only has to confirm it.
 245:   const handleSeek = (time: number): void => {
 246:     if (!Number.isFinite(time) || hasEnded || hasError) return;
 247:     patchCurrentTime(time);
 248:     sendAction("seek", time);
 249:   };
 250: 
 251:   const handleVolumeChange = (value: number): void => {
 252:     if (!Number.isFinite(value)) return;
 253:     const nextVolume = Math.min(1, Math.max(0, value));
 254:     patchVolume(nextVolume);
 255:     sendAction("setVolume", nextVolume);
 256:   };
 257: 
 258:   const handleToggleMute = (): void => {
 259:     toggleMute();
 260:     sendAction("toggleMute");
 261:   };
 262: 
 263:   // The capture-phase blocker in `usePipChromeAutoHide` swallows every key, so
 264:   // Enter has to be exempted for the prompt to be usable by keyboard â€” and that
 265:   // exemption is keyed on this module flag. Written from an effect (not during
 266:   // render) so a publish that never commits cannot leave a stale "present".
 267:   const skipPromptPresent =
 268:     state.skipPrompt !== null && state.skipPrompt !== undefined;
 269:   useEffect(() => {
 270:     setPipSkipPromptPresent(skipPromptPresent);
 271:     // Nothing may outlive the window: an unmount must clear the flag, or a
 272:     // re-opened PiP window would start with Enter already let through.
 273:     return () => {
 274:       setPipSkipPromptPresent(false);
 275:     };
 276:   }, [skipPromptPresent]);
 277: 
 278:   // Enter is the key the pill advertises (`skip_segments.prompt.key`), and the
 279:   // main window publishes it as the same command. Bubble phase, like the Ctrl+P
 280:   // handler, because the capture blocker above must see the event first (it
 281:   // lets this one through only while a prompt exists). `event.repeat` is
 282:   // ignored: holding Enter would otherwise skip, get a fresh prompt and skip
 283:   // again in a loop.
 284:   useEffect(() => {
 285:     const handleSkipKey = (event: KeyboardEvent): void => {
 286:       if (event.key !== "Enter" || event.repeat) return;
 287:       if (!skipPromptPresent) return;
 288:       event.preventDefault();
 289:       sendAction("skipSegment");
 290:     };
 291:     window.addEventListener("keydown", handleSkipKey);
 292:     return () => {
 293:       window.removeEventListener("keydown", handleSkipKey);
 294:     };
 295:   }, [skipPromptPresent, sendAction]);
 296: 
 297:   const skipRail = {
 298:     segments: toRailSegments(state.skipSegments),
 299:     chapters: railChapters,
 300:     activePrompt: toRailPrompt(state.skipPrompt),
 301:     onSkipPrompt: () => {
 302:       sendAction("skipSegment");
 303:     },
 304:     onDismissPrompt: () => {
 305:       sendAction("dismissSkip");
 306:     },
 307:     // Read as "not explicitly false" so an older/partial publish â€” which
 308:     // carries no `canSkip` â€” keeps painting instead of silently losing the pill.
 309:     canPrompt: state.canSkip !== false,
 310:   };
 311: 
 312:   return (
 313:     <div
 314:       ref={rootRef}
 315:       role="presentation"
 316:       onPointerMove={revealControls}
 317:       onPointerDown={revealControls}
 318:       onPointerEnter={revealControls}
 319:       onFocusCapture={revealControls}
 320:       onKeyDown={revealControls}
 321:       className={`drplay-host-clear relative h-screen w-screen select-none overflow-hidden bg-black text-white ${
 322:         // `grabbing` on the ROOT is what survives the pointer leaving the bar:
 323:         // the native move loop takes it out to the window frame, where only this
 324:         // class is read. Idle + hidden chrome keeps its exact `cursor-none`.
 325:         dragActive ? "cursor-grabbing" : controlsVisible ? "" : "cursor-none"
 326:       }`}
 327:     >
 328:       <div className="absolute inset-0">
 329:         <VideoSurface
 330:           key={surfaceGeneration}
 331:           owner="pip"
 332:           active={hostActive}
 333:           fill
 334:           hasFirstFrame={hasFirstFrame}
 335:           isPlaying={isPlaying}
 336:           isBuffering={isBuffering}
 337:           hasError={hasError}
 338:           isEnded={hasEnded}
 339:         />
 340:       </div>
 341: 
 342:       {/* Opaque black cover for the (deliberately transparent) PiP page while
 343:           this window is not showing a live video host. The DComp video
 344:           composites BELOW the webview. Once the host is ours and the media is
 345:           live, `VideoSurface` paints its own black first-frame cover until the
 346:           real `hasFirstFrame` (push/pull state for THIS load) turns true; that
 347:           is what covers a video->video switch while `hostActive` stays true.
 348:           This layer is removed exactly when the host is really ours and active
 349:           (`hostActive`) and must never stay over a live video. */}
 350:       {!hostActive && (
 351:         <div
 352:           className="absolute inset-0 z-[1] bg-black"
 353:           data-testid="pip-cover"
 354:           aria-hidden="true"
 355:         />
 356:       )}
 357: 
 358:       <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-4 text-center">
 359:         {hasError && (
 360:           <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
 361:             {t("player.pip.playback_error")}
 362:           </p>
 363:         )}
 364:         {!hasError && hasEnded && (
 365:           <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
 366:             {t("player.pip.video_ended")}
 367:           </p>
 368:         )}
 369:         {!hasError && !hasEnded && !hasTrack && (
 370:           <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
 371:             {t("player.no_track")}
 372:           </p>
 373:         )}
 374:         {!hasError && !hasEnded && hasTrack && !isVideo && (
 375:           <p className="max-w-xs rounded-lg bg-black/70 px-3 py-2 text-sm text-white/90">
 376:             {t("player.pip.no_video")}
 377:           </p>
 378:         )}
 379:       </div>
 380: 
 381:       {/* Always-present drag strip: the top bar below hides with the
 382:           controls, so without this the window could not be moved once the
 383:           auto-hide timer fires. It is 12px tall, transparent, and sits under
 384:           the controls overlay (z-10 < z-20) so it never covers the bar or its
 385:           buttons. Resizing is fully native (shadow:false in pipWindow.ts), so
 386:           no JS resize zones are needed here. */}
 387:       <div
 388:         className="absolute inset-x-0 top-0 z-10 h-3"
 389:         data-tauri-drag-region
 390:         aria-hidden="true"
 391:       />
 392: 
 393:       <PipControls
 394:         compact={compact}
 395:         controlsVisible={controlsVisible}
 396:         media={{
 397:           title: displayTitle,
 398:           hasTrack,
 399:           hasError,
 400:           hasEnded,
 401:           isPlaying,
 402:           isBuffering,
 403:           isDownloading,
 404:         }}
 405:         timeline={{ playhead, duration, buffered }}
 406:         volume={{ value: volume, isMuted }}
 407:         drag={{
 408:           isDragging: dragActive,
 409:           onHandlePointerDown: handleDragPointerDown,
 410:         }}
 411:         skip={skipRail}
 412:         onAction={sendAction}
 413:         onSeek={handleSeek}
 414:         onVolumeChange={handleVolumeChange}
 415:         onToggleMute={handleToggleMute}
 416:         onChromeEnter={cancelHide}
 417:         onChromeLeave={scheduleHide}
 418:       />
 419:     </div>
 420:   );
 421: }

================================================================
FILE: src/ui/PipWindow/usePipViewLifecycle.ts (16 lines)
================================================================
   1: /**
   2:  * Re-export barrel for the PiP view lifecycle hooks. The implementation lives
   3:  * in `./usePipChromeAutoHide`, `./usePipWindowBridge`, `./usePipAspectLock`,
   4:  * `./pipSkipKeys` and `./pipWireCompare`; add code there, not here.
   5:  */
   6: export {
   7:   setPipSkipPromptPresent,
   8:   shouldPassPipSkipEnterKey,
   9: } from "./pipSkipKeys";
  10: export {
  11:   type PipChromeAutoHide,
  12:   usePipChromeAutoHide,
  13: } from "./usePipChromeAutoHide";
  14: export { type PipWindowBridge, usePipWindowBridge } from "./usePipWindowBridge";
  15: export type { PipViewState } from "./pipWireCompare";
  16: export { type PipAspectLockInput, usePipAspectLock } from "./usePipAspectLock";

================================================================
FILE: src/ui/PipWindow/usePipWindowBridge.ts (346 lines)
================================================================
   1: import { useCallback, useEffect, useRef, useState } from "react";
   2: import { invoke } from "@tauri-apps/api/core";
   3: import { listen, type UnlistenFn } from "@tauri-apps/api/event";
   4: import { getCurrentWindow } from "@tauri-apps/api/window";
   5: import { setVideoHostOwner } from "../../lib/videoHost";
   6: import {
   7:   notifyPipReady,
   8:   PIP_EVENTS,
   9:   type PipActionName,
  10:   type PipOwner,
  11:   type PipStatePayload,
  12: } from "../../lib/pipWindow";
  13: import { createPipPlayhead, type PipPlayhead } from "./pipPlayhead";
  14: import { VIDEO_HOST_OWNER_CHANGED_EVENT } from "../NowPlaying/components/VideoSurface";
  15: import { logPipViewFailure } from "./pipWindowLog";
  16: import { isPipToggleChord } from "./pipSkipKeys";
  17: import { publishedStateIsUnchanged, type PipViewState } from "./pipWireCompare";
  18: 
  19: const MAIN_WINDOW_LABEL = "main";
  20: /** If main never answers a close request (crashed/hung/reloaded), the PiP
  21:  *  window must still be able to close itself after this bounded wait. */
  22: const CLOSE_FALLBACK_MS = 4_000;
  23: 
  24: interface PipOwnerEvent {
  25:   owner?: PipOwner;
  26: }
  27: 
  28: export interface PipWindowBridge {
  29:   /**
  30:    * Everything a `pip-state` publish carries EXCEPT the playhead.
  31:    *
  32:    * `currentTime` is deliberately absent: it is the only field that moves on
  33:    * every publish (~4/s), and keeping it here allocated a new state object and
  34:    * re-rendered the whole window four times a second for one number. It travels
  35:    * on `playhead` instead. Every other field is compared by VALUE before it is
  36:    * applied, so a publish that changes nothing visible does not re-render
  37:    * either.
  38:    */
  39:   state: PipViewState;
  40:   /**
  41:    * The playhead channel: the published position, delivered without a render.
  42:    *
  43:    * Consumers are the two leaves that actually SHOW the position (the seek
  44:    * bar's fill/buffer/aria and the clock's text), and they write the DOM
  45:    * directly â€” the same shape the main window's `SeekBar` uses for
  46:    * `timeupdate`.
  47:    */
  48:   playhead: PipPlayhead;
  49:   /** True while THIS window owns the native video surface. */
  50:   ownerActive: boolean;
  51:   /** Bumped by `refreshSurface`: used as the `VideoSurface` key so a rebuild
  52:    *  gets a fresh element instead of mutating the existing one. */
  53:   surfaceGeneration: number;
  54:   /** Emits a `pip-action` to main. The payload key is ALWAYS present (even
  55:    *  `undefined`): the receiving contract destructures it. */
  56:   sendAction: (action: PipActionName, payload?: unknown) => void;
  57:   /** Optimistic local echo for a seek, so the bar does not freeze while the
  58:    *  round-trip is in flight. Publishes on the playhead channel: no render. */
  59:   patchCurrentTime: (time: number) => void;
  60:   /** Optimistic local echo for a volume drag; clearing mute at any level > 0
  61:    *  matches what the engine does on its side. */
  62:   patchVolume: (volume: number) => void;
  63:   toggleMute: () => void;
  64: }
  65: 
  66: /**
  67:  * Owns the IPC bridge with the main window: the published `pip-state`, the
  68:  * surface-owner handshake, the ready/refresh signals and the close protocol.
  69:  *
  70:  * Self-contained on purpose â€” it owns its own state instead of taking setters,
  71:  * so the effect below depends only on stable callbacks. That matters: every
  72:  * `pip-state` publish re-renders the view several times a second, and a
  73:  * dependency on that state would tear down and re-register all five listeners
  74:  * (and the close handler) at that rate, which is both a leak and a correctness
  75:  * hazard for the owner handshake.
  76:  *
  77:  * ## Why the publish does not always re-render (the churn fix)
  78:  *
  79:  * Two changes, each pulling its own weight:
  80:  * 1. the playhead is NOT React state (see `PipPlayhead`): it is the one field
  81:  *    that always changes, and the two leaves that display it write the DOM
  82:  *    instead of re-rendering four times a second;
  83:  * 2. what remains is applied only when it actually differs, field by field, so
  84:  *    a publish whose visible content is identical returns the SAME state object
  85:  *    and React bails out of the render entirely.
  86:  *
  87:  * Neither alone is enough. (1) without (2) still re-renders because the merged
  88:  * object is new every publish; (2) without (1) never bails out while playing
  89:  * because `currentTime` really did move.
  90:  */
  91: export function usePipWindowBridge(): PipWindowBridge {
  92:   const [state, setState] = useState<PipViewState>({});
  93:   // The playhead channel is created ONCE per mount and never replaced: the
  94:   // publisher's identity has to outlive every publish, or the leaves would
  95:   // unsubscribe/resubscribe at publish rate. `useState`'s lazy initializer is
  96:   // the idiomatic way to own a stable non-render instance.
  97:   const [playhead] = useState(createPipPlayhead);
  98:   const [ownerActive, setOwnerActive] = useState(false);
  99:   const [surfaceGeneration, setSurfaceGeneration] = useState(0);
 100:   const allowCloseRef = useRef(false);
 101:   const pipActiveRef = useRef(false);
 102:   const closeFallbackTimerRef = useRef<number | null>(null);
 103: 
 104:   const clearCloseFallback = useCallback(() => {
 105:     if (closeFallbackTimerRef.current !== null) {
 106:       window.clearTimeout(closeFallbackTimerRef.current);
 107:       closeFallbackTimerRef.current = null;
 108:     }
 109:   }, []);
 110: 
 111:   // Layer one of the PiP keyboard policy: install the native WebView2
 112:   // browser-accelerator switch on THIS window. The main window gets it in
 113:   // Rust `setup`, but the PiP window is created from JS afterwards, so it has
 114:   // to ask for the policy itself â€” otherwise WebView2 owns Ctrl+P here and
 115:   // opens its print dialog before the keydown listener below can run.
 116:   //
 117:   // Idempotent in Rust (per-label registration) and re-armed after every
 118:   // close/reopen, so a stale slot can never leave a new window unprotected.
 119:   // A failure costs only the accelerator policy (the JS listener still runs),
 120:   // so it is logged and never blocks the view.
 121:   useEffect(() => {
 122:     void invoke("pip_install_keys_cmd").catch((error: unknown) => {
 123:       logPipViewFailure("install-keys-failed", error);
 124:     });
 125:   }, []);
 126: 
 127:   const sendAction = useCallback((action: PipActionName, payload?: unknown) => {
 128:     void getCurrentWindow()
 129:       .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.action, { action, payload })
 130:       .catch((error: unknown) => {
 131:         logPipViewFailure(`action-${action}-failed`, error);
 132:       });
 133:   }, []);
 134: 
 135:   useEffect(() => {
 136:     const appWindow = getCurrentWindow();
 137:     const unlisteners: UnlistenFn[] = [];
 138:     const lifecycle = { disposed: false };
 139: 
 140:     // Layer two of the PiP keyboard policy. Layer one is the native WebView2
 141:     // accelerator switch (src-tauri/src/webview_keys.rs): without it Ctrl+P is
 142:     // consumed by the browser as PRINT before the page ever sees it. This
 143:     // listener then finishes the TOGGLE: the same chord pressed in the main
 144:     // window opens PiP (PLAYER_PIP_TOGGLE -> togglePip -> enterPip), so here it
 145:     // must be the symmetric reverse â€” bring the app forward and reopen Now
 146:     // Playing (the `return` action, which is exactly what `returnFromPip` does).
 147:     // The X button stays the separate "close to background" affordance; keeping
 148:     // them distinct is what makes the toggle a toggle instead of a second close.
 149:     //
 150:     // The chord comes from the registry, so a rebound toggle (or an added
 151:     // slot) returns from PiP too. Ctrl+P is always among the resolved bindings
 152:     // because `PLAYER_PIP_TOGGLE` is `systemLocked` â€” the user can append a
 153:     // chord but never remove the default, so this window always has a way out.
 154:     const handlePipToggleKey = (event: KeyboardEvent): void => {
 155:       if (!isPipToggleChord(event)) return;
 156:       event.preventDefault();
 157:       sendAction("return");
 158:     };
 159:     window.addEventListener("keydown", handlePipToggleKey);
 160: 
 161:     const track = async (promise: Promise<UnlistenFn>): Promise<boolean> => {
 162:       const unlisten = await promise;
 163:       if (lifecycle.disposed) {
 164:         unlisten();
 165:         return false;
 166:       }
 167:       unlisteners.push(unlisten);
 168:       return true;
 169:     };
 170: 
 171:     void (async () => {
 172:       try {
 173:         if (
 174:           !(await track(
 175:             listen<Partial<PipStatePayload>>(PIP_EVENTS.state, (event) => {
 176:               const { currentTime, ...rest } = event.payload;
 177:               // The playhead first: it is the one field that always moved, and
 178:               // it must land even when nothing else changed.
 179:               if (currentTime !== undefined) playhead.publish(currentTime);
 180:               setState((previous) =>
 181:                 // Identical visible content â†’ return the SAME object so React
 182:                 // bails out of the render. The merge is kept for fields a
 183:                 // partial publish omits (an older/partial `pip-state` must keep
 184:                 // the values it did not carry, exactly as before). Comparison is
 185:                 // by VALUE: identity cannot survive the IPC structured clone.
 186:                 publishedStateIsUnchanged(previous, rest)
 187:                   ? previous
 188:                   : { ...previous, ...rest },
 189:               );
 190:             }),
 191:           ))
 192:         ) {
 193:           return;
 194:         }
 195: 
 196:         if (
 197:           !(await track(
 198:             listen<PipOwnerEvent>(PIP_EVENTS.owner, (event) => {
 199:               const owner = event.payload.owner === "pip" ? "pip" : "main";
 200:               allowCloseRef.current = owner === "main";
 201:               pipActiveRef.current = owner === "pip";
 202:               setVideoHostOwner(owner);
 203:               // The surface dedupes the physical rect, so a retarget back to
 204:               // an unchanged CSS box would otherwise never re-send it. This
 205:               // event resets that dedupe AND re-sends rect + visibility.
 206:               window.dispatchEvent(new Event(VIDEO_HOST_OWNER_CHANGED_EVENT));
 207:               setOwnerActive(owner === "pip");
 208:               if (owner === "main") clearCloseFallback();
 209:               void appWindow
 210:                 .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.ownerAck, { owner })
 211:                 .catch((error: unknown) => {
 212:                   logPipViewFailure("owner-ack-failed", error);
 213:                 });
 214:             }),
 215:           ))
 216:         ) {
 217:           return;
 218:         }
 219: 
 220:         if (
 221:           !(await track(
 222:             listen(PIP_EVENTS.release, () => {
 223:               clearCloseFallback();
 224:               allowCloseRef.current = true;
 225:               pipActiveRef.current = false;
 226:               setVideoHostOwner("main");
 227:               setOwnerActive(false);
 228:               void appWindow
 229:                 .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.releaseAck)
 230:                 .catch((error: unknown) => {
 231:                   logPipViewFailure("release-ack-failed", error);
 232:                 });
 233:             }),
 234:           ))
 235:         ) {
 236:           return;
 237:         }
 238: 
 239:         if (
 240:           !(await track(
 241:             listen(PIP_EVENTS.requestReady, () => {
 242:               notifyPipReady();
 243:             }),
 244:           ))
 245:         ) {
 246:           return;
 247:         }
 248: 
 249:         if (
 250:           !(await track(
 251:             listen(PIP_EVENTS.refreshSurface, () => {
 252:               setSurfaceGeneration((previous) => previous + 1);
 253:             }),
 254:           ))
 255:         ) {
 256:           return;
 257:         }
 258: 
 259:         const unlistenClose = await appWindow.onCloseRequested((event) => {
 260:           if (allowCloseRef.current || !pipActiveRef.current) return;
 261:           event.preventDefault();
 262:           void appWindow
 263:             .emitTo(MAIN_WINDOW_LABEL, PIP_EVENTS.closeRequested)
 264:             .catch((error: unknown) => {
 265:               logPipViewFailure("close-request-emit-failed", error);
 266:             });
 267:           if (closeFallbackTimerRef.current !== null) return;
 268:           // Main is the only component that can release the native surface.
 269:           // If it is gone, waiting forever would make this window unclosable;
 270:           // after the bound, force-destroy it (allow-destroy capability).
 271:           closeFallbackTimerRef.current = window.setTimeout(() => {
 272:             closeFallbackTimerRef.current = null;
 273:             allowCloseRef.current = true;
 274:             pipActiveRef.current = false;
 275:             void appWindow.destroy().catch((error: unknown) => {
 276:               logPipViewFailure("close-fallback-destroy-failed", error);
 277:             });
 278:           }, CLOSE_FALLBACK_MS);
 279:         });
 280:         if (lifecycle.disposed) {
 281:           unlistenClose();
 282:           return;
 283:         }
 284:         unlisteners.push(unlistenClose);
 285: 
 286:         notifyPipReady();
 287:       } catch (error) {
 288:         logPipViewFailure("listeners-failed", error);
 289:       }
 290:     })();
 291: 
 292:     return () => {
 293:       lifecycle.disposed = true;
 294:       window.removeEventListener("keydown", handlePipToggleKey);
 295:       clearCloseFallback();
 296:       unlisteners.forEach((unlisten) => {
 297:         unlisten();
 298:       });
 299:     };
 300:     // `playhead` is the channel instance, created once per mount and never
 301:     // replaced (see the `useState(createPipPlayhead)` above), so it is a stable
 302:     // dependency â€” adding it cannot re-register these listeners. It is included
 303:     // rather than suppressed because the `pip-state` handler closes over it.
 304:   }, [clearCloseFallback, sendAction, playhead]);
 305: 
 306:   const patchCurrentTime = useCallback(
 307:     (time: number) => {
 308:       // The optimistic seek echo. Published on the playhead channel rather than
 309:       // as React state so the bar shows the target immediately without
 310:       // re-rendering the window â€” the same DOM-direct path a real publish takes.
 311:       playhead.publish(time);
 312:     },
 313:     [playhead],
 314:   );
 315: 
 316:   const patchVolume = useCallback((volume: number) => {
 317:     setState((previous) => {
 318:       const next: PipViewState = {
 319:         volume,
 320:         isMuted: volume > 0 ? false : previous.isMuted === true,
 321:       };
 322:       return publishedStateIsUnchanged(previous, next)
 323:         ? previous
 324:         : { ...previous, ...next };
 325:     });
 326:   }, []);
 327: 
 328:   const toggleMute = useCallback(() => {
 329:     // Always a real change (a flip), so no bail-out test is needed here.
 330:     setState((previous) => ({
 331:       ...previous,
 332:       isMuted: previous.isMuted !== true,
 333:     }));
 334:   }, []);
 335: 
 336:   return {
 337:     state,
 338:     playhead,
 339:     ownerActive,
 340:     surfaceGeneration,
 341:     sendAction,
 342:     patchCurrentTime,
 343:     patchVolume,
 344:     toggleMute,
 345:   };
 346: }

================================================================
FILE: src-tauri/tauri.conf.json (49 lines)
================================================================
   1: {
   2:   "$schema": "https://schema.tauri.app/config/2",
   3:   "productName": "DrPlay",
   4:   "version": "0.1.0",
   5:   "identifier": "com.drplay.app",
   6:   "build": {
   7:     "beforeDevCommand": "npm run dev",
   8:     "devUrl": "http://localhost:1420",
   9:     "beforeBuildCommand": "npm run build",
  10:     "frontendDist": "../dist"
  11:   },
  12:   "app": {
  13:     "windows": [
  14:       {
  15:         "title": "DrPlay",
  16:         "width": 1024,
  17:         "height": 768,
  18:         "minWidth": 900,
  19:         "minHeight": 650,
  20:         "backgroundColor": [0, 0, 0, 0]
  21:       }
  22:     ],
  23:     "security": {
  24:       "csp": "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; connect-src 'self' https://www.googleapis.com https://oauth2.googleapis.com https://*.googleusercontent.com https://drplay-sync.nguyentanan-tech.workers.dev drplay:; img-src 'self' blob: data: https://*.googleusercontent.com drplay:; media-src 'self' blob: data: https://www.googleapis.com drplay:; script-src 'self'; style-src 'self' 'unsafe-inline';",
  25:       "devCsp": "default-src 'self'; object-src 'none'; connect-src 'self' https://www.googleapis.com https://oauth2.googleapis.com https://*.googleusercontent.com https://drplay-sync.nguyentanan-tech.workers.dev http://127.0.0.1:* http://localhost:* ws://localhost:1420 http://drplay.localhost drplay:; img-src 'self' blob: data: https://*.googleusercontent.com http://127.0.0.1:* http://localhost:* http://drplay.localhost drplay:; media-src 'self' blob: data: https://www.googleapis.com http://127.0.0.1:* http://localhost:* http://drplay.localhost drplay:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';"
  26:     }
  27:   },
  28:   "bundle": {
  29:     "active": true,
  30:     "targets": "all",
  31:     "windows": {
  32:       "webviewInstallMode": {
  33:         "type": "downloadBootstrapper",
  34:         "silent": true
  35:       }
  36:     },
  37:     "resources": {
  38:       "bin/libmpv-2.dll": "libmpv-2.dll"
  39:     },
  40:     "externalBin": [],
  41:     "icon": [
  42:       "icons/32x32.png",
  43:       "icons/128x128.png",
  44:       "icons/128x128@2x.png",
  45:       "icons/icon.icns",
  46:       "icons/icon.ico"
  47:     ]
  48:   }
  49: }

================================================================
FILE: src-tauri/Cargo.toml (177 lines)
================================================================
   1: [package]
   2: name = "drplay"
   3: version = "0.1.0"
   4: description = "A Tauri App"
   5: authors = ["you"]
   6: edition = "2021"
   7: default-run = "drplay"
   8: 
   9: # See more keys and their definitions at https://doc.rust-lang.org/cargo/reference/manifest.html
  10: 
  11: [lib]
  12: # The `_lib` suffix may seem redundant but it is necessary
  13: # to make the lib name unique and wouldn't conflict with the bin name.
  14: # This seems to be only an issue on Windows, see https://github.com/rust-lang/cargo/issues/8519
  15: name = "tauri_app_lib"
  16: crate-type = ["staticlib", "cdylib", "rlib"]
  17: 
  18: [build-dependencies]
  19: tauri-build = { version = "2", features = [] }
  20: serde_json = "1"
  21: 
  22: [dependencies]
  23: tauri = { version = "2", features = ["tray-icon"] }
  24: tauri-plugin-single-instance = "2"
  25: tauri-plugin-opener = "2"
  26: tauri-plugin-dialog = "2"
  27: tauri-plugin-fs = "=2.7.1"
  28: tauri-plugin-clipboard-manager = "2"
  29: # File + stdout logger (R05-6): the app previously had no logger at all, so
  30: # every `log::*` call site was a no-op and release (windows_subsystem =
  31: # "windows") had zero diagnostics. Rotation keeps the log dir bounded.
  32: tauri-plugin-log = "2"
  33: tauri-plugin-keepawake = "0.1.0"
  34: serde = { version = "1", features = ["derive"] }
  35: serde_json = "1"
  36: # oauth2 5.0.0: client stateful (AsyncHttpClient/SyncHttpClient), ná»n reqwest 0.12
  37: # (bá» reqwest 0.11 trÃ¹ng trong graph). reqwest-blocking cáº§n cho login_google_native
  38: # cháº¡y trong spawn_blocking.
  39: oauth2 = { version = "5", features = ["reqwest-blocking"] }
  40: # Secure storage for the Google OAuth refresh token: keyring's v1 feature
  41: # (default) routes to the OS credential vault â€” Windows Credential Manager on
  42: # Windows (windows-native-keyring-store). Replaces plaintext localStorage.
  43: keyring = "4.1.6"
  44: base64 = "0.22.1"
  45: url = "2.5.0"
  46: reqwest = { version = "0.12.4", features = ["json", "stream", "rustls-tls"] }
  47: open = "5.1.2"
  48: image = "0.25.10"
  49: tokio = { version = "1", features = ["full"] }
  50: futures-util = "0.3.30"
  51: symphonia = { version = "0.5.4", features = ["all"] }
  52: lofty = "0.24.0"
  53: tiny_http = "0.12.0"
  54: # Proxy engine (src/stream_proxy/server.rs). tiny_http cannot close a
  55: # keep-alive connection from the server side, so an aborted upstream body
  56: # left mpv on a silent socket (incident 2026-09-13); hyper aborts the
  57: # connection as soon as the response body stream errors. Versions reuse the
  58: # exact crates already pinned in Cargo.lock via reqwest.
  59: hyper = { version = "1", features = ["server", "http1"] }
  60: hyper-util = { version = "0.1", features = ["tokio"] }
  61: http-body-util = "0.1"
  62: hmac = "0.12.1"
  63: sha2 = "0.10.8"
  64: # Telegram CDN files are AES-256-CTR encrypted (core.telegram.org/cdn).
  65: # Versions match the existing Cargo.lock nodes (aes 0.9.4 / ctr 0.10.1 / cipher 0.5.2).
  66: aes = "0.9.4"
  67: ctr = "0.10.1"
  68: 
  69: bytes = "1.6.0"
  70: # gzip-compressed peaks disk cache keeps BBC peaks below 1% of the source
  71: # file even for 16-bit stereo WAV; flate2 was already in the lock graph.
  72: flate2 = "1"
  73: # Optional mpv.exe fallback (src/playback_runtime): upstream publishes the
  74: # Windows build as a .7z ONLY, and the zip crate cannot read that container.
  75: # sevenz-rust2 is the maintained pure-Rust 7z implementation (Apache-2.0, no C
  76: # toolchain, no bundled 7zr.exe). Default features are OFF: we only read
  77: # archives, so the encoder (and the aes256/bzip2/ppmd codecs upstream does not
  78: # use) never enter the release build. Decompression of LZMA2/LZMA/COPY is
  79: # always compiled in. The dev-dependency below re-adds ONLY the encoder, for
  80: # tests: the extraction tests build a real 7z fixture at test time. `compress`
  81: # without `default` (which would drag in aes256/bzip2/ppmd) keeps the graph
  82: # minimal -- those codecs are neither written nor read by this feature.
  83: sevenz-rust2 = { version = "0.24", default-features = false }
  84: md-5 = "0.10"
  85: libc = "0.2"
  86: cpal = "0.18"
  87: rtrb = "0.4"
  88: # Pure-Rust port of Signalsmith Stretch 1.3.2 (MIT): time-stretch + pitch
  89: # shift with formant compensation, no C/C++ toolchain needed.
  90: audio-stretch = "0.1.0"
  91: # Phase 4 export: pure-Rust FLAC encoder (Apache-2.0), pure-Rust AAC-LC/M4A
  92: # encoder (MIT), LAME MP3 encoder bindings (LGPL-3.0), and high-quality sinc
  93: # resampler (MIT/Apache-2.0).
  94: flacenc = { version = "0.5.1", default-features = false }
  95: mp3lame-encoder = "0.3.0"
  96: rubato = "5.1.1"
  97: syom = "0.10.3"
  98: 
  99: [dev-dependencies]
 100: sevenz-rust2 = { version = "0.24", default-features = false, features = ["compress"] }
 101: 
 102: # Direct access to the WebView2 COM API to set MemoryUsageTargetLevel when the
 103: # window goes inactive (wry's WebViewExtWindows is not reachable through
 104: # tauri::webview::PlatformWebview, whose fields are private). Versions match
 105: # the ones already in Cargo.lock via tauri/wry â€” no new crate graph nodes.
 106: [target.'cfg(windows)'.dependencies]
 107: # Runtime loader for the in-process libmpv engine (src/player/ffi.rs). 0.8.9
 108: # is already pinned in Cargo.lock (tauri's dependency graph), so this adds no
 109: # new crate node.
 110: libloading = "0.8"
 111: # 0.39 (not 0.38) because webview2-com-sys bundles the STATICALLY LINKED
 112: # WebView2Loader, and 0.38.x ships 1.0.3650.58 â€” too old to talk to the
 113: # 155.0.4283.62 runtime. 0.39.1 ships 1.0.3800.47, the newest the crate has
 114: # ever published. windows-core moves to 0.62 with it: `Interface::cast` in
 115: # src/memory.rs is called on an ICoreWebView2 from THIS crate, and the trait
 116: # only applies within one windows-core major. `windows` below moves to 0.62 for
 117: # the same reason: `WebviewWindow::hwnd()` hands back tauri's windows-core
 118: # HWND, and tauri 2.12 is on 0.62, so a 0.61 `windows` here would not accept
 119: # it (that is exactly the E0308 this bump had to fix).
 120: webview2-com = "0.39.1"
 121: windows-core = "0.62"
 122: # App-owned Windows SMTC session (src/media_controls.rs): track metadata,
 123: # transport buttons and the flyout timeline. The version matches the one
 124: # tauri 2.11 already pulls (Cargo.lock), so the extra features add no new
 125: # crate graph node. S3 composition bridge (src/player/render/{composition,interop}.rs):
 126: # Direct3D11/DirectComposition/Dxgi(+Common) for the DComp video visual,
 127: # Win32_System_Com for CoInitializeEx on the render thread, Win32_UI_HiDpi for
 128: # GetDpiForWindow (physical->DIP conversion). Direct3D is required because the
 129: # generated `D3D11CreateDevice` binding is gated on it, and Dxgi_Common
 130: # because `CreateSurface`/`CreateTexture2D`/`D3D11_TEXTURE2D_DESC` are.
 131: # Features only â€” the crate version and the graph are unchanged.
 132: windows = { version = "0.62", features = ["Foundation", "Media", "Win32_Foundation", "Win32_System_WinRT", "Win32_Graphics_Direct3D", "Win32_Graphics_Direct3D11", "Win32_Graphics_DirectComposition", "Win32_Graphics_Dxgi", "Win32_Graphics_Dxgi_Common", "Win32_System_Com", "Win32_UI_HiDpi", "Win32_Storage_FileSystem", "Win32_Devices_Display"] }
 133: # Orphan guarantee for the mpv sidecar: Windows Job Object with
 134: # KILL_ON_JOB_CLOSE (see src/mpv/job.rs). Pinned to 0.59 to reuse the
 135: # version already in Cargo.lock (no new graph nodes). Win32_UI_WindowsAndMessaging
 136: # and Win32_System_ProcessStatus are for the real-sidecar measurement harness
 137: # (src/mpv/video_lifecycle.rs): window enumeration + WorkingSet/PrivateUsage per
 138: # process. Feature flags only â€” the crate version and the graph are unchanged.
 139: # Win32_Graphics_Gdi and Win32_System_LibraryLoader are for the video host
 140: # (src/video_host.rs): WNDCLASSW's background brush and GetModuleHandleW. Both
 141: # are ALSO reached today through window-vibrancy (a tauri dependency), so
 142: # listing them here changes nothing in the resolved graph â€” it just makes our
 143: # own use of them independent of someone else's feature selection.
 144: # Win32_UI_Input_KeyboardAndMouse is for SetFocus, which hands keyboard focus to
 145: # the WebView2 child when the player surface opens (the video never takes focus:
 146: # its WndProc answers WM_MOUSEACTIVATE with MA_NOACTIVATE). Same crate, same
 147: # version â€” a feature flag, not a new graph node.
 148: windows-sys = { version = "0.59", features = ["Win32_Foundation", "Win32_Graphics_Gdi", "Win32_Security", "Win32_Security_Authorization", "Win32_System_JobObjects", "Win32_System_LibraryLoader", "Win32_System_Threading", "Win32_UI_Input_KeyboardAndMouse", "Win32_UI_WindowsAndMessaging", "Win32_System_ProcessStatus", "Win32_System_Diagnostics_ToolHelp", "Win32_Storage_FileSystem", "Win32_System_IO", "Win32_System_Ioctl"] }
 149: 
 150: uuid = { version = "1.8.0", features = ["v4"] }
 151: # Telegram MTProto client (user login). Pinned exact: raw TL layer changes
 152: # across minor versions. Default-features=false + serde on session avoids
 153: # pulling sqlite/libsql; the app persists SessionData as JSON itself.
 154: grammers-client = "=0.12.0"
 155: grammers-session = { version = "=0.12.0", default-features = false, features = ["serde"] }
 156: moka = { git = "https://github.com/moka-rs/moka", branch = "main", features = ["future"] }
 157: walkdir = "2.5.0"
 158: log = "0.4.33"
 159: rand = "0.8.5"
 160: 
 161: # The `[patch.crates-io] tao` git rev is GONE. It existed because tao 0.35.3
 162: # holds the `window_state` mutex across an ITaskbarList COM call in the
 163: # TaskbarCreated handler (issue #1263, fixed by PR #1264). tauri-runtime-wry
 164: # 2.12.2 â€” the newest there is â€” requires tao ^0.37.0, so the old patch could
 165: # not satisfy it anyway. Released tao 0.37.1 carries the fix: the handler now
 166: # reads `userdata.window_state.lock().skip_taskbar` into a local, dropping the
 167: # guard at the end of that statement, so the lock is NOT held across the COM
 168: # call. Verified by diffing the published 0.35.3 and 0.37.1 sources.
 169: 
 170: [profile.dev]
 171: debug = "line-tables-only"
 172: 
 173: [profile.release]
 174: lto = true
 175: codegen-units = 1
 176: strip = true
 177: opt-level = 3
