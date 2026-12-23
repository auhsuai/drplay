//! Phase 4 preview: off-by-default VRR/HDR capability detection and gated
//! presentation plans.
//!
//! # UNVERIFIED ON HARDWARE
//!
//! Everything in this module is prepared and unit-tested, but **not verified
//! on real VRR or HDR hardware**: the development machine has neither. Both
//! experiments are OFF unless the owner explicitly sets
//! `DRPLAY_EXPERIMENTAL_VRR=1` / `DRPLAY_EXPERIMENTAL_HDR=1` (strict opt-in,
//! trimmed case-insensitive `1|on|true|yes`; everything else, including
//! unset/empty/0/off/false/no/unknown, means OFF). The switches are read once
//! at startup and the display is probed at most once; with both OFF there are
//! ZERO DXGI/DisplayConfig probe calls and every plan is the exact legacy
//! presentation path.
//!
//! Protected content (PlayReady/Widevine/HDCP/Dolby Vision) is documentation
//! only in `docs/phase4-preview.md`; there is no implementation here.

use std::sync::OnceLock;

pub(crate) const ENV_VRR: &str = "DRPLAY_EXPERIMENTAL_VRR";
pub(crate) const ENV_HDR: &str = "DRPLAY_EXPERIMENTAL_HDR";

/// Stable auto-skip reasons (used in log lines and tests).
pub(crate) const REASON_VRR_UNSUPPORTED: &str = "vrr_unsupported";
pub(crate) const REASON_VRR_UNVERIFIED_TEARING_ONLY: &str = "vrr_unverified_tearing_only";
pub(crate) const REASON_HDR_NOT_ACTIVE: &str = "hdr_supported_not_active";
pub(crate) const REASON_HDR_UNSUPPORTED: &str = "hdr_unsupported";
pub(crate) const REASON_HDR_UNKNOWN: &str = "hdr_unknown";

/// DisplayConfig `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO.Anonymous.value` bit
/// masks (wingdi.h `DISPLAYCONFIG_ADVANCED_COLOR_INFO` bitfield, little-endian
/// bit 0..3). windows-rs 0.62 exposes the union only as raw `_bitfield`/`value`.
const ADVANCED_COLOR_SUPPORTED_MASK: u32 = 1 << 0; // 0x1
const ADVANCED_COLOR_ENABLED_MASK: u32 = 1 << 1; // 0x2
const ADVANCED_COLOR_WIDE_COLOR_ENFORCED_MASK: u32 = 1 << 2; // 0x4
const ADVANCED_COLOR_FORCE_DISABLED_MASK: u32 = 1 << 3; // 0x8

