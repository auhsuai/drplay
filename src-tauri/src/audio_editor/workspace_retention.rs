//! Persistent TTL metadata for per-workspace temp directories.
//!
//! Each workspace owns a directory with a `manifest.json` holding owner,
//! retention setting, active/left timestamps and deadline. The policy is
//! persisted so expiry survives app sleep/restart and killed processes leave
//! orphan temp directories that the next startup sweep can reclaim.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::source::{AeError, SourceMeta};

pub const WORKSPACE_MANIFEST_VERSION: u32 = 1;
/// Default: 5 minutes.
pub const DEFAULT_WORKSPACE_RETENTION_SECONDS: u64 = 300;
/// Backend accepts short TTLs (1s) for tests; UI custom clamps to 00:01+.
pub const MIN_WORKSPACE_RETENTION_SECONDS: u64 = 1;
/// Maximum retention: 24:00 (24 * 60 * 60 seconds).
pub const MAX_WORKSPACE_RETENTION_SECONDS: u64 = 24 * 60 * 60;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSourceMeta {
    pub file_id: String,
    pub name: String,
    pub size_bytes: u64,
    pub md5: String,
}

impl WorkspaceSourceMeta {
    pub fn from_meta(meta: &SourceMeta) -> Self {
        Self {
            file_id: meta.file_id.clone(),
            name: meta.name.clone(),
            size_bytes: meta.size_bytes,
            md5: meta.md5.clone(),
        }
    }

