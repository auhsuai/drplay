use serde::{Deserialize, Serialize};

use super::super::engine::EngineConfig;
use super::super::source::AeError;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRenderRequest {
    pub config: EngineConfig,
    pub options: ExportOptions,
}

fn default_bitrate_mode() -> String {
    "preset".to_string()
}

fn default_quality() -> u32 {
    2
}

fn default_bitrate_kbps() -> u32 {
    192
}

fn default_flac_level() -> u32 {
    5
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    pub format: String,
    pub channels: String,
    pub output_channels: u32,
    #[serde(default)]
    pub channel_matrix: Option<Vec<[f32; 2]>>,
    pub sample_rate: u32,
    pub bit_depth: u32,
    #[serde(default = "default_bitrate_mode")]
    pub bit_rate_mode: String,
    #[serde(default = "default_quality")]
    pub quality: u32,
    #[serde(default = "default_bitrate_kbps")]
    pub bitrate_kbps: u32,
    #[serde(default = "default_flac_level")]
    pub flac_level: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportArtifact {
    pub path: String,
    pub format: String,
    pub channels: u32,
    pub sample_rate: u32,
    pub bit_depth: Option<u32>,
    pub bitrate_kbps: Option<u32>,
    pub duration_frames: u64,
    pub decoded_frames: u64,
    pub peak: f32,
    pub clipped_samples: u64,
    pub size_bytes: u64,
    pub md5: String,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum OutputMode {
    Mono,
    Stereo,
    Custom(Vec<[f32; 2]>),
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedOptions {
    pub(super) format: String,
    pub(super) output_mode: OutputMode,
    pub(super) output_channels: u32,
    pub(super) sample_rate: u32,
    pub(super) bit_depth: Option<u32>,
    pub(super) bit_rate_mode: String,
    pub(super) quality: u32,
    pub(super) bitrate_kbps: u32,
    pub(super) flac_level: u32,
}

pub(super) fn invalid(message: impl Into<String>) -> AeError {
    AeError::new("invalid_options", message)
}

pub(super) fn validate_options(options: &ExportOptions) -> Result<ValidatedOptions, AeError> {
    let format = options.format.trim().to_ascii_lowercase();
    if !matches!(format.as_str(), "wav" | "flac" | "mp3" | "m4a") {
        return Err(invalid(format!("unsupported export format {}", options.format)));
    }
    let sample_rate = options.sample_rate;
    match format.as_str() {
        "mp3" => {
            if !matches!(sample_rate, 32_000 | 44_100 | 48_000) {
                return Err(invalid(format!("MP3 unsupported sample rate {sample_rate}")));
            }
        }
        "m4a" => {
            if !matches!(
                sample_rate,
                8_000
                    | 11_025
                    | 12_000
                    | 16_000
                    | 22_050
                    | 24_000
                    | 32_000
                    | 44_100
                    | 48_000
                    | 64_000
                    | 88_200
                    | 96_000
            ) {
                return Err(invalid(format!("M4A unsupported sample rate {sample_rate}")));
            }
        }
        _ => {
            if !(8_000..=192_000).contains(&sample_rate) {
                return Err(invalid(format!("unsupported sample rate {sample_rate}")));
            }
        }
    }
    let channels = options.channels.trim().to_ascii_lowercase();
    let (output_mode, output_channels) = match channels.as_str() {
        "mono" => (OutputMode::Mono, 1),
        "stereo" => (OutputMode::Stereo, 2),
        "custom" => {
            let matrix = options
                .channel_matrix
                .clone()
                .ok_or_else(|| invalid("custom channel mapping needs a matrix"))?;
            let count = matrix.len() as u32;
            if count == 0 || count > 8 || count != options.output_channels {
                return Err(invalid(format!(
                    "custom channel count {} does not match matrix rows {}",
                    options.output_channels, count
                )));
            }
            if matrix
                .iter()
                .any(|row| !row[0].is_finite() || !row[1].is_finite())
            {
                return Err(invalid("channel matrix contains a non-finite gain"));
            }
            (OutputMode::Custom(matrix), count)
        }
        other => return Err(invalid(format!("unsupported channel mode {other}"))),
    };
    match format.as_str() {
        "mp3" if output_channels > 2 => {
            return Err(invalid("MP3 supports at most 2 output channels"));
        }
        "flac" | "wav" if output_channels > 8 => {
            return Err(invalid("WAV/FLAC supports at most 8 output channels"));
        }
        "m4a" if !matches!(output_channels, 1 | 2 | 3 | 4 | 5 | 6 | 8) => {
            return Err(invalid(format!("M4A unsupported channel count {output_channels}")));
        }
        _ => {}
    }
    let bit_depth = match format.as_str() {
        "wav" => {
            if !matches!(options.bit_depth, 16 | 24 | 32) {
                return Err(invalid(format!("unsupported WAV bit depth {}", options.bit_depth)));
            }
            Some(options.bit_depth)
        }
        "flac" => {
            if !matches!(options.bit_depth, 16 | 24) {
                return Err(invalid(format!("unsupported FLAC bit depth {}", options.bit_depth)));
            }
            Some(options.bit_depth)
        }
        _ => None,
    };
    let bit_rate_mode = options.bit_rate_mode.trim().to_ascii_lowercase();
    if format == "mp3" {
        if !matches!(
            bit_rate_mode.as_str(),
            "preset" | "variable" | "average" | "constant"
        ) {
            return Err(invalid(format!("unsupported MP3 bit rate mode {bit_rate_mode}")));
        }
        match bit_rate_mode.as_str() {
            "preset" if options.quality > 3 => {
                return Err(invalid("MP3 preset quality must be 0..3"));
            }
            "variable" if options.quality > 9 => {
                return Err(invalid("MP3 VBR quality must be 0..9"));
            }
            _ => {}
        }
    }
    let bitrate_kbps = options.bitrate_kbps;
    match format.as_str() {
        "mp3" => {
            if !(8..=320).contains(&bitrate_kbps)
                || !matches!(
                    bitrate_kbps,
                    8 | 16 | 24 | 32 | 40 | 48 | 64 | 80 | 96 | 112 | 128 | 160 | 192 | 224 | 256 | 320
                )
            {
                return Err(invalid(format!("unsupported MP3 bitrate {bitrate_kbps} kbps")));
            }
        }
        "m4a" => {
            let max = if output_channels == 1 { 160 } else { 320 };
            if !(98..=max).contains(&bitrate_kbps) {
                return Err(invalid(format!(
                    "M4A quality {bitrate_kbps} kbps outside 98..{max}"
                )));
            }
        }
        _ => {}
    }
    let flac_level = options.flac_level;
    if format == "flac" && flac_level > 8 {
        return Err(invalid("FLAC level must be 0..8"));
    }
    Ok(ValidatedOptions {
        format,
        output_mode,
        output_channels,
        sample_rate,
        bit_depth,
        bit_rate_mode,
        quality: options.quality,
        bitrate_kbps,
        flac_level,
    })
}
