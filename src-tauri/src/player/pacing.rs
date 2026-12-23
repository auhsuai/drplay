//! Playback pacing policy for the in-process libmpv engine.
//!
//! DrPlay presents through its own asynchronous DirectComposition pipeline,
//! which cannot provide the vsync-blocked presentation mpv's `display-*`
//! sync modes require. Playback therefore uses audio-master sync
//! (`video-sync=audio`): audio timing drives A/V sync and video frames are
//! presented as mpv produces them. The monitor refresh rate is still detected
//! at runtime (Win32 DisplayConfig, preferring the target mode's vSyncFreq
//! rational; EnumDisplaySettings is a last-resort whole-Hz fallback) and
//! logged at info for diagnosis. There is no fixed fallback rate and
//! `display-fps-override` is never written.

use std::time::Duration;

use serde_json::Value;

pub(crate) const VIDEO_SYNC_PROPERTY: &str = "video-sync";
pub(crate) const INTERPOLATION_PROPERTY: &str = "interpolation";
pub(crate) const AUDIO_PITCH_PROPERTY: &str = "audio-pitch-correction";
pub(crate) const DISPLAY_FPS_OVERRIDE_PROPERTY: &str = "display-fps-override";
pub(crate) const DISPLAY_FPS_PROPERTY: &str = "display-fps";

pub(crate) const VIDEO_SYNC_AUDIO: &str = "audio";
pub(crate) const INTERPOLATION_DISABLED: &str = "no";
pub(crate) const AUDIO_PITCH_CORRECTION_ENABLED: &str = "yes";

/// The pacing options shared by the libmpv engine and the legacy sidecar.
pub(crate) const PACING_ENGINE_OPTIONS: &[(&str, &str)] = &[
    (VIDEO_SYNC_PROPERTY, VIDEO_SYNC_AUDIO),
    (INTERPOLATION_PROPERTY, INTERPOLATION_DISABLED),
    (AUDIO_PITCH_PROPERTY, AUDIO_PITCH_CORRECTION_ENABLED),
];

/// Minimum refresh-rate delta that counts as a real change (coalesces
/// sensor/rounding jitter around the same mode).
pub(crate) const REFRESH_EPSILON_HZ: f64 = 0.01;

/// Low-frequency refresh poll interval (the event loop also waits with a 1s
/// timeout, so a refresh change lands within the 1-2s window).
pub(crate) const PACING_POLL_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PacingPlan {
    pub(crate) video_sync: &'static str,
}

impl PacingPlan {
    /// Every refresh rate (or none) uses audio-master sync: display-* sync
    /// modes require vsync-blocked presentation that the async DComp present
    /// cannot supply, and driving mpv's display clock from it caused audio lag.
    /// Phase 4 preview VRR is off by default and, even behind its explicit
    /// switch + a future verified capability, keeps `video-sync=audio`
    /// (conservative; no unverified move to display-resample; mpv #12338/#6137).
    pub(crate) fn for_refresh(_raw: Option<f64>) -> Self {
        Self { video_sync: VIDEO_SYNC_AUDIO }
    }
}

fn is_valid_refresh(raw: Option<f64>) -> bool {
    raw.is_some_and(|fps| fps.is_finite() && fps > 0.0)
}

/// Convert a Win32 DISPLAYCONFIG_RATIONAL refresh rate; zero denominators and
/// zero/non-finite rates are rejected instead of falling back to a default.
pub(crate) fn refresh_rate_from_rational(numerator: u32, denominator: u32) -> Option<f64> {
    if denominator == 0 {
        return None;
    }
    let fps = f64::from(numerator) / f64::from(denominator);
    is_valid_refresh(Some(fps)).then_some(fps)
}

/// Prefer the target mode's `vSyncFreq` rational when valid (mpv's
/// win32/displayconfig.c does this; path `refreshRate` can be stale/rounded),
/// falling back to the path `refreshRate` rational.
pub(crate) fn select_refresh_rate(
    mode_vsync: Option<(u32, u32)>,
    path_refresh: Option<(u32, u32)>,
) -> Option<f64> {
    mode_vsync
        .and_then(|(numerator, denominator)| refresh_rate_from_rational(numerator, denominator))
        .or_else(|| {
            path_refresh.and_then(|(numerator, denominator)| {
                refresh_rate_from_rational(numerator, denominator)
            })
        })
}

