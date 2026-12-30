//! Pure manifest detection, validation and part-status evaluation.
//!
//! Everything here is side-effect free so the scanner can be unit-tested
//! without Telegram: the transport layer feeds document bytes and part-message
//! facts in, and gets a fully classified item back.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::telegram::send::{
    DriveTelegramCopyManifest, ManifestPart, MANIFEST_FILE_SUFFIX, MANIFEST_SCHEMA,
    MANIFEST_VERSION,
};

use super::types::{
    TelegramManifestItem, TelegramManifestPartStatus, MANIFEST_MAX_BYTES,
};

/// Upper bound on parts per manifest; a 4 MiB JSON can hold far more, but a
/// movie split into >10k Telegram documents is not a real copy.
pub const MAX_MANIFEST_PARTS: usize = 10_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestDocumentMeta {
    pub peer_id: String,
    pub message_id: i32,
    pub topic_id: Option<i32>,
    pub file_name: String,
    pub mime_type: String,
    pub size: u64,
    /// Unix seconds (edit_date if present, else date).
    pub modified_time: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestIssue {
    pub code: &'static str,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManifestContentError {
    TooLarge { size: u64 },
    Unreadable(String),
}

/// Facts extracted from one referenced part message. `lookup_failed` marks a
/// message-id lookup that errored after bounded retries (distinct from a
/// confirmed missing/deleted message).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestPartMessageInfo {
    pub message_id: i32,
    pub exists: bool,
    pub is_document: bool,
    pub size: u64,
    pub file_name: Option<String>,
    pub topic_id: Option<i32>,
    pub lookup_failed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClassifiedManifest {
    /// MIME-only JSON document that does not look like a DrPlay manifest.
    NotManifest,
    Invalid(TelegramManifestItem),
    Valid {
        manifest: DriveTelegramCopyManifest,
        item: TelegramManifestItem,
    },
}

pub fn is_manifest_file_name(file_name: &str) -> bool {
    file_name
        .trim()
        .to_ascii_lowercase()
        .ends_with(MANIFEST_FILE_SUFFIX)
}

pub fn is_manifest_candidate(file_name: &str, mime_type: &str) -> bool {
    is_manifest_file_name(file_name)
        || mime_type.trim().eq_ignore_ascii_case("application/json")
}

/// True for split-part document names (`<original>.001`, `.0002`, ...).
/// Used to keep part files out of the audio library.
pub fn is_telegram_part_file_name(file_name: &str) -> bool {
    let trimmed = file_name.trim();
    let Some((base, suffix)) = trimmed.rsplit_once('.') else {
        return false;
    };
    !base.is_empty()
        && suffix.len() >= 3
        && suffix.bytes().all(|byte| byte.is_ascii_digit())
}

pub fn valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn looks_like_manifest_json(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if object.get("schema").and_then(Value::as_str).is_some() {
        return true;
    }
    object.get("parts").is_some_and(Value::is_array)
        && object
            .get("originalName")
            .and_then(Value::as_str)
            .is_some_and(|name| !name.trim().is_empty())
}

/// Best-effort extraction of referenced part message ids from unvalidated
/// JSON, so even a broken manifest still hides its part messages.
pub fn extract_part_message_ids(value: &Value) -> Vec<i32> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    let Some(parts) = value.get("parts").and_then(Value::as_array) else {
        return ids;
    };
    for part in parts {
        let Some(raw) = part.get("messageId").and_then(Value::as_i64) else {
            continue;
        };
        if raw <= 0 || raw > i64::from(i32::MAX) {
            continue;
        }
        let id = raw as i32;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    ids
}

pub fn parse_and_validate_manifest(
    bytes: &[u8],
) -> Result<DriveTelegramCopyManifest, ManifestIssue> {
    if bytes.len() as u64 > MANIFEST_MAX_BYTES {
        return Err(issue(
            "manifest_too_large",
            format!(
                "manifest is {} bytes (limit {MANIFEST_MAX_BYTES})",
                bytes.len()
            ),
        ));
    }
    let value: Value = serde_json::from_slice(bytes).map_err(|err| {
        issue(
            "invalid_json",
            format!(
                "invalid JSON at line {} column {}",
                err.line(),
                err.column()
            ),
        )
    })?;
    if !value.is_object() {
        return Err(issue("invalid_json", "manifest root is not an object"));
    }
    let schema = value.get("schema").and_then(Value::as_str);
    if schema != Some(MANIFEST_SCHEMA) {
        return Err(issue(
            "unsupported_schema",
            format!(
                "schema {} is not {MANIFEST_SCHEMA}",
                schema.unwrap_or("<missing>")
            ),
        ));
    }
    let version = value.get("version").and_then(Value::as_u64);
    if version != Some(u64::from(MANIFEST_VERSION)) {
        return Err(issue(
            "unsupported_version",
            format!(
                "version {} is not {MANIFEST_VERSION}",
                version
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "<missing>".to_string())
            ),
        ));
    }
    let manifest: DriveTelegramCopyManifest = serde_json::from_value(value)
        .map_err(|err| issue("invalid_manifest", err.to_string()))?;
    validate_manifest(&manifest)?;
    Ok(manifest)
}

