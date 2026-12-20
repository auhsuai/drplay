use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::storage::atomic_write;
use super::types::{lock, ACCOUNT_FALLBACK, COPY_SESSION_FILE_NAME, COPY_SESSION_TTL_MS};

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CopySessionKey {
    pub account: String,
    pub peer_id: i64,
    pub message_id: i32,
    pub parent_id: String,
    pub target_name: String,
    pub replace_file_id: Option<String>,
}

fn normalize_account(account_id: &str) -> String {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        ACCOUNT_FALLBACK.to_string()
    } else {
        trimmed.to_lowercase()
    }
}

impl CopySessionKey {
    pub fn new(
        account_id: &str,
        peer_id: i64,
        message_id: i32,
        parent_id: &str,
        target_name: &str,
        replace_file_id: Option<&str>,
    ) -> Self {
        Self {
            account: normalize_account(account_id),
            peer_id,
            message_id,
            parent_id: parent_id.to_string(),
            target_name: target_name.to_string(),
            replace_file_id: replace_file_id.map(str::to_string),
        }
    }

    pub fn storage_key(&self) -> String {
        let mut hasher = Sha256::new();
        for part in [
            self.account.as_str(),
            &self.peer_id.to_string(),
            &self.message_id.to_string(),
            self.parent_id.as_str(),
            self.target_name.as_str(),
            self.replace_file_id.as_deref().unwrap_or(""),
        ] {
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedCopySession {
    pub session_uri: String,
    pub copy_id: String,
    pub account_id: String,
    pub peer_id: i64,
    pub message_id: i32,
    pub parent_id: String,
    pub target_name: String,
    pub replace_file_id: Option<String>,
    pub total_size: u64,
    pub mime_type: String,
    pub file_name: String,
    pub client_generated_id: Option<String>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct SessionFile {
    #[serde(default)]
    sessions: HashMap<String, PersistedCopySession>,
}

/// Disk-backed resumable session store under `<app_data>/telegram/copy_sessions`.
pub struct CopySessionStore {
    file_path: PathBuf,
    lock: Mutex<()>,
}

impl CopySessionStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            file_path: root.join(COPY_SESSION_FILE_NAME),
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
                log::warn!("[telegram][copy] session store read failed: {err}");
                return SessionFile::default();
            }
        };
        match serde_json::from_slice(&raw) {
            Ok(file) => file,
            Err(err) => {
                log::warn!("[telegram][copy] session store parse failed: {err}");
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
        file.sessions
            .retain(|_, entry| now_ms.saturating_sub(entry.updated_at_ms) <= COPY_SESSION_TTL_MS);
        if file.sessions.len() != before {
            log::debug!(
                "[telegram][copy] pruned {} expired resumable session(s)",
                before - file.sessions.len()
            );
            if let Err(err) = self.write_file(&file) {
                log::warn!("[telegram][copy] session store prune write failed: {err}");
            }
        }
        file
    }

    pub fn load_resume(&self, key: &CopySessionKey, now_ms: u64) -> Option<PersistedCopySession> {
        let _guard = lock(&self.lock);
        let file = self.read_pruned_locked(now_ms);
        file.sessions.get(&key.storage_key()).cloned()
    }

    pub fn save(
        &self,
        key: &CopySessionKey,
        entry: &PersistedCopySession,
        now_ms: u64,
    ) -> Result<(), String> {
        let _guard = lock(&self.lock);
        let mut file = self.read_pruned_locked(now_ms);
        let storage_key = key.storage_key();
        let mut next = entry.clone();
        next.account_id = key.account.clone();
        next.updated_at_ms = now_ms;
        if let Some(existing) = file.sessions.get(&storage_key) {
            next.created_at_ms = existing.created_at_ms.min(next.created_at_ms);
        }
        if next.created_at_ms == 0 {
            next.created_at_ms = now_ms;
        }
        file.sessions.insert(storage_key, next);
        self.write_file(&file)
            .map_err(|err| format!("persist resumable session: {err}"))
    }

    pub fn remove(&self, key: &CopySessionKey, now_ms: u64) {
        let _guard = lock(&self.lock);
        let mut file = self.read_pruned_locked(now_ms);
        let storage_key = key.storage_key();
        if file.sessions.remove(&storage_key).is_some() {
            if let Err(err) = self.write_file(&file) {
                log::warn!("[telegram][copy] session store remove write failed: {err}");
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