/// Strict opt-in parser: only trimmed case-insensitive `1|on|true|yes` turns a
/// switch ON. Unset, empty, `0`, `off`, `false`, `no` and any unknown token are
/// OFF (conservative default).
pub(crate) fn parse_opt_in(raw: Option<&str>) -> bool {
    match raw.map(str::trim) {
        Some(value) => {
            let lowered = value.to_ascii_lowercase();
            matches!(lowered.as_str(), "1" | "on" | "true" | "yes")
        }
        None => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct DisplayExperiments {
    pub(crate) vrr: bool,
    pub(crate) hdr: bool,
}

impl DisplayExperiments {
    pub(crate) fn from_raw(vrr: Option<&str>, hdr: Option<&str>) -> Self {
        Self {
            vrr: parse_opt_in(vrr),
            hdr: parse_opt_in(hdr),
        }
    }

    pub(crate) fn from_env() -> Self {
        let vrr = std::env::var(ENV_VRR).ok();
        let hdr = std::env::var(ENV_HDR).ok();
        Self::from_raw(vrr.as_deref(), hdr.as_deref())
    }

    pub(crate) fn any_enabled(self) -> bool {
        self.vrr || self.hdr
    }
}

/// VRR capability. There is no reliable user-mode per-monitor "VRR is attached
/// and enabled" query. `IDXGIFactory5::CheckFeatureSupport(
/// DXGI_FEATURE_PRESENT_ALLOW_TEARING)` only proves tearing capability (a
/// prerequisite, not proof of VRR). Therefore tearing-only detection yields
/// `Unverified`, never `Prepared`; only an explicit `Supported` (synthetic in
/// tests, or a future verified detection) can select the prepared path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VrrCapability {
    Unsupported,
    Unverified { tearing_supported: bool },
    /// Synthetic / future verified per-monitor detection only. The current
    /// probe never constructs this; tests construct it to exercise the
    /// gated Prepared branch.
    #[allow(dead_code)]
    Supported,
}

/// Pure VRR classification. `None` means the probe failed/unavailable and is
/// treated conservatively as `Unsupported`; `Some(true)` is still only
/// `Unverified { tearing_supported: true }`.
pub(crate) fn classify_vrr(tearing_supported: Option<bool>) -> VrrCapability {
    match tearing_supported {
        Some(true) => VrrCapability::Unverified { tearing_supported: true },
        Some(false) | None => VrrCapability::Unsupported,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DxgiHdrState {
    HdrPqP2020,
    SdrP709,
    Other,
}

/// Pure snapshot of `DXGI_OUTPUT_DESC1` fields used for HDR classification.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct DxgiHdrProbe {
    pub(crate) state: DxgiHdrState,
    pub(crate) bits_per_color: u32,
    pub(crate) max_luminance: f32,
    pub(crate) max_full_frame_luminance: f32,
}

/// Pure snapshot of `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO` fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AdvancedColorProbe {
    pub(crate) supported: bool,
    pub(crate) enabled: bool,
    pub(crate) wide_color_enforced: bool,
    pub(crate) force_disabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct HdrProbe {
    pub(crate) dxgi: Option<DxgiHdrProbe>,
    pub(crate) advanced_color: Option<AdvancedColorProbe>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum HdrCapability {
    Active {
        pq_p2020: bool,
        advanced_color_enabled: bool,
        bits_per_color: Option<u32>,
        max_luminance: Option<f32>,
        max_full_frame_luminance: Option<f32>,
    },
    SupportedNotActive,
    Unsupported,
    Unknown,
}

/// Pure HDR classification (never panics, no Windows types required):
/// - Active if DXGI color space is `G2084_NONE_P2020` OR DisplayConfig reports
///   advanced color supported && enabled.
/// - SupportedNotActive if DisplayConfig reports supported && !enabled &&
///   !forceDisabled.
/// - Unsupported if DisplayConfig explicitly reports unsupported or
///   forceDisabled.
/// - Unknown if neither probe established a state (failed/unavailable or only
///   SDR DXGI info without DisplayConfig support details).
pub(crate) fn classify_hdr(probe: &HdrProbe) -> HdrCapability {
    let dxgi_hdr = matches!(
        probe.dxgi,
        Some(dxgi) if dxgi.state == DxgiHdrState::HdrPqP2020
    );
    let advanced_active = probe
        .advanced_color
        .is_some_and(|advanced| advanced.supported && advanced.enabled);
    if dxgi_hdr || advanced_active {
        return HdrCapability::Active {
            pq_p2020: dxgi_hdr,
            advanced_color_enabled: advanced_active,
            bits_per_color: probe.dxgi.map(|dxgi| dxgi.bits_per_color),
            max_luminance: probe.dxgi.map(|dxgi| dxgi.max_luminance),
            max_full_frame_luminance: probe.dxgi.map(|dxgi| dxgi.max_full_frame_luminance),
        };
    }
    if let Some(advanced) = probe.advanced_color {
        if advanced.force_disabled || !advanced.supported {
            return HdrCapability::Unsupported;
        }
        if !advanced.enabled {
            // wide_color_enforced is parsed for diagnostics only; it does not
            // turn SDR WCG into HDR active.
            let _ = advanced.wide_color_enforced;
            return HdrCapability::SupportedNotActive;
        }
    }
    HdrCapability::Unknown
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FeatureDecision {
    Disabled,
    AutoSkipped(&'static str),
    Prepared,
}

pub(crate) fn decide_vrr(enabled: bool, capability: &VrrCapability) -> FeatureDecision {
    if !enabled {
        return FeatureDecision::Disabled;
    }
    match capability {
        VrrCapability::Supported => FeatureDecision::Prepared,
        VrrCapability::Unverified { .. } => {
            FeatureDecision::AutoSkipped(REASON_VRR_UNVERIFIED_TEARING_ONLY)
        }
        VrrCapability::Unsupported => FeatureDecision::AutoSkipped(REASON_VRR_UNSUPPORTED),
    }
}

pub(crate) fn decide_hdr(enabled: bool, capability: &HdrCapability) -> FeatureDecision {
    if !enabled {
        return FeatureDecision::Disabled;
    }
    match capability {
        HdrCapability::Active { .. } => FeatureDecision::Prepared,
        HdrCapability::SupportedNotActive => {
            FeatureDecision::AutoSkipped(REASON_HDR_NOT_ACTIVE)
        }
        HdrCapability::Unsupported => FeatureDecision::AutoSkipped(REASON_HDR_UNSUPPORTED),
        HdrCapability::Unknown => FeatureDecision::AutoSkipped(REASON_HDR_UNKNOWN),
    }
}

/// VRR present plan. Default/off/auto-skipped is the exact legacy path:
/// `Present(1, 0)`, no `ALLOW_TEARING` flag. The `Prepared` branch is
/// **UNVERIFIED ON HARDWARE** (composition swapchain + waitable object +
/// `ALLOW_TEARING` on DComp is not verified here) and audio-master sync stays
/// `video-sync=audio` in all cases.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct VrrPresentPlan {
    pub(crate) sync_interval: u32,
    pub(crate) allow_tearing: bool,
    pub(crate) unverified_on_hardware: bool,
}

impl VrrPresentPlan {
    pub(crate) const fn legacy_default() -> Self {
        Self {
            sync_interval: 1,
            allow_tearing: false,
            unverified_on_hardware: false,
        }
    }

    pub(crate) fn for_decision(decision: &FeatureDecision) -> Self {
        match decision {
            // UNVERIFIED ON HARDWARE: tearing sync 0 behind explicit opt-in +
            // a verified Supported capability; detection never emits Supported
            // on this machine.
            FeatureDecision::Prepared => Self {
                sync_interval: 0,
                allow_tearing: true,
                unverified_on_hardware: true,
            },
            FeatureDecision::Disabled | FeatureDecision::AutoSkipped(_) => Self::legacy_default(),
        }
    }
}

impl Default for VrrPresentPlan {
    fn default() -> Self {
        Self::legacy_default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SwapchainFormatPlan {
    SdrBgra8,
    Hdr10R10G10B10A2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HdrColorSpacePlan {
    G2084NoneP2020,
}

/// HDR swapchain plan. Default/off/auto-skipped is the exact legacy path:
/// SDR `B8G8R8A8_UNORM`, no color space call. `Prepared` selects
/// `R10G10B10A2_UNORM` + `DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HdrSwapchainPlan {
    pub(crate) format: SwapchainFormatPlan,
    pub(crate) color_space: Option<HdrColorSpacePlan>,
    pub(crate) set_color_space: bool,
    pub(crate) unverified_on_hardware: bool,
}

impl HdrSwapchainPlan {
    pub(crate) const fn legacy_default() -> Self {
        Self {
            format: SwapchainFormatPlan::SdrBgra8,
            color_space: None,
            set_color_space: false,
            unverified_on_hardware: false,
        }
    }

    pub(crate) fn for_decision(decision: &FeatureDecision) -> Self {
        match decision {
            // UNVERIFIED ON HARDWARE: HDR10 swapchain tag on the external
            // libmpv FBO path, no verified mpv HDR output option, SDR readback
            // unimplemented, fallback to SDR on any setup failure.
            FeatureDecision::Prepared => Self {
                format: SwapchainFormatPlan::Hdr10R10G10B10A2,
                color_space: Some(HdrColorSpacePlan::G2084NoneP2020),
                set_color_space: true,
                unverified_on_hardware: true,
            },
            FeatureDecision::Disabled | FeatureDecision::AutoSkipped(_) => Self::legacy_default(),
        }
    }
}

impl Default for HdrSwapchainPlan {
    fn default() -> Self {
        Self::legacy_default()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Phase4State {
    pub(crate) experiments: DisplayExperiments,
    pub(crate) vrr_capability: Option<VrrCapability>,
    pub(crate) hdr_capability: Option<HdrCapability>,
    pub(crate) vrr_decision: FeatureDecision,
    pub(crate) hdr_decision: FeatureDecision,
    pub(crate) vrr_plan: VrrPresentPlan,
    pub(crate) hdr_plan: HdrSwapchainPlan,
}

impl Phase4State {
    /// Both experiments off: zero probes, legacy plans.
    pub(crate) fn disabled() -> Self {
        Self {
            experiments: DisplayExperiments::default(),
            vrr_capability: None,
            hdr_capability: None,
            vrr_decision: FeatureDecision::Disabled,
            hdr_decision: FeatureDecision::Disabled,
            vrr_plan: VrrPresentPlan::legacy_default(),
            hdr_plan: HdrSwapchainPlan::legacy_default(),
        }
    }
}

/// Pure state evaluation over probe results, so the whole decision matrix is
/// testable without touching the process environment or a GPU.
pub(crate) fn evaluate_state(
    experiments: DisplayExperiments,
    vrr_capability: Option<VrrCapability>,
    hdr_capability: Option<HdrCapability>,
) -> Phase4State {
    let vrr_decision = if experiments.vrr {
        match vrr_capability.as_ref() {
            Some(capability) => decide_vrr(true, capability),
            None => FeatureDecision::AutoSkipped(REASON_VRR_UNSUPPORTED),
        }
    } else {
        FeatureDecision::Disabled
    };
    let hdr_decision = if experiments.hdr {
        match hdr_capability.as_ref() {
            Some(capability) => decide_hdr(true, capability),
            None => FeatureDecision::AutoSkipped(REASON_HDR_UNKNOWN),
        }
    } else {
        FeatureDecision::Disabled
    };
    Phase4State {
        experiments,
        vrr_capability,
        hdr_capability,
        vrr_decision,
        hdr_decision,
        hdr_plan: HdrSwapchainPlan::for_decision(&hdr_decision),
        vrr_plan: VrrPresentPlan::for_decision(&vrr_decision),
    }
}

fn on_off(enabled: bool) -> &'static str {
    if enabled {
        "on"
    } else {
        "off"
    }
}

fn decision_label(decision: &FeatureDecision) -> &'static str {
    match decision {
        FeatureDecision::Disabled => "disabled",
        FeatureDecision::AutoSkipped(_) => "auto_skipped",
        FeatureDecision::Prepared => "prepared",
    }
}

fn decision_reason(decision: &FeatureDecision) -> &'static str {
    match decision {
        FeatureDecision::AutoSkipped(reason) => reason,
        FeatureDecision::Disabled | FeatureDecision::Prepared => "none",
    }
}

fn vrr_capability_label(capability: Option<&VrrCapability>) -> &'static str {
    match capability {
        Some(VrrCapability::Unsupported) => "unsupported",
        Some(VrrCapability::Unverified { tearing_supported: true }) => {
            "unverified_tearing_supported"
        }
        Some(VrrCapability::Unverified { tearing_supported: false }) => "unverified",
        Some(VrrCapability::Supported) => "supported",
        None => "not_probed",
    }
}

fn hdr_capability_label(capability: Option<&HdrCapability>) -> &'static str {
    match capability {
        Some(HdrCapability::Active { .. }) => "active",
        Some(HdrCapability::SupportedNotActive) => "supported_not_active",
        Some(HdrCapability::Unsupported) => "unsupported",
        Some(HdrCapability::Unknown) => "unknown",
        None => "not_probed",
    }
}

fn tearing_label(capability: Option<&VrrCapability>) -> &'static str {
    match capability {
        Some(VrrCapability::Unverified { tearing_supported: true }) => "true",
        Some(VrrCapability::Unverified { tearing_supported: false })
        | Some(VrrCapability::Unsupported) => "false",
        Some(VrrCapability::Supported) => "supported",
        None => "unknown",
    }
}

/// Switch line (info, once). Always carries `unverified_on_hardware=true`.
pub(crate) fn log_switches_line(experiments: &DisplayExperiments) -> String {
    format!(
        "[player][phase4] module=player::phase4 switches vrr={} hdr={} unverified_on_hardware=true",
        on_off(experiments.vrr),
        on_off(experiments.hdr)
    )
}

/// Decision line (once): disabled/prepared at info, auto-skipped at warn.
pub(crate) fn log_decision_line(state: &Phase4State) -> String {
    let vrr_plan = if state.vrr_plan.allow_tearing {
        "tearing_sync0_unverified"
    } else {
        "legacy_sync1"
    };
    let hdr_plan = if state.hdr_plan.set_color_space {
        "hdr10_r10g10b10a2_unverified"
    } else {
        "legacy_sdr_bgra8"
    };
    format!(
        "[player][phase4] module=player::phase4 decision vrr={} vrr_reason={} hdr={} hdr_reason={} vrr_capability={} hdr_capability={} tearing_supported={} per_monitor_vrr_verified=false vrr_plan={} hdr_plan={} unverified_on_hardware=true",
        decision_label(&state.vrr_decision),
        decision_reason(&state.vrr_decision),
        decision_label(&state.hdr_decision),
        decision_reason(&state.hdr_decision),
        vrr_capability_label(state.vrr_capability.as_ref()),
        hdr_capability_label(state.hdr_capability.as_ref()),
        tearing_label(state.vrr_capability.as_ref()),
        vrr_plan,
        hdr_plan,
    )
}

pub(crate) fn state_has_auto_skip(state: &Phase4State) -> bool {
    matches!(state.vrr_decision, FeatureDecision::AutoSkipped(_))
        || matches!(state.hdr_decision, FeatureDecision::AutoSkipped(_))
}

#[cfg(windows)]
fn wide_buffer_to_string(raw: &[u16]) -> String {
    let length = raw.iter().position(|unit| *unit == 0).unwrap_or(raw.len());
    String::from_utf16_lossy(&raw[..length])
}

#[cfg(windows)]
fn monitor_device_name(hwnd: usize) -> Result<String, String> {
    use windows::Win32::Foundation::{GetLastError, HWND};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
    };

    if hwnd == 0 {
        return Err("cannot probe display capabilities: window handle is 0".to_string());
    }
    // SAFETY: hwnd is the app's live main-window handle supplied by Tauri.
    let monitor =
        unsafe { MonitorFromWindow(HWND(hwnd as *mut core::ffi::c_void), MONITOR_DEFAULTTONEAREST) };
    if monitor.is_invalid() {
        return Err(format!("MonitorFromWindow({hwnd}) returned no monitor"));
    }
    let mut monitor_info = MONITORINFOEXW {
        monitorInfo: MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFOEXW>() as u32,
            ..Default::default()
        },
        ..Default::default()
    };
    // SAFETY: monitor_info is a live out-parameter sized via cbSize.
    let ok = unsafe { GetMonitorInfoW(monitor, &mut monitor_info.monitorInfo) };
    if !ok.as_bool() {
        // SAFETY: reading this thread's last-error value.
        let error = unsafe { GetLastError() };
        return Err(format!(
            "GetMonitorInfoW({hwnd}) failed (win32 error {})",
            error.0
        ));
    }
    let device_name = wide_buffer_to_string(&monitor_info.szDevice);
    if device_name.is_empty() {
        return Err(format!(
            "GetMonitorInfoW({hwnd}) returned an empty device name"
        ));
    }
    Ok(device_name)
}

