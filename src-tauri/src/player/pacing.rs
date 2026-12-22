//! Playback pacing policy for the in-process libmpv engine.
//!
//! Display-synchronized playback resamples audio to the real refresh rate of
//! the monitor hosting the video surface. The rate is measured at runtime by
//! the platform layer (Win32 DisplayConfig/EnumDisplaySettings); there is no
//! fixed fallback rate. When no valid rate is available the policy falls back
//! to `video-sync=audio` and clears `display-fps-override`.

use std::time::Duration;

use serde_json::Value;

pub(crate) const VIDEO_SYNC_PROPERTY: &str = "video-sync";
pub(crate) const INTERPOLATION_PROPERTY: &str = "interpolation";
pub(crate) const AUDIO_PITCH_PROPERTY: &str = "audio-pitch-correction";
pub(crate) const DISPLAY_FPS_OVERRIDE_PROPERTY: &str = "display-fps-override";
pub(crate) const DISPLAY_FPS_PROPERTY: &str = "display-fps";

pub(crate) const VIDEO_SYNC_DISPLAY_RESAMPLE: &str = "display-resample";
pub(crate) const VIDEO_SYNC_AUDIO: &str = "audio";
pub(crate) const INTERPOLATION_DISABLED: &str = "no";
pub(crate) const AUDIO_PITCH_CORRECTION_ENABLED: &str = "yes";

/// The pacing options shared by the libmpv engine and the legacy sidecar.
pub(crate) const PACING_ENGINE_OPTIONS: &[(&str, &str)] = &[
    (VIDEO_SYNC_PROPERTY, VIDEO_SYNC_DISPLAY_RESAMPLE),
    (INTERPOLATION_PROPERTY, INTERPOLATION_DISABLED),
    (AUDIO_PITCH_PROPERTY, AUDIO_PITCH_CORRECTION_ENABLED),
];

/// Minimum refresh-rate delta that counts as a real change (coalesces
/// sensor/rounding jitter around the same mode).
pub(crate) const REFRESH_EPSILON_HZ: f64 = 0.01;

/// Low-frequency refresh poll interval (the event loop also waits with a 1s
/// timeout, so a refresh change lands within the 1-2s window).
pub(crate) const PACING_POLL_INTERVAL: Duration = Duration::from_secs(1);

/// Value written to `display-fps-override` to clear an override: mpv treats
/// `<= 0` as "use the automatically detected display rate".
pub(crate) const OVERRIDE_CLEAR_VALUE: &str = "0";

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PacingPlan {
    pub(crate) video_sync: &'static str,
    pub(crate) override_fps: Option<f64>,
}

impl PacingPlan {
    pub(crate) fn for_refresh(raw: Option<f64>) -> Self {
        match raw.filter(|fps| is_valid_refresh(Some(*fps))) {
            Some(fps) => Self {
                video_sync: VIDEO_SYNC_DISPLAY_RESAMPLE,
                override_fps: Some(fps),
            },
            None => Self { video_sync: VIDEO_SYNC_AUDIO, override_fps: None },
        }
    }
}

fn is_valid_refresh(raw: Option<f64>) -> bool {
    raw.is_some_and(|fps| fps.is_finite() && fps > 0.0)
}

