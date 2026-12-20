use std::path::Path;

use symphonia::core::codecs::{Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::formats::{FormatOptions, FormatReader, Track};
use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::{Hint, ProbeResult};

use super::containers::parse_container;
use super::types::{SeekAnchor, SourceFormatInfo};
use crate::audio_editor::source::AeError;
use crate::audio_editor::workspace_cache::WorkspaceFile;

pub fn format_from_extension(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

fn build_hint_name(name: &str) -> Hint {
    let mut hint = Hint::new();
    if let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    hint
}

pub(crate) fn open_reader(path: &Path) -> Result<ProbeResult, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    open_reader_from_workspace(&source)
}

pub(super) fn open_reader_from_workspace(source: &WorkspaceFile) -> Result<ProbeResult, AeError> {
    let reader = source.open_reader()?;
    let mss = MediaSourceStream::new(Box::new(reader), MediaSourceStreamOptions::default());
    let hint = build_hint_name(source.name());
    let options = FormatOptions {
        prebuild_seek_index: true,
        seek_index_fill_rate: 1,
        enable_gapless: true,
    };
    symphonia::default::get_probe()
        .format(&hint, mss, &options, &MetadataOptions::default())
        .map_err(|e| AeError::new("probe_failed", format!("probe audio format: {e}")))
}

pub(crate) fn pick_track(reader: &dyn FormatReader) -> Result<Track, AeError> {
    let track = reader
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .cloned()
        .ok_or_else(|| AeError::new("no_track", "no decodable audio track"))?;
    Ok(track)
}

pub(super) fn channel_count(track: &Track) -> u32 {
    track
        .codec_params
        .channels
        .map(|c| c.count() as u32)
        .unwrap_or(1)
}

pub(crate) fn make_decoder(track: &Track) -> Result<Box<dyn Decoder>, AeError> {
    symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| AeError::new("decoder_failed", format!("create decoder: {e}")))
}

pub fn open_source(
    path: &Path,
    size_bytes: u64,
    md5: &str,
) -> Result<SourceFormatInfo, AeError> {
    let source = WorkspaceFile::from_path(path)?;
    open_source_details_from_workspace(&source, size_bytes, md5).map(|(info, _)| info)
}

pub fn open_source_details(
    path: &Path,
    size_bytes: u64,
    md5: &str,
) -> Result<(SourceFormatInfo, Vec<SeekAnchor>), AeError> {
    let source = WorkspaceFile::from_path(path)?;
    open_source_details_from_workspace(&source, size_bytes, md5)
}

pub fn open_source_details_from_workspace(
    source: &WorkspaceFile,
    size_bytes: u64,
    md5: &str,
) -> Result<(SourceFormatInfo, Vec<SeekAnchor>), AeError> {
    let parsed = parse_container(source);
    let probe = open_reader_from_workspace(source)?;
    let track = pick_track(probe.format.as_ref())?;
    let format = if parsed.as_ref().map(|p| !p.format.is_empty()).unwrap_or(false) {
        parsed.as_ref().unwrap().format.clone()
    } else {
        normalize_format_name("", source)
    };
    let sample_rate = track
        .codec_params
        .sample_rate
        .or_else(|| parsed.as_ref().and_then(|p| p.sample_rate))
        .ok_or_else(|| AeError::new("metadata", "sample rate missing from source"))?;
    let channels = parsed
        .as_ref()
        .and_then(|p| p.channels)
        .filter(|c| *c > 0)
        .unwrap_or_else(|| channel_count(&track));
    let bit_depth = track
        .codec_params
        .bits_per_sample
        .or_else(|| parsed.as_ref().and_then(|p| p.bit_depth));
    let duration_frames = track
        .codec_params
        .n_frames
        .or_else(|| parsed.as_ref().and_then(|p| p.duration_frames))
        .unwrap_or(0);
    let mut anchors = parsed.map(|p| p.anchors).unwrap_or_default();
    // Symphonia reports n_frames for WAV/FLAC/M4A; when missing fall back to
    // the parser duration or the seek index tail.
    let duration_frames = if duration_frames > 0 {
        duration_frames
    } else {
        let parsed_duration = parse_container(source)
            .and_then(|p| p.duration_frames)
            .unwrap_or(0);
        let top_bucket_end = anchors
            .last()
            .map(|a| a.frame + u64::from(sample_rate))
            .unwrap_or(0);
        parsed_duration.max(top_bucket_end)
    };
    anchors.sort_by_key(|a| a.frame);
    anchors.dedup_by_key(|a| a.frame);
    let info = SourceFormatInfo {
        format,
        channels,
        sample_rate,
        bit_depth,
        duration_frames,
        size_bytes,
        md5: md5.to_string(),
        seek_anchors: anchors.len() as u32,
    };
    Ok((info, anchors))
}

fn normalize_format_name(short_name: &str, source: &WorkspaceFile) -> String {
    let lower = short_name.to_ascii_lowercase();
    if lower.contains("wav") || lower.contains("riff") {
        "wav".into()
    } else if lower.contains("flac") {
        "flac".into()
    } else if lower.contains("mp3") || lower.contains("mpeg") {
        "mp3".into()
    } else if lower.contains("mp4") || lower.contains("m4a") || lower.contains("isom") {
        "m4a".into()
    } else {
        let ext = source.extension();
        if ext.is_empty() {
            lower
        } else {
            ext
        }
    }
}

/// Build the explicit seek index for a source. Returns entries sorted by frame.
pub fn build_seek_index(path: &Path) -> Vec<SeekAnchor> {
    match WorkspaceFile::from_path(path) {
        Ok(source) => parse_container(&source)
            .map(|p| p.anchors)
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}