/// `IDXGIFactory5::CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING)`.
/// Proves tearing capability only, NOT per-monitor VRR support/enabled state.
#[cfg(windows)]
fn probe_vrr_tearing() -> Result<bool, String> {
    use windows::core::Interface;
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, IDXGIFactory5, DXGI_FEATURE_PRESENT_ALLOW_TEARING,
    };

    // SAFETY: no arguments; returns a standard DXGI factory.
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }
        .map_err(|error| format!("CreateDXGIFactory1 failed: {error}"))?;
    let factory5: IDXGIFactory5 = factory
        .cast()
        .map_err(|error| format!("IDXGIFactory1 -> IDXGIFactory5 failed: {error}"))?;
    // DXGI_FEATURE_PRESENT_ALLOW_TEARING writes a 4-byte BOOL.
    let mut tearing_supported: i32 = 0;
    let bytes = std::mem::size_of::<i32>() as u32;
    // SAFETY: out-parameter is a live 4-byte BOOL; size matches the API.
    unsafe {
        factory5.CheckFeatureSupport(
            DXGI_FEATURE_PRESENT_ALLOW_TEARING,
            (&mut tearing_supported as *mut i32).cast::<core::ffi::c_void>(),
            bytes,
        )
    }
    .map_err(|error| {
        format!("IDXGIFactory5::CheckFeatureSupport(PRESENT_ALLOW_TEARING) failed: {error}")
    })?;
    Ok(tearing_supported != 0)
}

