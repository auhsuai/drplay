//! Shared manifest resolution/verification/delete planning for phase 5.
//!
//! Pure document validation and part verification live here so the scanner,
//! download, copy-back and delete paths all agree on what a usable manifest is.

use std::collections::{HashMap, HashSet};
use std::future::Future;

use serde::Serialize;

use crate::telegram::error::TelegramError;
use crate::telegram::send::{DriveTelegramCopyManifest, ManifestPart};

use super::manifest::{parse_and_validate_manifest, ManifestDocumentMeta, ManifestPartMessageInfo};
use super::types::MANIFEST_MAX_BYTES;
use super::manifest::ManifestContentError;

/// Stable error codes consumed by the frontend i18n table.
pub const MANIFEST_NOT_FOUND: &str = "manifest_not_found";
pub const MANIFEST_INCOMPLETE: &str = "manifest_incomplete";
pub const MANIFEST_DELETE_MISSING: &str = "missing";
/// Telegram accepts at most 100 message ids per delete request.
pub const DELETE_MESSAGES_BATCH_LIMIT: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManifestOperationError {
    Telegram(TelegramError),
    Manifest { code: String, detail: String },
    InvalidRequest(String),
}

impl ManifestOperationError {
    pub fn manifest(code: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::Manifest {
            code: code.into(),
            detail: detail.into(),
        }
    }

    pub fn code(&self) -> String {
        match self {
            Self::Telegram(error) => error.code().to_string(),
            Self::Manifest { code, .. } => code.clone(),
            Self::InvalidRequest(_) => "invalid_request".to_string(),
        }
    }

    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::Telegram(TelegramError::FloodWait { retry_after_secs })
            | Self::Telegram(TelegramError::PremiumFloodWait { retry_after_secs }) => {
                Some(*retry_after_secs)
            }
            _ => None,
        }
    }

    pub fn to_dto(&self) -> ManifestOperationErrorDto {
        let code = self.code();
        ManifestOperationErrorDto {
            message: format!("{code}: {self}"),
            code,
            retry_after_secs: self.retry_after_secs(),
        }
    }
}

impl std::fmt::Display for ManifestOperationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Telegram(error) => write!(f, "{error}"),
            Self::Manifest { detail, .. } => write!(f, "{detail}"),
            Self::InvalidRequest(detail) => write!(f, "{detail}"),
        }
    }
}

impl std::error::Error for ManifestOperationError {}

