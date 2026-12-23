# Phase 4 preview — VRR/HDR preparation + protected-content documentation

Status: **prepared, off by default, UNVERIFIED ON HARDWARE**
(branch `phase3/webview2-visual-integration`, based on mainline `de6dd04f`;
no push). This phase only *prepares* capability detection, logging and gated
code paths behind explicit opt-in switches. It does **not** enable anything by
default and does **not** implement protected content.

The machine used for this work has no VRR and no HDR display (`HDR` probes as
`hdr_unsupported`; VRR tearing capability is present but per-monitor VRR is
unverified), so no Prepared path was exercised on real hardware. Every
Prepared branch below is unit-tested only and marked
`UNVERIFIED ON HARDWARE`.

## Scope

- New module `src-tauri/src/player/phase4.rs`:
  - strict env parsing (`DisplayExperiments`),
  - pure capability enums/classifiers (`VrrCapability`, `HdrCapability`),
  - pure decision matrix (`FeatureDecision`) and logging line builders,
  - once-at-startup `initialize(hwnd)` / `state()`,
  - Windows probes (DXGI + DisplayConfig) called only when at least one switch
    is explicitly ON,
  - pure presentation plans (`VrrPresentPlan`, `HdrSwapchainPlan`).
- Startup wiring in `src-tauri/src/lib.rs` setup, before
  `initialize_engine_state` / render-surface spawn.
- Gated swapchain paths in
  `src-tauri/src/player/render/composition/{swapchain,draw}.rs`,
  `src-tauri/src/player/render/thread/present.rs`.
- Explicit `Win32_Graphics_Gdi` feature on the `windows` 0.62 dependency (needed
  for `DXGI_OUTPUT_DESC1` / `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO` `Default`
  impls; feature only, same crate version).
- Documentation-only protected-content notes (this file).

Out of scope (unchanged): mpv options (`src-tauri/src/player/options.rs` stays
frozen), audio-master pacing (`video-sync=audio`, `interpolation=no`,
`audio-pitch-correction=yes`), legacy OpenGL interop surface, any DRM/CDM/HDCP
implementation.

## Switches and defaults

| Env var | Default | Enables only when value (trimmed, case-insensitive) is |
|---|---|---|
| `DRPLAY_EXPERIMENTAL_VRR` | OFF | `1`, `on`, `true`, `yes` |
| `DRPLAY_EXPERIMENTAL_HDR` | OFF | `1`, `on`, `true`, `yes` |

Unset, empty, `0`, `off`, `false`, `no` and any unknown token mean OFF. Both
switches are read **once at startup** (no hot reload; restart the app to
change). With both OFF:

- **zero** DXGI / DisplayConfig probe calls (no cap enumeration, no
  `CheckFeatureSupport`, no `GetDesc1`, no `QueryDisplayConfig`),
- VRR plan = `Present(1, 0)`, no `ALLOW_TEARING` (exact legacy path),
- HDR plan = `SDR B8G8R8A8_UNORM`, no `SetColorSpace1` (exact legacy path),
- the existing swapchain creation, Present, ResizeBuffers, frame-statistics
  log and readback behavior stay byte-identical to before Phase 4.

Logging (once at startup):

- Switch line at **info**: `[player][phase4] module=player::phase4 switches
  vrr=off|on hdr=off|on unverified_on_hardware=true`.
- Decision line at **info** for disabled/prepared and at **warn** when any
  enabled switch is auto-skipped, so the default `DRPLAY_LOG_LEVEL=Warn` still
  shows the skip reason. The line contains
  `per_monitor_vrr_verified=false`, capability tokens, plan tokens and
  `unverified_on_hardware=true`.

## Detection APIs and limitations

### HDR

Probes run only when `DRPLAY_EXPERIMENTAL_HDR` is ON.

1. `IDXGIOutput6::GetDesc1` (`DXGI_OUTPUT_DESC1`) for the output matching the
   window monitor's device name:
   - `ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020` → HDR active,
   - `ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709` → SDR (DXGI cannot
     distinguish plain SDR from SDR + Advanced Color/WCG),
   - `BitsPerColor`, `MaxLuminance`, `MaxFullFrameLuminance` are recorded.