/// Snapshot `DXGI_OUTPUT_DESC1` for the output matching the window's monitor
/// device name. Enumerates adapters/outputs safely; never panics.
#[cfg(windows)]
fn probe_dxgi_hdr(device_name: &str) -> Result<DxgiHdrProbe, String> {
    use windows::core::Interface;
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
    };
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, IDXGIOutput6,
    };

    // SAFETY: no arguments; returns a standard DXGI factory.
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }
        .map_err(|error| format!("CreateDXGIFactory1 failed: {error}"))?;
    let mut adapter_index = 0u32;
    loop {
        let adapter = match unsafe { factory.EnumAdapters1(adapter_index) } {
            Ok(adapter) => adapter,
            Err(_) => break,
        };
        let mut output_index = 0u32;
        loop {
            let output = match unsafe { adapter.EnumOutputs(output_index) } {
                Ok(output) => output,
                Err(_) => break,
            };
            let desc = match unsafe { output.GetDesc() } {
                Ok(desc) => desc,
                Err(error) => {
                    log::debug!(
                        "[player][phase4] module=player::phase4 step=dxgi_output_get_desc adapter={adapter_index} output={output_index} error={error}"
                    );
                    output_index += 1;
                    continue;
                }
            };
            let output_name = wide_buffer_to_string(&desc.DeviceName);
            if output_name.eq_ignore_ascii_case(device_name) {
                let output6: IDXGIOutput6 = output
                    .cast()
                    .map_err(|error| format!("IDXGIOutput -> IDXGIOutput6 failed: {error}"))?;
                // SAFETY: output6 is a live IDXGIOutput6 for this output.
                let desc1 = unsafe { output6.GetDesc1() }
                    .map_err(|error| format!("IDXGIOutput6::GetDesc1 failed: {error}"))?;
                let state = if desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020 {
                    DxgiHdrState::HdrPqP2020
                } else if desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709 {
                    DxgiHdrState::SdrP709
                } else {
                    DxgiHdrState::Other
                };
                return Ok(DxgiHdrProbe {
                    state,
                    bits_per_color: desc1.BitsPerColor,
                    max_luminance: desc1.MaxLuminance,
                    max_full_frame_luminance: desc1.MaxFullFrameLuminance,
                });
            }
            output_index += 1;
        }
        adapter_index += 1;
    }
    Err(format!("no DXGI output matched {device_name}"))
}

