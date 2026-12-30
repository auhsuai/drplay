//! Atomic session persistence for Drive -> Telegram copies.
//!
//! Mirrors `telegram::copy::session`: one JSON object under
//! `<app_data>/telegram/drive_telegram_copy_sessions/sessions.json`, keyed by
//! account + copy id, owner-only ACL through `telegram::storage::atomic_write`,
//! TTL prune. No Google token is ever persisted here.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::storage::atomic_write;
use super::types::{
    lock, ACCOUNT_FALLBACK, DRIVE_TO_TELEGRAM_SESSION_FILE_NAME, DRIVE_TO_TELEGRAM_SESSION_TTL_MS,
    DriveTelegramCopyOutcome,
};

fn normalize_account(account_id: &str) -> String {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        ACCOUNT_FALLBACK.to_string()
    } else {
        trimmed.to_lowercase()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DriveTelegramSessionKey {
    pub account: String,
    pub copy_id: String,
}

impl DriveTelegramSessionKey {
    pub fn new(account_id: &str, copy_id: &str) -> Self {
        Self {
            account: normalize_account(account_id),
            copy_id: copy_id.trim().to_string(),
        }
    }

    pub fn storage_key(&self) -> String {
        let mut hasher = Sha256::new();
        for part in [self.account.as_str(), self.copy_id.as_str()] {
            hasher.update(part.as_bytes());
            hasher.update([0u8]);
        }
        let digest = hasher.finalize();
        let mut out = String::with_capacity(digest.len() * 2);
        for byte in digest {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
        }
        out
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PersistedDriveTelegramCopyStatus {
    Uploading,
    Sending,
    Completed,
    Failed,
}

/// One split part persisted after the pre-pass hash and after its document
/// message is sent (`messageId`). Index is 1-based.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDriveTelegramPart {
    pub index: u32,
    pub file_name: String,
    pub offset: u64,
    pub size: u64,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub message_id: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDriveTelegramSession {
    pub copy_id: String,
    pub account_id: String,
    pub source_file_id: String,
    pub source_name: String,
    pub source_size: u64,
    pub source_mime_type: String,
    pub source_resource_key: Option<String>,
    pub target_peer_id: String,
    pub target_topic_id: Option<i32>,
    pub status: PersistedDriveTelegramCopyStatus,
    pub uploaded_bytes: u64,
    pub message_id: Option<i32>,
    pub last_error: Option<String>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    #[serde(default)]
    pub whole_sha256: Option<String>,
    #[serde(default)]
    pub parts: Vec<PersistedDriveTelegramPart>,
    #[serde(default)]
    pub manifest_message_id: Option<i32>,
}

impl PersistedDriveTelegramSession {
    pub(super) fn matches_completed_request(
        &self,
        source_file_id: &str,
        target_peer_id: &str,
        target_topic_id: Option<i32>,
    ) -> bool {
        self.status == PersistedDriveTelegramCopyStatus::Completed
            && self.message_id.is_some_and(|id| id > 0)
            && self.source_file_id == source_file_id
            && self.target_peer_id == target_peer_id
            && self.target_topic_id == target_topic_id
    }

    pub(super) fn matches_source_target(
        &self,
        source_file_id: &str,
        source_name: &str,
        source_size: u64,
        source_mime_type: &str,
        target_peer_id: &str,
        target_topic_id: Option<i32>,
    ) -> bool {
        self.source_file_id == source_file_id
            && self.source_name == source_name
            && self.source_size == source_size
            && self.source_mime_type == source_mime_type
            && self.target_peer_id == target_peer_id
            && self.target_topic_id == target_topic_id
    }

    pub(super) fn to_completed_outcome(
        &self,
        requested_copy_id: &str,
    ) -> DriveTelegramCopyOutcome {
        let message_id = self.message_id.unwrap_or(0);
        DriveTelegramCopyOutcome::Completed {
            copy_id: requested_copy_id.to_string(),
            message_id,
            file_name: self.source_name.clone(),
            size: self.source_size,
            peer_id: self.target_peer_id.clone(),
            topic_id: self.target_topic_id,
            manifest_message_id: self.manifest_message_id,
            part_message_ids: self
                .parts
                .iter()
                .filter_map(|part| part.message_id.filter(|id| *id > 0))
                .collect(),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct SessionFile {
    #[serde(default)]
    sessions: HashMap<String, PersistedDriveTelegramSession>,
}

/// Disk-backed copy session store under `<app_data>/telegram/drive_telegram_copy_sessions`.
pub struct DriveTelegramSessionStore {
    file_path: PathBuf,
    lock: Mutex<()>,
}

impl DriveTelegramSessionStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            file_path: root.join(DRIVE_TO_TELEGRAM_SESSION_FILE_NAME),
            lock: Mutex::new(()),
        }
    }

    #[cfg(test)]
    pub fn file_path(&self) -> &std::path::Path {
        &self.file_path
    }

    fn read_raw(&self) -> SessionFile {
        let raw = match std::fs::read(&self.file_path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return SessionFile::default()
            }
            Err(err) => {
                log::warn!("[telegram][send] session store read failed: {err}");
                return SessionFile::default();
            }
        };
        match serde_json::from_slice(&raw) {
            Ok(file) => file,
            Err(err) => {
                log::warn!("[telegram][send] session store parse failed: {err}");
                SessionFile::default()
            }
        }
    }

    fn write_file(&self, file: &SessionFile) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(file).map_err(|err| err.to_string())?;
        atomic_write(&self.file_path, &bytes).map_err(|err| format!("write session store: {err}"))
    }

    fn read_pruned_locked(&self, now_ms: u64) -> SessionFile {
        let mut file = self.read_raw();
        let before = file.sessions.len();
        file.sessions.retain(|_, entry| {
            now_ms.saturating_sub(entry.updated_at_ms) <= DRIVE_TO_TELEGRAM_SESSION_TTL_MS
        });
        if file.sessions.len() != before {
            log::debug!(
                "[telegram][send] pruned {} expired session(s)",
                before - file.sessions.len()
            );
            if let Err(err) = self.write_file(&file) {
                log::warn!("[telegram][send] session store prune write failed: {err}");
            }
        }
        file
    }

    pub fn load_resume(
        &self,
        key: &DriveTelegramSessionKey,
        now_ms: u64,
    ) -> Option<PersistedDriveTelegramSession> {
        let _guard = lock(&self.lock);
        let file = self.read_pruned_locked(now_ms);
        file.sessions.get(&key.storage_key()).cloned()
    }

    pub fn save(
        &self,
        key: &DriveTelegramSessionKey,
        entry: &PersistedDriveTelegramSession,
        now_ms: u64,
    ) -> Result<(), String> {
        let _guard = lock(&self.lock);
        let mut file = self.read_pruned_locked(now_ms);
        let storage_key = key.storage_key();
        let mut next = entry.clone();
        next.account_id = key.account.clone();
        next.updated_at_ms = now_ms;
        if let Some(existing) = file.sessions.get(&storage_key) {
            next.created_at_ms = if next.created_at_ms == 0 {
                existing.created_at_ms
            } else {
                existing.created_at_ms.min(next.created_at_ms)
            };
        }
        if next.created_at_ms == 0 {
            next.created_at_ms = now_ms;
        }
        file.sessions.insert(storage_key, next);
        self.write_file(&file)
            .map_err(|err| format!("persist copy session: {err}"))
    }

    /// Find another completed copy of the same source file into the same
    /// target (different copy id) so a queued duplicate is not sent twice.
    /// Local session lookup only; chat history is never scanned.
    #[allow(clippy::too_many_arguments)]
    pub fn find_completed_duplicate(
        &self,
        account_id: &str,
        source_file_id: &str,
        source_name: &str,
        source_size: u64,
        target_peer_id: &str,
        target_topic_id: Option<i32>,
        exclude_copy_id: &str,
        now_ms: u64,
    ) -> Option<PersistedDriveTelegramSession> {
        let _guard = lock(&self.lock);
        let account = normalize_account(account_id);
        let file = self.read_pruned_locked(now_ms);
        file.sessions
            .values()
            .filter(|entry| {
                entry.account_id == account
                    && entry.copy_id != exclude_copy_id
                    && entry.matches_completed_request(
                        source_file_id,
                        target_peer_id,
                        target_topic_id,
                    )
                    && entry.source_name == source_name
                    && entry.source_size == source_size
            })
            .max_by_key(|entry| entry.updated_at_ms)
            .cloned()
    }

    pub fn remove(&self, key: &DriveTelegramSessionKey, now_ms: u64) {
        let _guard = lock(&self.lock);
        let mut file = self.read_pruned_locked(now_ms);
        let storage_key = key.storage_key();
        if file.sessions.remove(&storage_key).is_some() {
            if let Err(err) = self.write_file(&file) {
                log::warn!("[telegram][send] session store remove write failed: {err}");
            }
        }
    }

    pub fn clear_all(&self) -> Result<(), String> {
        let _guard = lock(&self.lock);
        match std::fs::remove_file(&self.file_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("remove session store: {err}")),
        }
    }

    pub fn clear_account(&self, account_id: &str) -> Result<(), String> {
        let _guard = lock(&self.lock);
        let account = normalize_account(account_id);
        let mut file = self.read_raw();
        file.sessions.retain(|_, entry| entry.account_id != account);
        if file.sessions.is_empty() {
            match std::fs::remove_file(&self.file_path) {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(err) => return Err(format!("remove empty session store: {err}")),
            }
        }
        self.write_file(&file)
            .map_err(|err| format!("clear account sessions: {err}"))
    }
}