impl From<TelegramError> for ManifestOperationError {
    fn from(error: TelegramError) -> Self {
        Self::Telegram(error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestOperationErrorDto {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedManifestDocument {
    pub manifest: DriveTelegramCopyManifest,
    pub document: ManifestDocumentMeta,
}

/// Validates the bytes of a requested manifest document. Any failure maps to
/// the same stable codes the scanner stores on broken rows.
pub fn validate_manifest_document(
    meta: &ManifestDocumentMeta,
    content: Result<&[u8], ManifestContentError>,
) -> Result<DriveTelegramCopyManifest, ManifestOperationError> {
    let bytes = match content {
        Ok(bytes) => bytes,
        Err(ManifestContentError::TooLarge { size }) => {
            return Err(ManifestOperationError::manifest(
                "manifest_too_large",
                format!("manifest is {size} bytes (limit {MANIFEST_MAX_BYTES})"),
            ))
        }
        Err(ManifestContentError::Unreadable(detail)) => {
            return Err(ManifestOperationError::manifest(
                "manifest_unreadable",
                detail,
            ))
        }
    };
    if bytes.len() as u64 > MANIFEST_MAX_BYTES {
        return Err(ManifestOperationError::manifest(
            "manifest_too_large",
            format!(
                "manifest is {} bytes (limit {MANIFEST_MAX_BYTES})",
                bytes.len()
            ),
        ));
    }
    let _ = meta;
    parse_and_validate_manifest(bytes)
        .map_err(|issue| ManifestOperationError::manifest(issue.code, issue.detail))
}

/// Rejects missing/corrupt parts before any download/copy starts.
pub fn verify_manifest_parts(
    manifest: &DriveTelegramCopyManifest,
    expected_topic: Option<i32>,
    messages: &HashMap<i32, ManifestPartMessageInfo>,
) -> Result<(), ManifestOperationError> {
    let expected_topic = expected_topic.or(manifest.topic_id);
    let parts = sorted_parts(&manifest.parts);
    let mut problems = Vec::new();
    for part in parts {
        let problem = match messages.get(&part.message_id) {
            None => Some("missing".to_string()),
            Some(info) if info.lookup_failed => Some("corrupt:lookup_failed".to_string()),
            Some(info) if !info.exists => Some("missing".to_string()),
            Some(info) if !info.is_document => Some("corrupt:not_document".to_string()),
            Some(info) if expected_topic.is_some() && info.topic_id != expected_topic => {
                Some("corrupt:topic_mismatch".to_string())
            }
            Some(info) if info.size != part.size => Some("corrupt:size_mismatch".to_string()),
            Some(info) => match info.file_name.as_deref() {
                Some(name) if name != part.file_name => {
                    Some("corrupt:name_mismatch".to_string())
                }
                _ => None,
            },
        };
        if let Some(problem) = problem {
            problems.push(format!(
                "part {} (messageId {}): {problem}",
                part.index, part.message_id
            ));
        }
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(ManifestOperationError::manifest(
            MANIFEST_INCOMPLETE,
            problems.join("; "),
        ))
    }
}

pub fn manifest_part_message_ids(manifest: &DriveTelegramCopyManifest) -> Vec<i32> {
    sorted_parts(&manifest.parts)
        .into_iter()
        .map(|part| part.message_id)
        .collect()
}

/// Exactly the manifest document message plus every message id it lists.
pub fn manifest_delete_target_ids(
    manifest: &DriveTelegramCopyManifest,
    manifest_message_id: i32,
) -> Vec<i32> {
    // Parts first, manifest last: if a part delete fails the manifest row is
    // still usable for a retry instead of stranding orphan parts.
    let mut ids = Vec::with_capacity(manifest.parts.len() + 1);
    let mut seen = HashSet::new();
    for part in sorted_parts(&manifest.parts) {
        if seen.insert(part.message_id) {
            ids.push(part.message_id);
        }
    }
    if manifest_message_id > 0 && seen.insert(manifest_message_id) {
        ids.push(manifest_message_id);
    }
    ids
}

fn sorted_parts(parts: &[ManifestPart]) -> Vec<ManifestPart> {
    let mut ordered = parts.to_vec();
    ordered.sort_by_key(|part| part.index);
    ordered
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDeleteFailure {
    pub message_id: i32,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDeleteOutcome {
    pub deleted_message_ids: Vec<i32>,
    pub failed: Vec<ManifestDeleteFailure>,
    pub deleted_count: usize,
    pub total_count: usize,
    pub partial: bool,
}

/// Deletes only the given target ids, isolates batch failures down to single
/// message ids, and reports missing ids without touching anything else.
pub async fn delete_manifest_messages<D, Fut>(
    target_ids: &[i32],
    existing_ids: &HashSet<i32>,
    mut delete_batch: D,
) -> ManifestDeleteOutcome
where
    D: FnMut(Vec<i32>) -> Fut,
    Fut: Future<Output = Result<(), String>>,
{
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    let mut present = Vec::new();
    for &id in target_ids {
        if existing_ids.contains(&id) {
            present.push(id);
        } else {
            failed.push(ManifestDeleteFailure {
                message_id: id,
                code: MANIFEST_DELETE_MISSING.to_string(),
            });
        }
    }
    for chunk in present.chunks(DELETE_MESSAGES_BATCH_LIMIT) {
        match delete_batch(chunk.to_vec()).await {
            Ok(()) => deleted.extend_from_slice(chunk),
            Err(_) => {
                for &id in chunk {
                    match delete_batch(vec![id]).await {
                        Ok(()) => deleted.push(id),
                        Err(code) => failed.push(ManifestDeleteFailure {
                            message_id: id,
                            code,
                        }),
                    }
                }
            }
        }
    }
    // Keep result ordering deterministic and aligned with target order.
    let order: HashMap<i32, usize> = target_ids
        .iter()
        .enumerate()
        .map(|(index, &id)| (id, index))
        .collect();
    deleted.sort_by_key(|id| order.get(id).copied().unwrap_or(usize::MAX));
    failed.sort_by_key(|failure| {
        order
            .get(&failure.message_id)
            .copied()
            .unwrap_or(usize::MAX)
    });
    let deleted_count = deleted.len();
    let partial = !deleted.is_empty() && !failed.is_empty();
    ManifestDeleteOutcome {
        deleted_message_ids: deleted,
        failed,
        deleted_count,
        total_count: target_ids.len(),
        partial,
    }
}