/// Snapshot `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO` for the active DisplayConfig
/// path matching the window's monitor device name.
#[cfg(windows)]
fn probe_display_config_advanced_color(device_name: &str) -> Result<AdvancedColorProbe, String> {
    use windows::Win32::Devices::Display::{
        DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
        DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO, DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
        DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO,
        DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SOURCE_DEVICE_NAME,
        QDC_ONLY_ACTIVE_PATHS,
    };
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Graphics::Gdi::DISPLAYCONFIG_PATH_ACTIVE;

    let mut path_count = 0u32;
    let mut mode_count = 0u32;
    // SAFETY: out-parameters are live locals; QDC_ONLY_ACTIVE_PATHS restricts
    // the query to the active topology.
    let status = unsafe {
        GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
    };
    if status != ERROR_SUCCESS {
        return Err(format!(
            "GetDisplayConfigBufferSizes failed (win32 error {})",
            status.0
        ));
    }
    if path_count == 0 {
        return Err("GetDisplayConfigBufferSizes reported no active paths".to_string());
    }
    let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
    let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
    // SAFETY: buffers are sized from the counts above; counts are updated in
    // place to the elements actually written.
    let status = unsafe {
        QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut path_count,
            paths.as_mut_ptr(),
            &mut mode_count,
            modes.as_mut_ptr(),
            None,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!(
            "QueryDisplayConfig failed (win32 error {})",
            status.0
        ));
    }
    paths.truncate(path_count as usize);

    for path in &paths {
        if path.flags & DISPLAYCONFIG_PATH_ACTIVE == 0 {
            continue;
        }
        let mut source_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                size: std::mem::size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                adapterId: path.sourceInfo.adapterId,
                id: path.sourceInfo.id,
            },
            ..Default::default()
        };
        // SAFETY: request packet header is initialized with the right type/size.
        let result = unsafe {
            DisplayConfigGetDeviceInfo(
                &mut source_name.header as *mut DISPLAYCONFIG_DEVICE_INFO_HEADER,
            )
        };
        if result != ERROR_SUCCESS.0 as i32 {
            log::debug!(
                "[player][phase4] module=player::phase4 step=display_config_source_name result={result} device={device_name}"
            );
            continue;
        }
        let path_device = wide_buffer_to_string(&source_name.viewGdiDeviceName);
        if !path_device.eq_ignore_ascii_case(device_name) {
            continue;
        }
        let mut advanced = DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
                size: std::mem::size_of::<DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO>() as u32,
                adapterId: path.targetInfo.adapterId,
                id: path.targetInfo.id,
            },
            ..Default::default()
        };
        // SAFETY: request packet header is initialized with the right type/size.
        let result = unsafe {
            DisplayConfigGetDeviceInfo(
                &mut advanced.header as *mut DISPLAYCONFIG_DEVICE_INFO_HEADER,
            )
        };
        if result != ERROR_SUCCESS.0 as i32 {
            return Err(format!(
                "DisplayConfigGetDeviceInfo(advanced color) failed for {device_name} (result {result})"
            ));
        }
        // SAFETY: the API filled the union as the raw bitfield value.
        let bits = unsafe { advanced.Anonymous.value };
        return Ok(AdvancedColorProbe {
            supported: bits & ADVANCED_COLOR_SUPPORTED_MASK != 0,
            enabled: bits & ADVANCED_COLOR_ENABLED_MASK != 0,
            wide_color_enforced: bits & ADVANCED_COLOR_WIDE_COLOR_ENFORCED_MASK != 0,
            force_disabled: bits & ADVANCED_COLOR_FORCE_DISABLED_MASK != 0,
        });
    }
    Err(format!("no active DisplayConfig path matched {device_name}"))
}

/// Best-effort HDR probe for the window's monitor. Partial failures leave the
/// corresponding field `None` and are logged at debug with context; the pure
/// classifier decides `Unknown` when nothing conclusive was learned.
#[cfg(windows)]
fn probe_hdr(hwnd: usize) -> HdrProbe {
    let device_name = match monitor_device_name(hwnd) {
        Ok(name) => name,
        Err(error) => {
            log::debug!(
                "[player][phase4] module=player::phase4 step=monitor_device_name hwnd={hwnd} error={error}"
            );
            return HdrProbe {
                dxgi: None,
                advanced_color: None,
            };
        }
    };
    let dxgi = match probe_dxgi_hdr(&device_name) {
        Ok(probe) => Some(probe),
        Err(error) => {
            log::debug!(
                "[player][phase4] module=player::phase4 step=dxgi_hdr_probe device={device_name} error={error}"
            );
            None
        }
    };
    let advanced_color = match probe_display_config_advanced_color(&device_name) {
        Ok(probe) => Some(probe),
        Err(error) => {
            log::debug!(
                "[player][phase4] module=player::phase4 step=display_config_advanced_color device={device_name} error={error}"
            );
            None
        }
    };
    HdrProbe {
        dxgi,
        advanced_color,
    }
}

#[cfg(not(windows))]
fn probe_vrr_tearing() -> Result<bool, String> {
    Err("VRR capability probing is only implemented on Windows".to_string())
}

#[cfg(not(windows))]
fn probe_hdr(_hwnd: usize) -> HdrProbe {
    HdrProbe {
        dxgi: None,
        advanced_color: None,
    }
}

static STATE: OnceLock<Phase4State> = OnceLock::new();

fn build_state(hwnd: usize, experiments: DisplayExperiments) -> Phase4State {
    // Zero DXGI/DisplayConfig calls when both switches are OFF.
    if !experiments.any_enabled() {
        return evaluate_state(experiments, None, None);
    }
    let vrr_capability = if experiments.vrr {
        let capability = match probe_vrr_tearing() {
            Ok(tearing_supported) => classify_vrr(Some(tearing_supported)),
            Err(error) => {
                log::debug!(
                    "[player][phase4] module=player::phase4 step=vrr_tearing_probe error={error}"
                );
                classify_vrr(None)
            }
        };
        Some(capability)
    } else {
        None
    };
    let hdr_capability = if experiments.hdr {
        let probe = probe_hdr(hwnd);
        Some(classify_hdr(&probe))
    } else {
        None
    };
    evaluate_state(experiments, vrr_capability, hdr_capability)
}