pub(crate) fn format_refresh_override(fps: f64) -> String {
    let rounded = (fps * 1000.0).round() / 1000.0;
    let mut text = format!("{rounded:.3}");
    while text.ends_with('0') {
        text.pop();
    }
    if text.ends_with('.') {
        text.pop();
    }
    text
}

pub(crate) fn normalize_mpv_choice(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Bool(true) => Some(AUDIO_PITCH_CORRECTION_ENABLED.to_string()),
        Value::Bool(false) => Some(INTERPOLATION_DISABLED.to_string()),
        _ => None,
    }
}

pub(crate) fn value_as_f64(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct EffectivePacing {
    pub(crate) video_sync: String,
    pub(crate) interpolation: String,
    pub(crate) audio_pitch_correction: String,
    pub(crate) display_fps: Option<f64>,
    pub(crate) mpv_display_fps: Option<f64>,
    pub(crate) override_fps: Option<f64>,
}

impl EffectivePacing {
    pub(crate) fn from_plan(plan: &PacingPlan, display_fps: Option<f64>) -> Self {
        Self {
            video_sync: plan.video_sync.to_string(),
            interpolation: INTERPOLATION_DISABLED.to_string(),
            audio_pitch_correction: AUDIO_PITCH_CORRECTION_ENABLED.to_string(),
            display_fps,
            mpv_display_fps: None,
            override_fps: None,
        }
    }

    pub(crate) fn log_line(&self) -> String {
        format!(
            "module=player::pacing effective video-sync={} interpolation={} audio-pitch-correction={} display_fps={} mpv_display_fps={} override={}",
            self.video_sync,
            self.interpolation,
            self.audio_pitch_correction,
            format_optional_fps(self.display_fps),
            format_optional_fps(self.mpv_display_fps),
            match self.override_fps {
                Some(fps) => format_refresh_override(fps),
                None => "none".to_string(),
            },
        )
    }
}

fn format_optional_fps(fps: Option<f64>) -> String {
    match fps {
        Some(fps) => format_refresh_override(fps),
        None => "unavailable".to_string(),
    }
}

#[cfg(windows)]
fn wide_buffer_to_string(raw: &[u16]) -> String {
    let length = raw.iter().position(|unit| *unit == 0).unwrap_or(raw.len());
    String::from_utf16_lossy(&raw[..length])
}

#[cfg(windows)]
fn detect_refresh_from_display_config(device_name: &str) -> Result<f64, String> {
    use windows::Win32::Devices::Display::{
        DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
        DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_HEADER,
        DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_MODE_INFO_TYPE_TARGET, DISPLAYCONFIG_PATH_INFO,
        DISPLAYCONFIG_SOURCE_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
    };
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Graphics::Gdi::DISPLAYCONFIG_PATH_ACTIVE;

    let mut path_count = 0u32;
    let mut mode_count = 0u32;
    let status = unsafe {
        GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
    };
    if status != ERROR_SUCCESS {
        return Err(format!("GetDisplayConfigBufferSizes failed (win32 error {})", status.0));
    }
    let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
    let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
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
        return Err(format!("QueryDisplayConfig failed (win32 error {})", status.0));
    }
    paths.truncate(path_count as usize);

    let mut found: Option<f64> = None;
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
        let result = unsafe {
            DisplayConfigGetDeviceInfo(
                &mut source_name.header as *mut DISPLAYCONFIG_DEVICE_INFO_HEADER,
            )
        };
        if result != 0 {
            log::debug!(
                "[player][pacing] module=player::pacing DisplayConfigGetDeviceInfo failed for {device_name} (result {result}); skipping path"
            );
            continue;
        }
        let path_device = wide_buffer_to_string(&source_name.viewGdiDeviceName);
        if !path_device.eq_ignore_ascii_case(device_name) {
            continue;
        }
        let path_refresh = (
            path.targetInfo.refreshRate.Numerator,
            path.targetInfo.refreshRate.Denominator,
        );
        let mode_vsync = {
            // SAFETY: modeInfoIdx is a plain union field of the queried path.
            let mode_index = unsafe { path.targetInfo.Anonymous.modeInfoIdx } as usize;
            modes.get(mode_index).and_then(|mode| {
                if mode.infoType != DISPLAYCONFIG_MODE_INFO_TYPE_TARGET {
                    return None;
                }
                // SAFETY: infoType == TARGET means targetMode is the active union member.
                let vsync = unsafe { mode.Anonymous.targetMode.targetVideoSignalInfo.vSyncFreq };
                Some((vsync.Numerator, vsync.Denominator))
            })
        };
        let Some(fps) = select_refresh_rate(mode_vsync, Some(path_refresh)) else {
            log::debug!(
                "[player][pacing] module=player::pacing DisplayConfig path for {device_name} has no valid refresh rate (mode={mode_vsync:?}, path={path_refresh:?}); skipping"
            );
            continue;
        };
        found = Some(match found {
            Some(current) => current.min(fps),
            None => fps,
        });
    }
    match found {
        Some(fps) => Ok(fps),
        None => Err(format!("no active DisplayConfig path matched {device_name}")),
    }
}