fn override_matches(current: Option<f64>, target: Option<f64>) -> bool {
    match (current, target) {
        (Some(current), Some(target)) => (current - target).abs() <= REFRESH_EPSILON_HZ,
        (None, None) => true,
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[allow(dead_code)] // full reducer event vocabulary; the poller emits a subset today
pub(crate) enum PacingEvent {
    MonitorMoved(Option<f64>),
    FullscreenChanged(Option<f64>),
    RefreshChanged(Option<f64>),
    Unknown,
}

impl PacingEvent {
    fn refresh(self) -> Option<f64> {
        match self {
            PacingEvent::MonitorMoved(raw)
            | PacingEvent::FullscreenChanged(raw)
            | PacingEvent::RefreshChanged(raw) => raw,
            PacingEvent::Unknown => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PacingCommand {
    SetProperty { name: &'static str, value: String },
}

impl PacingCommand {
    pub(crate) fn name_value(&self) -> (&'static str, &str) {
        match self {
            PacingCommand::SetProperty { name, value } => (*name, value.as_str()),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PacingPolicy {
    plan: PacingPlan,
}

impl PacingPolicy {
    pub(crate) fn new() -> Self {
        Self {
            plan: PacingPlan {
                video_sync: VIDEO_SYNC_DISPLAY_RESAMPLE,
                override_fps: None,
            },
        }
    }

    pub(crate) fn plan(&self) -> PacingPlan {
        self.plan
    }

    pub(crate) fn apply(&mut self, event: PacingEvent) -> Vec<PacingCommand> {
        let target = PacingPlan::for_refresh(event.refresh());
        self.transition_to(target)
    }

    pub(crate) fn force_audio_fallback(&mut self) -> Vec<PacingCommand> {
        self.transition_to(PacingPlan::for_refresh(None))
    }

    fn transition_to(&mut self, target: PacingPlan) -> Vec<PacingCommand> {
        let mut commands = Vec::new();
        if target.video_sync != self.plan.video_sync {
            commands.push(PacingCommand::SetProperty {
                name: VIDEO_SYNC_PROPERTY,
                value: target.video_sync.to_string(),
            });
            self.plan.video_sync = target.video_sync;
        }
        if !override_matches(self.plan.override_fps, target.override_fps) {
            let value = match target.override_fps {
                Some(fps) => format_refresh_override(fps),
                None => OVERRIDE_CLEAR_VALUE.to_string(),
            };
            commands.push(PacingCommand::SetProperty {
                name: DISPLAY_FPS_OVERRIDE_PROPERTY,
                value,
            });
            self.plan.override_fps = target.override_fps;
        }
        commands
    }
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
            override_fps: plan.override_fps,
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
        DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SOURCE_DEVICE_NAME,
        QDC_ONLY_ACTIVE_PATHS,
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
        let refresh = path.targetInfo.refreshRate;
        if refresh.Denominator == 0 {
            log::debug!(
                "[player][pacing] module=player::pacing DisplayConfig path for {device_name} has a zero denominator; skipping"
            );
            continue;
        }
        let fps = f64::from(refresh.Numerator) / f64::from(refresh.Denominator);
        if is_valid_refresh(Some(fps)) {
            found = Some(match found {
                Some(current) => current.min(fps),
                None => fps,
            });
        }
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
    // Per Windows docs, 0 or 1 represent the hardware default, not a measured mode.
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
        Err(display_config_error) => match detect_refresh_from_current_mode(&monitor_info.szDevice)
        {
            Ok(fps) => Ok(fps),
            Err(mode_error) => Err(format!(
                "display refresh detection failed for {device_name} (hwnd {hwnd}): display config: {display_config_error}; current mode: {mode_error}"
            )),
        },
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

    fn set(name: &'static str, value: &str) -> PacingCommand {
        PacingCommand::SetProperty { name, value: value.to_string() }
    }

    #[test]
    fn valid_refresh_rates_select_display_resample_with_override() {
        for (fps, expected) in [
            (60.0, "60"),
            (59.94, "59.94"),
            (75.0, "75"),
            (120.0, "120"),
            (144.0, "144"),
            (165.0, "165"),
            (240.0, "240"),
            (59.94005994005994, "59.94"),
            (119.88, "119.88"),
        ] {
            let plan = PacingPlan::for_refresh(Some(fps));
            assert_eq!(plan.video_sync, VIDEO_SYNC_DISPLAY_RESAMPLE, "fps={fps}");
            assert_eq!(plan.override_fps, Some(fps), "fps={fps}");

            let mut policy = PacingPolicy::new();
            let commands = policy.apply(PacingEvent::RefreshChanged(Some(fps)));
            assert_eq!(
                commands,
                vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, expected)],
                "fps={fps}"
            );
            assert_eq!(policy.plan(), plan, "fps={fps}");
        }
    }

    #[test]
    fn unavailable_or_invalid_refresh_falls_back_to_audio_without_override() {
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
            assert_eq!(plan.override_fps, None, "raw={raw:?}");

            let mut policy = PacingPolicy::new();
            let commands = policy.apply(PacingEvent::RefreshChanged(raw));
            assert_eq!(
                commands,
                vec![set(VIDEO_SYNC_PROPERTY, VIDEO_SYNC_AUDIO)],
                "raw={raw:?}"
            );
        }
    }

    #[test]
    fn monitor_move_and_fullscreen_events_use_their_refresh_payload() {
        for event in [
            PacingEvent::MonitorMoved(Some(75.0)),
            PacingEvent::FullscreenChanged(Some(75.0)),
        ] {
            let mut policy = PacingPolicy::new();
            let commands = policy.apply(event);
            assert_eq!(commands, vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, "75")]);
            assert_eq!(policy.plan().video_sync, VIDEO_SYNC_DISPLAY_RESAMPLE);
            assert_eq!(policy.plan().override_fps, Some(75.0));
        }
    }

    #[test]
    fn duplicate_or_epsilon_close_refresh_emits_nothing() {
        let mut policy = PacingPolicy::new();
        assert_eq!(
            policy.apply(PacingEvent::RefreshChanged(Some(60.0))),
            vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, "60")]
        );
        assert!(policy.apply(PacingEvent::RefreshChanged(Some(60.0))).is_empty());
        assert!(policy.apply(PacingEvent::RefreshChanged(Some(60.004))).is_empty());
        assert!(policy.apply(PacingEvent::MonitorMoved(Some(60.009))).is_empty());
        assert_eq!(
            policy.plan().override_fps,
            Some(60.0),
            "coalesced duplicate keeps the applied value"
        );
    }

    #[test]
    fn refresh_change_emits_exactly_one_update() {
        let mut policy = PacingPolicy::new();
        assert_eq!(
            policy.apply(PacingEvent::RefreshChanged(Some(60.0))),
            vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, "60")]
        );
        assert_eq!(
            policy.apply(PacingEvent::RefreshChanged(Some(144.0))),
            vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, "144")]
        );
        assert_eq!(policy.plan().override_fps, Some(144.0));
        assert_eq!(policy.plan().video_sync, VIDEO_SYNC_DISPLAY_RESAMPLE);
    }

    #[test]
    fn unknown_after_known_clears_override_and_sets_audio() {
        let mut policy = PacingPolicy::new();
        assert_eq!(
            policy.apply(PacingEvent::RefreshChanged(Some(60.0))),
            vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, "60")]
        );
        assert_eq!(
            policy.apply(PacingEvent::Unknown),
            vec![
                set(VIDEO_SYNC_PROPERTY, VIDEO_SYNC_AUDIO),
                set(DISPLAY_FPS_OVERRIDE_PROPERTY, "0"),
            ]
        );
        assert_eq!(policy.plan().video_sync, VIDEO_SYNC_AUDIO);
        assert_eq!(policy.plan().override_fps, None);
        assert!(
            policy.apply(PacingEvent::Unknown).is_empty(),
            "repeated unknown emits nothing"
        );
        assert_eq!(
            policy.apply(PacingEvent::RefreshChanged(Some(120.0))),
            vec![
                set(VIDEO_SYNC_PROPERTY, VIDEO_SYNC_DISPLAY_RESAMPLE),
                set(DISPLAY_FPS_OVERRIDE_PROPERTY, "120"),
            ]
        );
    }

    #[test]
    fn vrr_reported_refresh_is_used_as_is() {
        let mut policy = PacingPolicy::new();
        assert_eq!(
            policy.apply(PacingEvent::RefreshChanged(Some(165.0))),
            vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, "165")]
        );
        assert_eq!(policy.plan().override_fps, Some(165.0));
        assert_eq!(policy.plan().video_sync, VIDEO_SYNC_DISPLAY_RESAMPLE);
    }

    #[test]
    fn no_hardcoded_default_refresh_rate_is_assumed() {
        for raw in [None, Some(0.0), Some(f64::NAN), Some(-120.0)] {
            let plan = PacingPlan::for_refresh(raw);
            assert_ne!(plan.override_fps, Some(60.0), "raw={raw:?}");
            assert_eq!(plan.video_sync, VIDEO_SYNC_AUDIO, "raw={raw:?}");
        }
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
    fn forced_audio_fallback_clears_override_and_is_idempotent() {
        let mut policy = PacingPolicy::new();
        assert_eq!(
            policy.apply(PacingEvent::RefreshChanged(Some(144.0))),
            vec![set(DISPLAY_FPS_OVERRIDE_PROPERTY, "144")]
        );
        assert_eq!(
            policy.force_audio_fallback(),
            vec![
                set(VIDEO_SYNC_PROPERTY, VIDEO_SYNC_AUDIO),
                set(DISPLAY_FPS_OVERRIDE_PROPERTY, "0"),
            ]
        );
        assert_eq!(policy.plan().video_sync, VIDEO_SYNC_AUDIO);
        assert_eq!(policy.plan().override_fps, None);
        assert!(policy.force_audio_fallback().is_empty());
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
            video_sync: "display-resample".to_string(),
            interpolation: "no".to_string(),
            audio_pitch_correction: "yes".to_string(),
            display_fps: Some(59.94),
            mpv_display_fps: None,
            override_fps: Some(59.94),
        };
        let line = effective.log_line();
        for expected in [
            "module=player::pacing",
            "video-sync=display-resample",
            "interpolation=no",
            "audio-pitch-correction=yes",
            "display_fps=59.94",
            "override=59.94",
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
    fn mpv_choice_normalization_accepts_strings_and_flags() {
        assert_eq!(
            normalize_mpv_choice(&json!("display-resample")).as_deref(),
            Some("display-resample")
        );
        assert_eq!(normalize_mpv_choice(&json!(false)).as_deref(), Some("no"));
        assert_eq!(normalize_mpv_choice(&json!(true)).as_deref(), Some("yes"));
        assert_eq!(normalize_mpv_choice(&json!(null)), None);
    }
}