/// Startup initialization (once): reads the switches, probes only when at
/// least one is ON, logs the switch line (info) and decision line (info for
/// disabled/prepared, warn when an enabled switch was auto-skipped).
pub(crate) fn initialize(hwnd: usize) {
    let experiments = DisplayExperiments::from_env();
    let state = build_state(hwnd, experiments);
    log::info!("{}", log_switches_line(&state.experiments));
    let decision_line = log_decision_line(&state);
    if state_has_auto_skip(&state) {
        log::warn!("{decision_line}");
    } else {
        log::info!("{decision_line}");
    }
    if STATE.set(state).is_err() {
        log::debug!(
            "[player][phase4] module=player::phase4 initialize ignored (state already set)"
        );
    }
}

/// Snapshot of the startup decision; `disabled` defaults before initialize.
/// Read-only diagnostics/future callers; logs and plans are emitted at startup.
#[allow(dead_code)]
pub(crate) fn state() -> Phase4State {
    STATE.get().cloned().unwrap_or_else(Phase4State::disabled)
}

pub(crate) fn vrr_present_plan() -> VrrPresentPlan {
    STATE
        .get()
        .map(|state| state.vrr_plan)
        .unwrap_or_else(VrrPresentPlan::legacy_default)
}

pub(crate) fn hdr_swapchain_plan() -> HdrSwapchainPlan {
    STATE
        .get()
        .map(|state| state.hdr_plan)
        .unwrap_or_else(HdrSwapchainPlan::legacy_default)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn advanced(supported: bool, enabled: bool, force_disabled: bool) -> AdvancedColorProbe {
        AdvancedColorProbe {
            supported,
            enabled,
            wide_color_enforced: false,
            force_disabled,
        }
    }

    fn dxgi(state: DxgiHdrState) -> DxgiHdrProbe {
        DxgiHdrProbe {
            state,
            bits_per_color: 10,
            max_luminance: 1000.0,
            max_full_frame_luminance: 600.0,
        }
    }

    #[test]
    fn env_opt_in_parser_is_strict_and_trimmed_case_insensitive() {
        for raw in ["1", "on", "ON", " true ", "True", "yes", "YES", "\tyes\n"] {
            assert!(parse_opt_in(Some(raw)), "raw={raw:?} must enable");
        }
        for raw in [
            None,
            Some(""),
            Some("   "),
            Some("0"),
            Some("off"),
            Some("OFF"),
            Some("false"),
            Some("no"),
            Some("enabled"),
            Some("y"),
            Some("2"),
            Some("unknown"),
            Some("1 0"),
        ] {
            assert!(!parse_opt_in(raw), "raw={raw:?} must stay disabled");
        }
    }

    #[test]
    fn experiments_from_raw_maps_both_switches_independently() {
        assert_eq!(
            DisplayExperiments::from_raw(None, None),
            DisplayExperiments { vrr: false, hdr: false }
        );
        assert_eq!(
            DisplayExperiments::from_raw(Some("1"), None),
            DisplayExperiments { vrr: true, hdr: false }
        );
        assert_eq!(
            DisplayExperiments::from_raw(None, Some(" yes ")),
            DisplayExperiments { vrr: false, hdr: true }
        );
        assert_eq!(
            DisplayExperiments::from_raw(Some("on"), Some("true")),
            DisplayExperiments { vrr: true, hdr: true }
        );
        assert_eq!(
            DisplayExperiments::from_raw(Some("off"), Some("0")),
            DisplayExperiments { vrr: false, hdr: false }
        );
        assert!(!DisplayExperiments::default().any_enabled());
        assert!(DisplayExperiments { vrr: true, hdr: false }.any_enabled());
        assert!(DisplayExperiments { vrr: false, hdr: true }.any_enabled());
    }

    #[test]
    fn vrr_classification_never_claims_vrr_from_tearing_alone() {
        assert_eq!(classify_vrr(Some(false)), VrrCapability::Unsupported);
        assert_eq!(classify_vrr(None), VrrCapability::Unsupported);
        assert_eq!(
            classify_vrr(Some(true)),
            VrrCapability::Unverified { tearing_supported: true }
        );
    }

    #[test]
    fn hdr_classification_truth_table() {
        let hdr_dxgi = dxgi(DxgiHdrState::HdrPqP2020);
        let sdr_dxgi = dxgi(DxgiHdrState::SdrP709);

        // DXGI G2084_NONE_P2020 alone is Active.
        assert_eq!(
            classify_hdr(&HdrProbe { dxgi: Some(hdr_dxgi), advanced_color: None }),
            HdrCapability::Active {
                pq_p2020: true,
                advanced_color_enabled: false,
                bits_per_color: Some(10),
                max_luminance: Some(1000.0),
                max_full_frame_luminance: Some(600.0),
            }
        );

        // DisplayConfig supported && enabled is Active even when DXGI reports SDR.
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: Some(sdr_dxgi),
                advanced_color: Some(advanced(true, true, false)),
            }),
            HdrCapability::Active {
                pq_p2020: false,
                advanced_color_enabled: true,
                bits_per_color: Some(10),
                max_luminance: Some(1000.0),
                max_full_frame_luminance: Some(600.0),
            }
        );

        // DXGI HDR wins over a conflicting DisplayConfig force-disabled flag.
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: Some(hdr_dxgi),
                advanced_color: Some(advanced(true, false, true)),
            }),
            HdrCapability::Active {
                pq_p2020: true,
                advanced_color_enabled: false,
                bits_per_color: Some(10),
                max_luminance: Some(1000.0),
                max_full_frame_luminance: Some(600.0),
            }
        );

        // Supported but not active: supported && !enabled && !forceDisabled.
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: Some(sdr_dxgi),
                advanced_color: Some(advanced(true, false, false)),
            }),
            HdrCapability::SupportedNotActive
        );
        // DisplayConfig-only SupportedNotActive.
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: None,
                advanced_color: Some(advanced(true, false, false)),
            }),
            HdrCapability::SupportedNotActive
        );

        // Explicit unsupported.
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: Some(sdr_dxgi),
                advanced_color: Some(advanced(false, false, false)),
            }),
            HdrCapability::Unsupported
        );
        // Explicit force-disabled.
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: Some(sdr_dxgi),
                advanced_color: Some(advanced(true, false, true)),
            }),
            HdrCapability::Unsupported
        );
        // Enabled without supported is not Active and resolves to Unsupported.
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: Some(sdr_dxgi),
                advanced_color: Some(advanced(false, true, false)),
            }),
            HdrCapability::Unsupported
        );

        // No conclusive probe data is Unknown, never Active.
        assert_eq!(
            classify_hdr(&HdrProbe { dxgi: None, advanced_color: None }),
            HdrCapability::Unknown
        );
        assert_eq!(
            classify_hdr(&HdrProbe { dxgi: Some(sdr_dxgi), advanced_color: None }),
            HdrCapability::Unknown
        );
        assert_eq!(
            classify_hdr(&HdrProbe {
                dxgi: Some(dxgi(DxgiHdrState::Other)),
                advanced_color: None,
            }),
            HdrCapability::Unknown
        );
    }

    #[test]
    fn vrr_decision_matrix() {
        let caps = [
            VrrCapability::Unsupported,
            VrrCapability::Unverified { tearing_supported: false },
            VrrCapability::Unverified { tearing_supported: true },
            VrrCapability::Supported,
        ];
        for cap in caps {
            assert_eq!(decide_vrr(false, &cap), FeatureDecision::Disabled, "cap={cap:?}");
        }
        assert_eq!(
            decide_vrr(true, &VrrCapability::Unsupported),
            FeatureDecision::AutoSkipped(REASON_VRR_UNSUPPORTED)
        );
        assert_eq!(
            decide_vrr(true, &VrrCapability::Unverified { tearing_supported: true }),
            FeatureDecision::AutoSkipped(REASON_VRR_UNVERIFIED_TEARING_ONLY)
        );
        assert_eq!(
            decide_vrr(true, &VrrCapability::Unverified { tearing_supported: false }),
            FeatureDecision::AutoSkipped(REASON_VRR_UNVERIFIED_TEARING_ONLY)
        );
        assert_eq!(
            decide_vrr(true, &VrrCapability::Supported),
            FeatureDecision::Prepared
        );
    }

    #[test]
    fn tearing_only_capability_is_never_prepared() {
        for cap in [
            VrrCapability::Unsupported,
            VrrCapability::Unverified { tearing_supported: false },
            VrrCapability::Unverified { tearing_supported: true },
        ] {
            for enabled in [false, true] {
                assert_ne!(
                    decide_vrr(enabled, &cap),
                    FeatureDecision::Prepared,
                    "enabled={enabled} cap={cap:?}"
                );
            }
        }
    }

    #[test]
    fn hdr_decision_matrix() {
        let active = HdrCapability::Active {
            pq_p2020: true,
            advanced_color_enabled: true,
            bits_per_color: Some(10),
            max_luminance: Some(1000.0),
            max_full_frame_luminance: Some(600.0),
        };
        let caps = [
            active.clone(),
            HdrCapability::SupportedNotActive,
            HdrCapability::Unsupported,
            HdrCapability::Unknown,
        ];
        for cap in &caps {
            assert_eq!(decide_hdr(false, cap), FeatureDecision::Disabled, "cap={cap:?}");
        }
        assert_eq!(decide_hdr(true, &active), FeatureDecision::Prepared);
        assert_eq!(
            decide_hdr(true, &HdrCapability::SupportedNotActive),
            FeatureDecision::AutoSkipped(REASON_HDR_NOT_ACTIVE)
        );
        assert_eq!(
            decide_hdr(true, &HdrCapability::Unsupported),
            FeatureDecision::AutoSkipped(REASON_HDR_UNSUPPORTED)
        );
        assert_eq!(
            decide_hdr(true, &HdrCapability::Unknown),
            FeatureDecision::AutoSkipped(REASON_HDR_UNKNOWN)
        );
    }

    #[test]
    fn default_plans_are_the_legacy_presentation_path() {
        let vrr = VrrPresentPlan::default();
        assert_eq!(vrr.sync_interval, 1);
        assert!(!vrr.allow_tearing);
        assert!(!vrr.unverified_on_hardware);
        let hdr = HdrSwapchainPlan::default();
        assert_eq!(hdr.format, SwapchainFormatPlan::SdrBgra8);
        assert_eq!(hdr.color_space, None);
        assert!(!hdr.set_color_space);
        assert!(!hdr.unverified_on_hardware);

        // Off and auto-skipped decisions both keep the legacy plans.
        for decision in [
            FeatureDecision::Disabled,
            FeatureDecision::AutoSkipped(REASON_VRR_UNVERIFIED_TEARING_ONLY),
            FeatureDecision::AutoSkipped(REASON_HDR_UNKNOWN),
        ] {
            assert_eq!(VrrPresentPlan::for_decision(&decision), vrr);
            assert_eq!(HdrSwapchainPlan::for_decision(&decision), hdr);
        }
    }

    #[test]
    fn prepared_plans_select_hdr10_and_tearing_but_are_flagged_unverified() {
        let vrr = VrrPresentPlan::for_decision(&FeatureDecision::Prepared);
        assert_eq!(vrr.sync_interval, 0);
        assert!(vrr.allow_tearing);
        assert!(vrr.unverified_on_hardware);

        let hdr = HdrSwapchainPlan::for_decision(&FeatureDecision::Prepared);
        assert_eq!(hdr.format, SwapchainFormatPlan::Hdr10R10G10B10A2);
        assert_eq!(hdr.color_space, Some(HdrColorSpacePlan::G2084NoneP2020));
        assert!(hdr.set_color_space);
        assert!(hdr.unverified_on_hardware);
    }

    #[test]
    fn switches_off_win_over_any_capability_and_produce_no_prepared_plan() {
        let experiments = DisplayExperiments::default();
        let state = evaluate_state(
            experiments,
            Some(VrrCapability::Supported),
            Some(HdrCapability::Active {
                pq_p2020: true,
                advanced_color_enabled: true,
                bits_per_color: Some(10),
                max_luminance: None,
                max_full_frame_luminance: None,
            }),
        );
        assert_eq!(state.vrr_decision, FeatureDecision::Disabled);
        assert_eq!(state.hdr_decision, FeatureDecision::Disabled);
        assert_eq!(state.vrr_plan, VrrPresentPlan::legacy_default());
        assert_eq!(state.hdr_plan, HdrSwapchainPlan::legacy_default());
    }

    #[test]
    fn enabled_state_selects_prepared_only_for_supported_capabilities() {
        let hdr_active = HdrCapability::Active {
            pq_p2020: true,
            advanced_color_enabled: true,
            bits_per_color: Some(10),
            max_luminance: Some(1000.0),
            max_full_frame_luminance: Some(600.0),
        };

        let vrr_prepared = evaluate_state(
            DisplayExperiments { vrr: true, hdr: false },
            Some(VrrCapability::Supported),
            None,
        );
        assert_eq!(vrr_prepared.vrr_decision, FeatureDecision::Prepared);
        assert!(vrr_prepared.vrr_plan.allow_tearing);
        assert_eq!(vrr_prepared.vrr_plan.sync_interval, 0);
        assert!(vrr_prepared.vrr_plan.unverified_on_hardware);
        assert_eq!(vrr_prepared.hdr_plan, HdrSwapchainPlan::legacy_default());
        assert_eq!(vrr_prepared.hdr_decision, FeatureDecision::Disabled);

        let hdr_prepared = evaluate_state(
            DisplayExperiments { vrr: false, hdr: true },
            None,
            Some(hdr_active),
        );
        assert_eq!(hdr_prepared.hdr_decision, FeatureDecision::Prepared);
        assert_eq!(
            hdr_prepared.hdr_plan.format,
            SwapchainFormatPlan::Hdr10R10G10B10A2
        );
        assert!(hdr_prepared.hdr_plan.set_color_space);
        assert!(hdr_prepared.hdr_plan.unverified_on_hardware);
        assert_eq!(hdr_prepared.vrr_plan, VrrPresentPlan::legacy_default());
        assert_eq!(hdr_prepared.vrr_decision, FeatureDecision::Disabled);

        let vrr_tearing = evaluate_state(
            DisplayExperiments { vrr: true, hdr: false },
            Some(VrrCapability::Unverified { tearing_supported: true }),
            None,
        );
        assert_eq!(
            vrr_tearing.vrr_decision,
            FeatureDecision::AutoSkipped(REASON_VRR_UNVERIFIED_TEARING_ONLY)
        );
        assert_eq!(vrr_tearing.vrr_plan, VrrPresentPlan::legacy_default());
    }

    #[test]
    fn log_lines_are_stable_and_tagged_unverified_on_hardware() {
        let switches_off = log_switches_line(&DisplayExperiments::default());
        for token in [
            "[player][phase4]",
            "module=player::phase4",
            "switches",
            "vrr=off",
            "hdr=off",
            "unverified_on_hardware=true",
        ] {
            assert!(switches_off.contains(token), "line={switches_off} token={token}");
        }

        let switches_on = log_switches_line(&DisplayExperiments { vrr: true, hdr: true });
        assert!(switches_on.contains("vrr=on"), "line={switches_on}");
        assert!(switches_on.contains("hdr=on"), "line={switches_on}");

        let disabled_line = log_decision_line(&Phase4State::disabled());
        for token in [
            "[player][phase4]",
            "module=player::phase4",
            "decision",
            "vrr=disabled",
            "vrr_reason=none",
            "hdr=disabled",
            "hdr_reason=none",
            "vrr_capability=not_probed",
            "hdr_capability=not_probed",
            "tearing_supported=unknown",
            "per_monitor_vrr_verified=false",
            "vrr_plan=legacy_sync1",
            "hdr_plan=legacy_sdr_bgra8",
            "unverified_on_hardware=true",
        ] {
            assert!(disabled_line.contains(token), "line={disabled_line} token={token}");
        }

        let vrr_tearing_state = evaluate_state(
            DisplayExperiments { vrr: true, hdr: false },
            Some(VrrCapability::Unverified { tearing_supported: true }),
            None,
        );
        let skip_line = log_decision_line(&vrr_tearing_state);
        for token in [
            "vrr=auto_skipped",
            "vrr_reason=vrr_unverified_tearing_only",
            "hdr=disabled",
            "vrr_capability=unverified_tearing_supported",
            "hdr_capability=not_probed",
            "tearing_supported=true",
            "per_monitor_vrr_verified=false",
            "vrr_plan=legacy_sync1",
            "hdr_plan=legacy_sdr_bgra8",
            "unverified_on_hardware=true",
        ] {
            assert!(skip_line.contains(token), "line={skip_line} token={token}");
        }
        assert!(state_has_auto_skip(&vrr_tearing_state));

        let hdr_active = HdrCapability::Active {
            pq_p2020: true,
            advanced_color_enabled: true,
            bits_per_color: Some(10),
            max_luminance: Some(1000.0),
            max_full_frame_luminance: Some(600.0),
        };
        let prepared = evaluate_state(
            DisplayExperiments { vrr: true, hdr: true },
            Some(VrrCapability::Supported),
            Some(hdr_active),
        );
        let prepared_line = log_decision_line(&prepared);
        for token in [
            "vrr=prepared",
            "hdr=prepared",
            "vrr_capability=supported",
            "hdr_capability=active",
            "tearing_supported=supported",
            "per_monitor_vrr_verified=false",
            "vrr_plan=tearing_sync0_unverified",
            "hdr_plan=hdr10_r10g10b10a2_unverified",
            "unverified_on_hardware=true",
        ] {
            assert!(prepared_line.contains(token), "line={prepared_line} token={token}");
        }
        assert!(!state_has_auto_skip(&prepared));
    }
}
