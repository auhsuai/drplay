//! Manifest JSON for split Drive -> Telegram copies (phase 2).
//!
//! Uploaded as the last document of a split copy into the same chat/topic.
//! Schema is stable and camelCase so phase 3 can parse it back.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::types::{MANIFEST_FILE_SUFFIX, MANIFEST_SCHEMA, MANIFEST_VERSION};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestPart {
    pub index: u32,
    pub file_name: String,
    pub size: u64,
    pub sha256: String,
    pub message_id: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveTelegramCopyManifest {
    pub schema: String,
    pub version: u32,
    pub original_name: String,
    pub total_size: u64,
    pub mime_type: String,
    pub sha256: String,
    pub peer_id: String,
    pub topic_id: Option<i32>,
    pub created_at: String,
    pub parts: Vec<ManifestPart>,
}

pub fn hex_encode(bytes: impl AsRef<[u8]>) -> String {
    let mut out = String::with_capacity(bytes.as_ref().len() * 2);
    for &byte in bytes.as_ref() {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[allow(dead_code)]
pub fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    hex_encode(Sha256::digest(bytes.as_ref()))
}

pub fn manifest_file_name(original_name: &str) -> String {
    format!("{original_name}{MANIFEST_FILE_SUFFIX}")
}

/// Format Unix epoch milliseconds as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_iso8601_utc(ms: u64) -> String {
    let secs = ms / 1_000;
    let millis = ms % 1_000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[allow(clippy::too_many_arguments)]
pub fn build_manifest(
    original_name: &str,
    total_size: u64,
    mime_type: &str,
    whole_sha256: &str,
    peer_id: &str,
    topic_id: Option<i32>,
    created_at_ms: u64,
    parts: Vec<ManifestPart>,
) -> DriveTelegramCopyManifest {
    DriveTelegramCopyManifest {
        schema: MANIFEST_SCHEMA.to_string(),
        version: MANIFEST_VERSION,
        original_name: original_name.to_string(),
        total_size,
        mime_type: mime_type.to_string(),
        sha256: whole_sha256.to_string(),
        peer_id: peer_id.to_string(),
        topic_id,
        created_at: format_iso8601_utc(created_at_ms),
        parts,
    }
}