pub fn validate_manifest(manifest: &DriveTelegramCopyManifest) -> Result<(), ManifestIssue> {
    let original_name = manifest.original_name.trim();
    if original_name.is_empty() {
        return Err(issue("invalid_original_name", "originalName is empty"));
    }
    if original_name
        .chars()
        .any(|ch| ch == '/' || ch == '\\' || ch.is_control())
    {
        return Err(issue(
            "invalid_original_name",
            "originalName contains path separators or control characters",
        ));
    }
    if manifest.total_size == 0 {
        return Err(issue("invalid_total_size", "totalSize must be > 0"));
    }
    if !valid_sha256_hex(&manifest.sha256) {
        return Err(issue("invalid_sha256", "sha256 is not 64 hex chars"));
    }
    if manifest.parts.is_empty() {
        return Err(issue("empty_parts", "parts must not be empty"));
    }
    if manifest.parts.len() > MAX_MANIFEST_PARTS {
        return Err(issue(
            "too_many_parts",
            format!(
                "manifest lists {} parts (limit {MAX_MANIFEST_PARTS})",
                manifest.parts.len()
            ),
        ));
    }

    let mut indices = HashSet::with_capacity(manifest.parts.len());
    let mut message_ids = HashSet::with_capacity(manifest.parts.len());
    let mut total = 0u64;
    for part in &manifest.parts {
        if part.index == 0 || part.index as usize > manifest.parts.len() {
            return Err(issue(
                "invalid_part_index",
                format!("part index {} is out of range", part.index),
            ));
        }
        if !indices.insert(part.index) {
            return Err(issue(
                "invalid_part_index",
                format!("duplicate part index {}", part.index),
            ));
        }
        if part.message_id <= 0 {
            return Err(issue(
                "invalid_part_message_id",
                format!("part {} messageId must be > 0", part.index),
            ));
        }
        if !message_ids.insert(part.message_id) {
            return Err(issue(
                "duplicate_part_message_id",
                format!("duplicate part messageId {}", part.message_id),
            ));
        }
        if part.size == 0 {
            return Err(issue(
                "invalid_part_size",
                format!("part {} size must be > 0", part.index),
            ));
        }
        if !valid_sha256_hex(&part.sha256) {
            return Err(issue(
                "invalid_part_sha256",
                format!("part {} sha256 is not 64 hex chars", part.index),
            ));
        }
        let expected_name = format!("{original_name}.{:03}", part.index);
        if part.file_name != expected_name {
            return Err(issue(
                "part_name_mismatch",
                format!(
                    "part {} file name {:?} does not match {:?}",
                    part.index, part.file_name, expected_name
                ),
            ));
        }
        total = total.checked_add(part.size).ok_or_else(|| {
            issue("total_size_mismatch", "part sizes overflow u64".to_string())
        })?;
    }
    for expected in 1..=manifest.parts.len() as u32 {
        if !indices.contains(&expected) {
            return Err(issue(
                "invalid_part_index",
                format!("part indices are not consecutive from 1 (missing {expected})"),
            ));
        }
    }
    if total != manifest.total_size {
        return Err(issue(
            "total_size_mismatch",
            format!(
                "part sizes sum to {total} but totalSize is {}",
                manifest.total_size
            ),
        ));
    }
    Ok(())
}

