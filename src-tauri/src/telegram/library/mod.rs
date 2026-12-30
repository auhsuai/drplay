//! Telegram library manifest recognition (phase 3).
//!
//! Scans document messages for Drive -> Telegram split-copy manifests
//! (`<name>.drplay-manifest.json`), validates them, verifies that every
//! referenced part message still exists with the expected document shape,
//! and reports per-part statuses. Nothing is ever deleted: broken manifests
//! and missing parts are reported so the library can show them as broken.

mod manifest;
mod resolve;
mod types;

#[allow(unused_imports)]
pub use resolve::{
    delete_manifest_messages, manifest_delete_target_ids, manifest_part_message_ids,
    validate_manifest_document, verify_manifest_parts, ManifestDeleteFailure, ManifestDeleteOutcome,
    ManifestOperationError, ManifestOperationErrorDto, ResolvedManifestDocument,
    DELETE_MESSAGES_BATCH_LIMIT, MANIFEST_DELETE_MISSING, MANIFEST_INCOMPLETE,
    MANIFEST_NOT_FOUND,
};
#[allow(unused_imports)]
pub use manifest::{
    apply_part_checks, classify_manifest_content, extract_part_message_ids, is_manifest_candidate,
    is_manifest_file_name, is_telegram_part_file_name, looks_like_manifest_json,
    parse_and_validate_manifest, valid_sha256_hex, ClassifiedManifest, ManifestContentError,
    ManifestDocumentMeta, ManifestIssue, ManifestPartMessageInfo,
};
#[allow(unused_imports)]
pub use types::{
    TelegramManifestItem, TelegramManifestPage, TelegramManifestPartStatus, MANIFEST_MAX_BYTES,
    MANIFEST_PAGE_LIMIT, MANIFEST_READ_ATTEMPTS, MANIFEST_READ_TIMEOUT,
};

#[cfg(test)]
mod tests;