2. `QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS)` + source-name match +
   `DisplayConfigGetDeviceInfo(DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO)`
   reading the raw `u32` bitfield (`windows-rs` 0.62 exposes the union, not
   named bitfields):
   - bit 0 `advancedColorSupported`,
   - bit 1 `advancedColorEnabled`,
   - bit 2 `wideColorEnforced` (parsed for diagnostics only),
   - bit 3 `advancedColorForceDisabled`.

Pure classification (`classify_hdr`):

| DXGI | DisplayConfig | Result |
|---|---|---|
| `G2084_NONE_P2020` | any (including missing/failed) | `Active { pq_p2020: true, .. }` |
| any | supported && enabled | `Active { advanced_color_enabled: true, .. }` |
| SDR/other/missing | supported && !enabled && !forceDisabled | `SupportedNotActive` |
| any non-active | !supported or forceDisabled | `Unsupported` |
| nothing conclusive (both probes missing/failed, or only DXGI SDR/Other without DisplayConfig support info) | | `Unknown` (never panics) |

Notes / limits:

- `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2` is not bound in `windows-rs` 0.62;
  the v1 packet is used.
- Probe failures are logged at debug with module/step context and yield
  `None` for that sub-probe; `classify_hdr` degrades to `Unknown`/`Unsupported`
  conservatively.
- Detection is startup-only; monitor hot-plug, OS HDR toggle or window moving
  to another monitor is **not** re-probed and requires an app restart.
- HDR10 swapchain tagging (`R10G10B10A2_UNORM` +
  `DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020`) is documented by Microsoft for
  HDR10 output; DWM downconverts/clips when the display is SDR or the window
  straddles displays with different capabilities. `IDXGIOutput6` reports only
  the "main" display (center of window).
- Links:
  - <https://learn.microsoft.com/windows/win32/direct3darticles/high-dynamic-range>
  - <https://learn.microsoft.com/windows/win32/api/dxgi1_6/nf-dxgi1_6-idxgioutput6-getdesc1>
  - <https://learn.microsoft.com/windows/win32/api/dxgi1_6/ns-dxgi1_6-dxgi_output_desc1>
  - <https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-displayconfiggetdeviceinfo>
  - <https://learn.microsoft.com/windows/win32/api/wingdi/ne-wingdi-displayconfig_device_info_type>
  - <https://learn.microsoft.com/windows/win32/api/dxgi1_4/nf-dxgi1_4-idxgiswapchain3-checkcolorspacesupport>
  - <https://learn.microsoft.com/windows/win32/api/dxgi1_4/nf-dxgi1_4-idxgiswapchain3-setcolorspace1>
  - <https://learn.microsoft.com/windows/win32/api/dxgicommon/ne-dxgicommon-dxgi_color_space_type>

### VRR

Probes run only when `DRPLAY_EXPERIMENTAL_VRR` is ON.