/// Classify one candidate document given its (bounded) content read result.
pub fn classify_manifest_content(
    doc: &ManifestDocumentMeta,
    content: Result<&[u8], ManifestContentError>,
) -> ClassifiedManifest {
    let declared = is_manifest_file_name(&doc.file_name);
    let bytes = match content {
        Ok(bytes) => bytes,
        Err(ManifestContentError::TooLarge { size }) => {
            return ClassifiedManifest::Invalid(invalid_item(
                doc,
                "manifest_too_large",
                format!("manifest is {size} bytes (limit {MANIFEST_MAX_BYTES})"),
                None,
            ));
        }
        Err(ManifestContentError::Unreadable(detail)) => {
            return ClassifiedManifest::Invalid(invalid_item(
                doc,
                "manifest_unreadable",
                detail,
                None,
            ));
        }
    };
    if bytes.len() as u64 > MANIFEST_MAX_BYTES {
        return ClassifiedManifest::Invalid(invalid_item(
            doc,
            "manifest_too_large",
            format!(
                "manifest is {} bytes (limit {MANIFEST_MAX_BYTES})",
                bytes.len()
            ),
            None,
        ));
    }
    let value: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(err) => {
            if !declared {
                return ClassifiedManifest::NotManifest;
            }
            return ClassifiedManifest::Invalid(invalid_item(
                doc,
                "invalid_json",
                format!(
                    "invalid JSON at line {} column {}",
                    err.line(),
                    err.column()
                ),
                None,
            ));
        }
    };
    if !declared && !looks_like_manifest_json(&value) {
        return ClassifiedManifest::NotManifest;
    }
    match parse_and_validate_manifest(bytes) {
        Ok(manifest) => {
            let item = valid_item(doc, &manifest);
            ClassifiedManifest::Valid { manifest, item }
        }
        Err(issue) => ClassifiedManifest::Invalid(invalid_item(
            doc,
            issue.code,
            issue.detail,
            Some(&value),
        )),
    }
}

/// Fill an item's part statuses from the fetched part-message facts.
pub fn apply_part_checks(
    item: &mut TelegramManifestItem,
    manifest: &DriveTelegramCopyManifest,
    messages: &HashMap<i32, ManifestPartMessageInfo>,
) {
    let expected_topic = item.topic_id.or(manifest.topic_id);
    let parts = ordered_parts(&manifest.parts);
    let mut all_ok = true;
    let mut statuses = Vec::with_capacity(parts.len());
    for part in parts {
        let (status, reason) = match messages.get(&part.message_id) {
            None => ("missing", Some("not_found".to_string())),
            Some(info) if info.lookup_failed => ("corrupt", Some("lookup_failed".to_string())),
            Some(info) if !info.exists => ("missing", Some("not_found".to_string())),
            Some(info) if !info.is_document => ("corrupt", Some("not_document".to_string())),
            Some(info) if expected_topic.is_some() && info.topic_id != expected_topic => {
                ("corrupt", Some("topic_mismatch".to_string()))
            }
            Some(info) if info.size != part.size => ("corrupt", Some("size_mismatch".to_string())),
            Some(info) => match info.file_name.as_deref() {
                Some(name) if name != part.file_name => {
                    ("corrupt", Some("name_mismatch".to_string()))
                }
                _ => ("ok", None),
            },
        };
        if status != "ok" {
            all_ok = false;
        }
        statuses.push(TelegramManifestPartStatus {
            index: part.index,
            file_name: part.file_name,
            size: part.size,
            sha256: part.sha256,
            message_id: part.message_id,
            status: status.to_string(),
            reason,
        });
    }
    item.status = if all_ok { "ok" } else { "incomplete" }.to_string();
    item.parts = statuses;
}