#[cfg(windows)]
fn detect_refresh_from_current_mode(device_name_wide: &[u16]) -> Result<f64, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::GetLastError;
    use windows::Win32::Graphics::Gdi::{EnumDisplaySettingsW, DEVMODEW, ENUM_CURRENT_SETTINGS};

    let mut devmode = DEVMODEW {
        dmSize: std::mem::size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    let ok = unsafe {
        EnumDisplaySettingsW(PCWSTR(device_name_wide.as_ptr()), ENUM_CURRENT_SETTINGS, &mut devmode)
    };
    if !ok.as_bool() {
        let error = unsafe { GetLastError() };
        return Err(format!("EnumDisplaySettingsW failed (win32 error {})", error.0));
    }
    let hz = f64::from(devmode.dmDisplayFrequency);
    // Last-resort fallback: dmDisplayFrequency is whole Hz (fractional modes
    // like 59.94 round to 60). Per Windows docs, 0 or 1 represent the hardware
    // default, not a measured mode.
    if !is_valid_refresh(Some(hz)) || hz <= 1.0 {
        return Err(format!("EnumDisplaySettingsW reported non-current refresh rate {hz} Hz"));
    }
    Ok(hz)
}

#[cfg(windows)]
pub(crate) fn detect_refresh_rate(hwnd: usize) -> Result<f64, String> {
    use windows::Win32::Foundation::{GetLastError, HWND};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
    };

    if hwnd == 0 {
        return Err("cannot detect display refresh: window handle is 0".to_string());
    }
    let monitor = unsafe {
        MonitorFromWindow(HWND(hwnd as *mut core::ffi::c_void), MONITOR_DEFAULTTONEAREST)
    };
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
    let monitor_ok = unsafe { GetMonitorInfoW(monitor, &mut monitor_info.monitorInfo) };
    if !monitor_ok.as_bool() {
        let error = unsafe { GetLastError() };
        return Err(format!("GetMonitorInfoW({hwnd}) failed (win32 error {})", error.0));
    }
    if !monitor_info.szDevice.contains(&0) {
        return Err(format!("GetMonitorInfoW({hwnd}) returned an unterminated device name"));
    }
    let device_name = wide_buffer_to_string(&monitor_info.szDevice);
    if device_name.is_empty() {
        return Err(format!("GetMonitorInfoW({hwnd}) returned an empty device name"));
    }

    match detect_refresh_from_display_config(&device_name) {
        Ok(fps) => Ok(fps),
        Err(display_config_error) => {
            log::debug!(
                "[player][pacing] module=player::pacing DisplayConfig failed for {device_name}: {display_config_error}; falling back to EnumDisplaySettingsW (whole-Hz)"
            );
            match detect_refresh_from_current_mode(&monitor_info.szDevice) {
                Ok(fps) => Ok(fps),
                Err(mode_error) => Err(format!(
                    "display refresh detection failed for {device_name} (hwnd {hwnd}): display config: {display_config_error}; current mode: {mode_error}"
                )),
            }
        }
    }
}