- There is **no reliable user-mode per-monitor query** for "VRR is attached and
  enabled". The probe calls `IDXGIFactory5::CheckFeatureSupport(
  DXGI_FEATURE_PRESENT_ALLOW_TEARING)`, which proves only tearing capability —
  a prerequisite for VRR, **not** proof of a VRR display.
- Classification (`classify_vrr`):
  - `Some(true)` → `VrrCapability::Unverified { tearing_supported: true }`
  - `Some(false)` or probe failure → `VrrCapability::Unsupported`
  - `VrrCapability::Supported` is **never** produced by the probe; it exists
    only for synthetic tests / a future verified detection.
- Decision (`decide_vrr`): `Unsupported` → auto-skip `vrr_unsupported`;
  `Unverified` (even with tearing true) → auto-skip
  `vrr_unverified_tearing_only`; only `Supported` → `Prepared`.
  **Tearing capability alone can never select the Prepared path.**
- Every log line carries `per_monitor_vrr_verified=false`.
- Prepared path (unreachable on this machine, **UNVERIFIED ON HARDWARE**)
  would create the swapchain with `FRAME_LATENCY_WAITABLE_OBJECT |
  ALLOW_TEARING`, present with `Present(0, DXGI_PRESENT_ALLOW_TEARING)`, and
  keep the same flags through `ResizeBuffers`. `ALLOW_TEARING` with
  `DXGI_SWAP_EFFECT_FLIP_*` requires sync interval 0 and the same flag on
  resize/creation.
- Audio-master pacing stays `video-sync=audio`: the app does not switch to
  `display-resample` (unverified with async DComp present; see mpv
  #12338/#6137). VRR is a presentation-timing opt-in only, not a pacing change.
- Links:
  - <https://learn.microsoft.com/windows/win32/direct3ddxgi/variable-refresh-rate-displays>
  - <https://learn.microsoft.com/windows/win32/api/dxgi1_5/nf-dxgi1_5-idxgifactory5-checkfeaturesupport>
  - <https://learn.microsoft.com/windows/win32/api/dxgi/ne-dxgi-dxgi_swap_chain_flag>
  - <https://learn.microsoft.com/windows/win32/api/dxgi1_2/nf-dxgi1_2-idxgiswapchain1-present1>

## Decision matrix

| Switch | Capability | Decision | Plan |
|---|---|---|---|
| VRR off | any (not probed) | `Disabled` | sync 1, no tearing (legacy) |
| VRR on | `Unsupported` | `AutoSkipped(vrr_unsupported)` | sync 1, no tearing (legacy) |
| VRR on | `Unverified { .. }` (tearing-only) | `AutoSkipped(vrr_unverified_tearing_only)` | sync 1, no tearing (legacy) |
| VRR on | `Supported` (synthetic/future) | `Prepared` | sync 0 + `ALLOW_TEARING`, `unverified_on_hardware=true` |
| HDR off | any (not probed) | `Disabled` | SDR BGRA8, no color-space call |
| HDR on | `Active { .. }` | `Prepared` | R10G10B10A2 + G2084_NONE_P2020, `unverified_on_hardware=true` |
| HDR on | `SupportedNotActive` | `AutoSkipped(hdr_supported_not_active)` | SDR BGRA8 legacy |
| HDR on | `Unsupported` | `AutoSkipped(hdr_unsupported)` | SDR BGRA8 legacy |
| HDR on | `Unknown` | `AutoSkipped(hdr_unknown)` | SDR BGRA8 legacy |

## Gated paths and fallback

- **HDR Prepared** (`HdrSwapchainPlan`): `swapchain.rs` creates a composition
  swap chain with `DXGI_FORMAT_R10G10B10A2_UNORM`, casts to `IDXGISwapChain3`,
  requires `CheckColorSpaceSupport(G2084_NONE_P2020)` to include `PRESENT`,
  then calls `SetColorSpace1(G2084_NONE_P2020)`. On any failure it logs a
  one-time warn and falls back to the exact SDR `B8G8R8A8_UNORM` path before
  success (no blank window, no panic). Format label is tracked on the presenter
  and used in creation/frame-statistics logs; `ResizeBuffers` passes
  `self.format` + `self.flags`.
- **HDR readback**: `sample_pixels_native` is BGRA8-only; it refuses the HDR10
  swapchain with an explicit error instead of returning silently wrong colors.
  HDR readback is not implemented.
- **VRR Prepared** (`VrrPresentPlan`): creation/resize flags include
  `DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING`; `present()` uses `Present(0,
  DXGI_PRESENT_ALLOW_TEARING)`. The default/off path keeps the old constants
  `Present(1, 0)` and waitable-only flags.
- **mpv options**: unchanged. No mpv HDR option has been verified for
  `vo=libmpv` + external D3D11 FBO (`render_d3d11.h` supports
  `R10G10B10A2`/`R16G16B16A16`): `--target-colorspace-hint` requires
  `vo=gpu-next`, and `--d3d11-output-csp`/`--d3d11-output-*` only apply to an
  mpv-owned swapchain. Adding them would be unverified; `options.rs` keeps its
  frozen option list.
- **Legacy surface**: the R8G8B8A8 DirectComposition surface path is unchanged
  and does not consume these plans.

## UNVERIFIED ON HARDWARE — honest list

- No VRR monitor and no HDR display on this machine: both Prepared branches
  compile and are unit-tested only; neither was rendered live.
- VRR: `ALLOW_TEARING` + waitable frame-latency object + DirectComposition
  composition swapchain is not hardware-verified; tearing capability was true
  on this machine, but `per_monitor_vrr_verified=false` and the decision was
  correctly auto-skipped.
- HDR: the machine reported `hdr_unsupported`; no HDR10 swapchain, color-space
  handshake, DWM downconversion/gamut behavior, or fallback path was exercised
  on hardware. `SetColorSpace1` + `R10G10B10A2` tags the swapchain, but without
  a verified mpv HDR output path the rendered pixels are not guaranteed to be
  PQ/BT.2020-encoded; this is why the path is opt-in and marked unverified.
- HDR diagnostic readback is intentionally unimplemented (explicit error).
- Capability probing runs once at startup only; display hot-plug, HDR toggle or
  moving the window to another monitor is not re-probed until restart.
- The HDR10 -> SDR fallback is unit-tested at plan/mapping level only; failure
  injection into real `CreateSwapChainForComposition`/`SetColorSpace1` was not
  performed on hardware.

## Protected content — DOCUMENTATION ONLY (no implementation in Phase 4)

**Nothing in this section is implemented.** DrPlay currently plays through
libmpv + FFmpeg with `hwdec=auto-safe`; the pipeline has **no CDM, no DRM
license handling, no HDCP enforcement, no secure decode and no Dolby
certification**. Any future protected-content work is licensing- and
hardware-dependent and is unverified on this machine.

### PlayReady (Microsoft)

- Not present: no Media Foundation / PlayReady client integration, no license
  acquisition, no secure video path. The libmpv/FFmpeg pipeline cannot play
  PlayReady-protected content.
- Security levels: SL2000 is software DRM; SL3000 requires hardware DRM running
  in a TEE. For HWDRM, the video license must require SL3000; audio must use a
  separate key with SL2000 (or be clear).
- Output protection: PlayReady OPL 270/300 policies are enforced inside the
  Windows TEE; HWDRM does not support down-resolution and can require HDCP
  engaged (HDCP Type 1 / HDCP 2.2 on Windows 10+; setting the HDCP type
  restriction in the license is recommended). Unlike SWDRM, HWDRM enforces
  output protection across **all connected monitors using the least capable
  monitor** — one non-HDCP display can fail playback even if the video is on
  another display.
- Codecs/hardware: HEVC support requires CENC v2 (slice headers clear) and
  hardware DRM HEVC varies by GPU/chip; VC-1 is not supported in HWDRM;
  persistent licenses are not supported across multiple GPUs; Protected Media
  Process (PMP) is not supported.
- Licensing/compliance: requires PlayReady licensing and compliance with the
  PlayReady Compliance and Robustness Rules.
- Links:
  - <https://learn.microsoft.com/windows/uwp/audio-video-camera/playready-client-sdk>
  - <https://learn.microsoft.com/windows/uwp/audio-video-camera/hardware-drm>
  - <https://learn.microsoft.com/playready/overview/client-server-compatibility>
  - <https://learn.microsoft.com/playready/advanced/how-to-migrate>
  - <https://www.microsoft.com/playready/licensing/compliance>

### Widevine (Google)

- Not present: drplay ships no Widevine CDM and libmpv/FFmpeg does not provide
  Widevine decryption. (The installed WebView2 runtime has its own browser CDM
  folder, but that does not cover the app's libmpv video visual/pipeline.)
- L1 requires hardware-backed TEE + OEMCrypto/keybox provisioning integrated
  by the device/browser OEM; L3 is software. Provisioning is a device
  integration process with Google licensing.
- Per Dolby's DRM guidelines for Windows PCs, Widevine does not support
  H.265/HEVC; PlayReady is the only Windows PC DRM path listed for HEVC / Dolby
  Vision HEVC.
- Links:
  - <https://developers.google.com/widevine/drm/overview>
  - <https://professionalsupport.dolby.com/s/article/DRM-Guidelines-for-Dolby-Content?language=en_US>

### HDCP / HDMI / DisplayPort

- HDCP 2.2/2.3 is negotiated by the OS/driver/GPU/display/cable chain; drplay
  does not implement HDCP, key exchange or topology checks.
- HDR10 displays require HDMI 2.0+ or DisplayPort 1.4+ (or USB-C/Thunderbolt);
  built-in displays need 1080p+ and ~300 nits recommended. Licenses can require
  HDCP 2.2 (PlayReady HDCP Type 1) and fail on non-compliant chains.
- Link: <https://digital-cp.com/hdcp-specifications>

### Hardware DRM / secure decode caveats

- `hwdec=auto-safe` is hardware *decoding* for supported codecs, **not** secure
  decode; it does not place frames in protected memory/TEE or enforce OPL.
- `DXGI_SWAP_CHAIN_FLAG_HW_PROTECTED` (FLIP_SEQUENTIAL only) can create a
  hardware-protected swapchain only when hardware content protection is
  supported — and Microsoft notes it does not by itself guarantee protection:
  DRM components must first be initialized. drplay does not initialize any DRM
  components or use this flag.
- `DXGI_SWAP_CHAIN_FLAG_RESTRICTED_CONTENT` / `DISPLAY_ONLY` are content
  protection/display-affinity flags, not a DRM stack.
- Links:
  - <https://learn.microsoft.com/windows/win32/api/dxgi/ne-dxgi-dxgi_swap_chain_flag>
  - <https://learn.microsoft.com/windows/uwp/audio-video-camera/hardware-drm>

### Dolby Vision / HDR licensing

- HDR10 is an open standard (PQ/BT.2020, tagged by DXGI color space); Dolby
  Vision is a licensed proprietary format requiring Dolby licensing,
  certification and compliant hardware/software paths (Dolby DRM guidelines).
- Windows HDR playback requirements: HDR-capable display (HDR10, HDMI 2.0+ /
  DisplayPort 1.4+), HDR-capable GPU/driver, required 10-bit codecs, and for
  protected HDR, PlayReady hardware DRM. HDR settings are user/OS-owned.
- The app does not call `SetHDRMetaData` or toggle Windows HDR state; OS/DWM
  owns HDR mode and metadata composition. Swapchain color-space tagging is not
  a substitute for HDR mastering or Dolby Vision metadata.
- Links:
  - <https://support.microsoft.com/en-us/windows/hardware/display-graphics/what-is-hdr-in-windows>
  - <https://professionalsupport.dolby.com/s/article/DRM-Guidelines-for-Dolby-Content?language=en_US>
  - <https://learn.microsoft.com/windows/win32/direct3darticles/high-dynamic-range>

### mpv / FFmpeg

- mpv/FFmpeg are not AACS/PlayReady/Widevine/HDCP-certified DRM stacks and do
  not decrypt DRM-protected commercial content; no CDM is integrated.
- mpv HDR options are documented for its own output stack
  (`--target-colorspace-hint` requires `vo=gpu-next`; `--d3d11-output-csp`
  applies to D3D11 rendering). They are not verified for drplay's
  `vo=libmpv` external FBO path and are not added in Phase 4.
- Links: <https://mpv.io/manual/stable/> · <https://ffmpeg.org/legal.html>

## Test matrix and verification

Pure Rust tests (`src-tauri/src/player/phase4.rs`, no GPU/process env mutation):

- strict `parse_opt_in` table (trim/case/unknown tokens), `DisplayExperiments`
  independent switches;
- `classify_vrr`: false/None -> Unsupported; true -> Unverified; never
  Supported;
- `classify_hdr` truth table: DXGI G2084 active, DisplayConfig supported +
  enabled active, DXGI HDR precedence, SupportedNotActive, explicit
  unsupported/forceDisabled, enabled-without-supported, Unknown;
- `decide_vrr` / `decide_hdr` matrix off/on × all capability states;
  tearing-only capability is never Prepared;
- default/off/auto-skipped plans equal legacy constants (SDR BGRA8, sync 1, no
  tearing, `set_color_space=false`, `unverified_on_hardware=false`); Prepared
  plans select HDR10/PQ or sync 0 + tearing and are flagged unverified;
- switches-off wins over any synthetic Supported/Active capability;
- log line tokens: `[player][phase4]`, `module=player::phase4`,
  `unverified_on_hardware=true`, `per_monitor_vrr_verified=false`, stable
  reasons (`vrr_unsupported`, `vrr_unverified_tearing_only`,
  `hdr_supported_not_active`, `hdr_unsupported`, `hdr_unknown`);
- no hardcoded refresh rate (no 60 Hz) in `phase4.rs`; pacing stays
  `video-sync=audio`.

Swapchain mapping tests (`composition/swapchain.rs`): default plans map to
`B8G8R8A8_UNORM` / waitable-only flags / `Present(1,0)`; Prepared plans map to
`R10G10B10A2_UNORM` + `G2084_NONE_P2020` and allow-tearing flags/present.

Scoped commands run (no full suite / full build):

```
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml player::phase4
cargo test --manifest-path src-tauri/Cargo.toml player::pacing
cargo test --manifest-path src-tauri/Cargo.toml player::options
cargo test --manifest-path src-tauri/Cargo.toml player::render::composition
cargo test --manifest-path src-tauri/Cargo.toml composition_host
cargo test --manifest-path src-tauri/Cargo.toml player::render
```

Results: `cargo check` clean; `phase4` 12 passed; `pacing` 11 passed;
`options` 3 passed; `render::composition` 13 passed; `composition_host` 13
passed; `render` 66 passed. Existing tests unchanged.

### Live debug smoke (2026-12-23, this machine)

1. **Switches OFF** (`DRPLAY_LOG_LEVEL=info`, no experimental env): Vite 1420
   HTTP 200, DrPlay window up; logs:

   ```
   [INFO] [player][phase4] module=player::phase4 switches vrr=off hdr=off unverified_on_hardware=true
   [INFO] [player][phase4] module=player::phase4 decision vrr=disabled vrr_reason=none hdr=disabled hdr_reason=none vrr_capability=not_probed hdr_capability=not_probed tearing_supported=unknown per_monitor_vrr_verified=false vrr_plan=legacy_sync1 hdr_plan=legacy_sdr_bgra8 unverified_on_hardware=true
   ```

   No probe failure and no skip warning lines; both info lines only. (At the
   default `Warn` level these info lines are hidden, so the normal startup log
   is unchanged.)

2. **Switches ON** (`DRPLAY_LOG_LEVEL=info`, `DRPLAY_EXPERIMENTAL_VRR=1`,
   `DRPLAY_EXPERIMENTAL_HDR=1`): Vite 1420 HTTP 200, DrPlay window up; honest
   detection on this machine:

   ```
   [INFO] [player][phase4] module=player::phase4 switches vrr=on hdr=on unverified_on_hardware=true
   [WARN] [player][phase4] module=player::phase4 decision vrr=auto_skipped vrr_reason=vrr_unverified_tearing_only hdr=auto_skipped hdr_reason=hdr_unsupported vrr_capability=unverified_tearing_supported hdr_capability=unsupported tearing_supported=true per_monitor_vrr_verified=false vrr_plan=legacy_sync1 hdr_plan=legacy_sdr_bgra8 unverified_on_hardware=true
   ```

   VRR tearing capability is true but per-monitor VRR is not claimed, so it
   auto-skips; HDR is unsupported and auto-skips. Both plans remain the legacy
   SDR/sync-1 path.

3. **Final dev state**: normal `npm run tauri dev` restarted detached with no
   experimental env and left running for the owner; Vite 1420 HTTP 200 and
   `DrPlay` window verified (app PID 22516; dev/Vite launched under detached
   cmd PID 20436, stdout log
   `%TEMP%\drplay-phase4-dev.log`).

## Rollback

No persistent state, no stored setting, no cache: unsetting
`DRPLAY_EXPERIMENTAL_VRR` / `DRPLAY_EXPERIMENTAL_HDR` (or leaving both unset)
and restarting is the complete operational rollback. Code rollback is the
Phase 4 commit(s) on the integration branch; nothing was pushed.