fn ordered_parts(parts: &[ManifestPart]) -> Vec<ManifestPart> {
    let mut ordered = parts.to_vec();
    ordered.sort_by_key(|part| part.index);
    ordered
}

fn issue(code: &'static str, detail: impl Into<String>) -> ManifestIssue {
    ManifestIssue {
        code,
        detail: detail.into(),
    }
}

fn base_item(doc: &ManifestDocumentMeta) -> TelegramManifestItem {
    TelegramManifestItem {
        peer_id: doc.peer_id.clone(),
        message_id: doc.message_id,
        topic_id: doc.topic_id,
        file_name: doc.file_name.clone(),
        modified_time: doc.modified_time,
        status: "invalid".to_string(),
        error_code: None,
        error_detail: None,
        original_name: None,
        total_size: 0,
        mime_type: None,
        sha256: None,
        manifest_peer_id: None,
        manifest_topic_id: None,
        created_at: None,
        parts: Vec::new(),
        part_message_ids: Vec::new(),
    }
}

fn valid_item(
    doc: &ManifestDocumentMeta,
    manifest: &DriveTelegramCopyManifest,
) -> TelegramManifestItem {
    let parts = ordered_parts(&manifest.parts);
    TelegramManifestItem {
        peer_id: doc.peer_id.clone(),
        message_id: doc.message_id,
        topic_id: doc.topic_id,
        file_name: doc.file_name.clone(),
        modified_time: doc.modified_time,
        status: "ok".to_string(),
        error_code: None,
        error_detail: None,
        original_name: Some(manifest.original_name.clone()),
        total_size: manifest.total_size,
        mime_type: Some(manifest.mime_type.clone()),
        sha256: Some(manifest.sha256.clone()),
        manifest_peer_id: Some(manifest.peer_id.clone()),
        manifest_topic_id: manifest.topic_id,
        created_at: Some(manifest.created_at.clone()),
        part_message_ids: parts.iter().map(|part| part.message_id).collect(),
        parts: parts
            .into_iter()
            .map(|part| TelegramManifestPartStatus {
                index: part.index,
                file_name: part.file_name,
                size: part.size,
                sha256: part.sha256,
                message_id: part.message_id,
                status: "ok".to_string(),
                reason: None,
            })
            .collect(),
    }
}

fn invalid_item(
    doc: &ManifestDocumentMeta,
    code: &'static str,
    detail: String,
    raw: Option<&Value>,
) -> TelegramManifestItem {
    let mut item = base_item(doc);
    item.status = "invalid".to_string();
    item.error_code = Some(code.to_string());
    item.error_detail = Some(detail);
    if let Some(value) = raw {
        if let Some(name) = value
            .get("originalName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            item.original_name = Some(name.to_string());
        }
        if let Some(size) = value.get("totalSize").and_then(Value::as_u64) {
            item.total_size = size;
        }
        if let Some(mime) = value.get("mimeType").and_then(Value::as_str) {
            item.mime_type = Some(mime.to_string());
        }
        if let Some(sha) = value.get("sha256").and_then(Value::as_str) {
            item.sha256 = Some(sha.to_string());
        }
        if let Some(peer) = value.get("peerId").and_then(Value::as_str) {
            item.manifest_peer_id = Some(peer.to_string());
        }
        if let Some(topic) = value.get("topicId").and_then(Value::as_i64) {
            if topic > 0 && topic <= i64::from(i32::MAX) {
                item.manifest_topic_id = Some(topic as i32);
            }
        }
        if let Some(created) = value.get("createdAt").and_then(Value::as_str) {
            item.created_at = Some(created.to_string());
        }
        item.part_message_ids = extract_part_message_ids(value);
    }
    item
}