#[cfg(not(windows))]
pub(crate) fn detect_refresh_rate(_hwnd: usize) -> Result<f64, String> {
    Err("display refresh detection is only implemented on Windows".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const REPRESENTATIVE_REFRESH_RATES: &[(f64, &str)] = &[
        (60.0, "60"),
        (59.94, "59.94"),
        (75.0, "75"),
        (120.0, "120"),
        (144.0, "144"),
        (165.0, "165"),
        (240.0, "240"),
        (59.94005994005994, "59.94"),
        (119.88, "119.88"),
    ];

    #[test]
    fn pacing_engine_options_are_audio_master_without_override() {
        assert_eq!(
            PACING_ENGINE_OPTIONS,
            &[
                (VIDEO_SYNC_PROPERTY, VIDEO_SYNC_AUDIO),
                (INTERPOLATION_PROPERTY, INTERPOLATION_DISABLED),
                (AUDIO_PITCH_PROPERTY, AUDIO_PITCH_CORRECTION_ENABLED),
            ]
        );
        for forbidden in ["display-fps", "display-fps-override"] {
            assert!(
                !PACING_ENGINE_OPTIONS.iter().any(|(name, _)| *name == forbidden),
                "{forbidden} must never be pinned in engine options"
            );
        }
    }

    #[test]
    fn every_refresh_rate_selects_audio_sync_with_accurate_display_log() {
        for &(fps, expected_display) in REPRESENTATIVE_REFRESH_RATES {
            let plan = PacingPlan::for_refresh(Some(fps));
            assert_eq!(plan.video_sync, VIDEO_SYNC_AUDIO, "fps={fps}");
            let line = EffectivePacing::from_plan(&plan, Some(fps)).log_line();
            for expected in [
                "module=player::pacing",
                "video-sync=audio",
                "interpolation=no",
                "audio-pitch-correction=yes",
                &format!("display_fps={expected_display}"),
                "override=none",
            ] {
                assert!(
                    line.contains(expected),
                    "fps={fps} line={line} expected {expected}"
                );
            }
        }
    }

    #[test]
    fn unavailable_or_invalid_refresh_keeps_audio_without_default_rate() {
        for raw in [
            None,
            Some(0.0),
            Some(-1.0),
            Some(f64::NAN),
            Some(f64::INFINITY),
            Some(f64::NEG_INFINITY),
        ] {
            let plan = PacingPlan::for_refresh(raw);
            assert_eq!(plan.video_sync, VIDEO_SYNC_AUDIO, "raw={raw:?}");
            let line = EffectivePacing::from_plan(&plan, None).log_line();
            assert!(line.contains("video-sync=audio"), "raw={raw:?} line={line}");
            assert!(
                line.contains("display_fps=unavailable"),
                "raw={raw:?} line={line}"
            );
            assert!(line.contains("override=none"), "raw={raw:?} line={line}");
            for forbidden in ["display_fps=60", "override=60", "override=59"] {
                assert!(
                    !line.contains(forbidden),
                    "raw={raw:?} line={line} must not contain {forbidden}"
                );
            }
        }
    }

    #[test]
    fn no_hardcoded_default_refresh_rate_is_assumed() {
        let source = include_str!("pacing.rs");
        let production = source.split("#[cfg(test)]").next().expect("test module marker");
        for forbidden in ["60.0", "60.0f64", "\"60\"", "= 60", "60Hz"] {
            assert!(
                !production.contains(forbidden),
                "production pacing code must not hardcode {forbidden}"
            );
        }
    }

    #[test]
    fn override_formatting_preserves_fractional_refresh_rates() {
        assert_eq!(format_refresh_override(60.0), "60");
        assert_eq!(format_refresh_override(59.94), "59.94");
        assert_eq!(format_refresh_override(59.94005994005994), "59.94");
        assert_eq!(format_refresh_override(144.0), "144");
        assert_eq!(format_refresh_override(165.0), "165");
        assert_eq!(format_refresh_override(119.88), "119.88");
    }

    #[test]
    fn effective_pacing_log_line_carries_all_effective_values() {
        let effective = EffectivePacing {
            video_sync: "audio".to_string(),
            interpolation: "no".to_string(),
            audio_pitch_correction: "yes".to_string(),
            display_fps: Some(59.94),
            mpv_display_fps: None,
            override_fps: None,
        };
        let line = effective.log_line();
        for expected in [
            "module=player::pacing",
            "video-sync=audio",
            "interpolation=no",
            "audio-pitch-correction=yes",
            "display_fps=59.94",
            "mpv_display_fps=unavailable",
            "override=none",
        ] {
            assert!(line.contains(expected), "line={line} expected {expected}");
        }

        let fallback = EffectivePacing {
            video_sync: "audio".to_string(),
            interpolation: "no".to_string(),
            audio_pitch_correction: "yes".to_string(),
            display_fps: None,
            mpv_display_fps: None,
            override_fps: None,
        };
        let fallback_line = fallback.log_line();
        assert!(fallback_line.contains("display_fps=unavailable"), "{fallback_line}");
        assert!(fallback_line.contains("override=none"), "{fallback_line}");
    }

    #[test]
    fn refresh_selection_prefers_mode_vsync_over_path_rate() {
        for (mode, path, expected) in [
            (Some((60000, 1001)), Some((60, 1)), 60000.0 / 1001.0),
            (Some((120, 1)), Some((60, 1)), 120.0),
            (Some((75, 1)), Some((60, 1)), 75.0),
            (Some((144, 1)), Some((60, 1)), 144.0),
            (Some((165, 1)), Some((60, 1)), 165.0),
            (Some((240, 1)), Some((60, 1)), 240.0),
            (Some((60000, 1001)), None, 60000.0 / 1001.0),
        ] {
            match select_refresh_rate(mode, path) {
                Some(fps) => assert!(
                    (fps - expected).abs() < 0.000_001,
                    "mode={mode:?} path={path:?} fps={fps} expected={expected}"
                ),
                None => panic!("mode={mode:?} path={path:?} must select {expected}"),
            }
        }
    }

    #[test]
    fn refresh_selection_falls_back_to_path_when_mode_invalid() {
        for (mode, path, expected) in [
            (Some((0, 0)), Some((60000, 1001)), 60000.0 / 1001.0),
            (Some((60000, 0)), Some((60000, 1001)), 60000.0 / 1001.0),
            (Some((0, 1)), Some((120, 1)), 120.0),
            (None, Some((144, 1)), 144.0),
            (None, Some((75, 1)), 75.0),
        ] {
            match select_refresh_rate(mode, path) {
                Some(fps) => assert!(
                    (fps - expected).abs() < 0.000_001,
                    "mode={mode:?} path={path:?} fps={fps} expected={expected}"
                ),
                None => panic!("mode={mode:?} path={path:?} must fall back to {expected}"),
            }
        }
    }

    #[test]
    fn refresh_selection_rejects_zero_and_invalid_rationals() {
        for (mode, path) in [
            (None, None),
            (Some((0, 0)), Some((0, 0))),
            (Some((60, 0)), Some((60, 0))),
            (Some((0, 1)), Some((0, 1001))),
            (Some((60000, 0)), Some((0, 0))),
        ] {
            assert_eq!(
                select_refresh_rate(mode, path),
                None,
                "mode={mode:?} path={path:?} must be rejected"
            );
        }
    }

    #[test]
    fn refresh_rational_formats_expected_rates() {
        for (numerator, denominator, expected) in [
            (60, 1, 60.0),
            (60000, 1001, 59.94005994005994),
            (75, 1, 75.0),
            (120, 1, 120.0),
            (144, 1, 144.0),
            (165, 1, 165.0),
            (240, 1, 240.0),
        ] {
            let fps = refresh_rate_from_rational(numerator, denominator)
                .unwrap_or_else(|| panic!("{numerator}/{denominator} must be valid"));
            assert!((fps - expected).abs() < 0.000_001, "fps={fps} expected={expected}");
        }
        assert_eq!(refresh_rate_from_rational(60, 0), None, "zero denominator");
        assert_eq!(refresh_rate_from_rational(0, 1), None, "zero refresh");
    }

    #[test]
    fn mpv_choice_normalization_accepts_strings_and_flags() {
        assert_eq!(normalize_mpv_choice(&json!("audio")).as_deref(), Some("audio"));
        assert_eq!(normalize_mpv_choice(&json!(false)).as_deref(), Some("no"));
        assert_eq!(normalize_mpv_choice(&json!(true)).as_deref(), Some("yes"));
        assert_eq!(normalize_mpv_choice(&json!(null)), None);
    }
}