    pub fn to_meta(&self) -> SourceMeta {
        SourceMeta {
            file_id: self.file_id.clone(),
            name: self.name.clone(),
            size_bytes: self.size_bytes,
            md5: self.md5.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceManifest {
    pub version: u32,
    pub workspace_id: String,
    pub owner_pid: u32,
    pub owner_instance: String,
    pub active: bool,
    pub retention_seconds: Option<u64>,
    pub entered_at_ms: u64,
    pub left_at_ms: Option<u64>,
    pub deadline_ms: Option<u64>,
    pub last_active_at_ms: u64,
    pub sources: Vec<WorkspaceSourceMeta>,
}

pub fn normalize_retention_seconds(seconds: u64) -> u64 {
    seconds.clamp(
        MIN_WORKSPACE_RETENTION_SECONDS,
        MAX_WORKSPACE_RETENTION_SECONDS,
    )
}

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub fn compute_deadline_ms(left_at_ms: u64, retention_seconds: Option<u64>) -> Option<u64> {
    retention_seconds.map(|seconds| {
        left_at_ms.saturating_add(normalize_retention_seconds(seconds).saturating_mul(1000))
    })
}

pub fn manifest_is_expired(manifest: &WorkspaceManifest, now_ms: u64) -> bool {
    !manifest.active && manifest.deadline_ms.is_some_and(|deadline| now_ms >= deadline)
}

pub fn manifest_path(dir: &Path) -> PathBuf {
    dir.join("manifest.json")
}

pub fn load_manifest(dir: &Path) -> Result<Option<WorkspaceManifest>, AeError> {
    let path = manifest_path(dir);
    match fs::read(&path) {
        Ok(raw) => {
            let manifest: WorkspaceManifest = serde_json::from_slice(&raw).map_err(|err| {
                AeError::new(
                    "workspace_manifest_corrupt",
                    format!("parse workspace manifest {}: {err}", path.display()),
                )
            })?;
            if manifest.version != WORKSPACE_MANIFEST_VERSION {
                return Err(AeError::new(
                    "workspace_manifest_corrupt",
                    format!(
                        "unsupported workspace manifest version {} ({})",
                        manifest.version,
                        path.display()
                    ),
                ));
            }
            Ok(Some(manifest))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(AeError::new(
            "workspace_manifest_read",
            format!("read workspace manifest {}: {err}", path.display()),
        )),
    }
}

pub fn save_manifest(dir: &Path, manifest: &WorkspaceManifest) -> Result<(), AeError> {
    fs::create_dir_all(dir).map_err(|err| {
        AeError::new(
            "workspace_manifest_write",
            format!("create workspace dir {}: {err}", dir.display()),
        )
    })?;
    let raw = serde_json::to_vec_pretty(manifest).map_err(|err| {
        AeError::new(
            "workspace_manifest_write",
            format!("encode workspace manifest: {err}"),
        )
    })?;
    let path = manifest_path(dir);
    let tmp = dir.join(format!("manifest.json.tmp-{}", std::process::id()));
    {
        let mut file = fs::File::create(&tmp).map_err(|err| {
            AeError::new(
                "workspace_manifest_write",
                format!("create workspace manifest temp {}: {err}", tmp.display()),
            )
        })?;
        file.write_all(&raw).map_err(|err| {
            let _ = fs::remove_file(&tmp);
            AeError::new(
                "workspace_manifest_write",
                format!("write workspace manifest temp: {err}"),
            )
        })?;
        file.sync_all().map_err(|err| {
            let _ = fs::remove_file(&tmp);
            AeError::new(
                "workspace_manifest_write",
                format!("sync workspace manifest temp: {err}"),
            )
        })?;
    }
    if path.exists() {
        // Windows rename does not replace an existing destination.
        let _ = fs::remove_file(&path);
    }
    fs::rename(&tmp, &path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        AeError::new(
            "workspace_manifest_write",
            format!("replace workspace manifest {}: {err}", path.display()),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_ae_retention_{label}_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_manifest(active: bool) -> WorkspaceManifest {
        WorkspaceManifest {
            version: WORKSPACE_MANIFEST_VERSION,
            workspace_id: "episode-271".into(),
            owner_pid: 4242,
            owner_instance: "inst-1".into(),
            active,
            retention_seconds: Some(300),
            entered_at_ms: 1_000,
            left_at_ms: if active { None } else { Some(2_000) },
            deadline_ms: if active { None } else { Some(302_000) },
            last_active_at_ms: 2_000,
            sources: vec![WorkspaceSourceMeta {
                file_id: "src-1".into(),
                name: "tone.wav".into(),
                size_bytes: 123,
                md5: "abc".into(),
            }],
        }
    }

    #[test]
    fn normalizes_retention_and_computes_deadlines() {
        assert_eq!(normalize_retention_seconds(0), MIN_WORKSPACE_RETENTION_SECONDS);
        assert_eq!(normalize_retention_seconds(300), 300);
        assert_eq!(
            normalize_retention_seconds(999_999),
            MAX_WORKSPACE_RETENTION_SECONDS
        );
        assert_eq!(compute_deadline_ms(1_000, None), None);
        assert_eq!(compute_deadline_ms(1_000, Some(5)), Some(6_000));
        assert_eq!(
            compute_deadline_ms(1_000, Some(999_999)),
            Some(1_000 + MAX_WORKSPACE_RETENTION_SECONDS * 1000)
        );
        let inactive = sample_manifest(false);
        assert!(!manifest_is_expired(&inactive, 301_999));
        assert!(manifest_is_expired(&inactive, 302_000));
        let active = sample_manifest(true);
        assert!(!manifest_is_expired(&active, u64::MAX / 2));
        let never = WorkspaceManifest {
            retention_seconds: None,
            deadline_ms: None,
            ..inactive
        };
        assert!(!manifest_is_expired(&never, u64::MAX / 2));
    }

    #[test]
    fn manifest_roundtrips_atomically_and_reports_corrupt_metadata() {
        let dir = temp_dir("manifest");
        assert_eq!(load_manifest(&dir).unwrap(), None);
        let manifest = sample_manifest(false);
        save_manifest(&dir, &manifest).unwrap();
        assert_eq!(load_manifest(&dir).unwrap(), Some(manifest.clone()));
        assert!(manifest_path(&dir).exists());
        assert_eq!(
            WorkspaceSourceMeta::from_meta(&manifest.sources[0].to_meta()),
            manifest.sources[0]
        );

        fs::write(manifest_path(&dir), b"{not-json").unwrap();
        let err = load_manifest(&dir).unwrap_err();
        assert_eq!(err.code, "workspace_manifest_corrupt");
        assert!(err.message.contains("manifest.json"));

        let mut wrong_version = manifest;
        wrong_version.version = 99;
        save_manifest(&dir, &wrong_version).unwrap();
        let err = load_manifest(&dir).unwrap_err();
        assert_eq!(err.code, "workspace_manifest_corrupt");
        let _ = fs::remove_dir_all(&dir);
    }
}
