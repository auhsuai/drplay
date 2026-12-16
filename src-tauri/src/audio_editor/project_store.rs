//! Project autosave/restore store: atomic temp+fsync+rename writes with one
//! rotating backup, and corruption fallback on load.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;

use crate::audio_editor::source::AeError;

static SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

pub const PROJECT_SCHEMA_VERSION: u64 = 1;
const PROJECT_FILE_NAME: &str = "project.json";
const PROJECT_BACKUP_NAME: &str = "project.json.bak";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLoadResult {
    pub content: Option<String>,
    /// "main" | "backup" | "none"
    pub source: String,
    pub recovered: bool,
    pub main_corrupted: bool,
    pub error: Option<String>,
}

pub fn project_path(root: &Path) -> PathBuf {
    root.join(PROJECT_FILE_NAME)
}

pub fn project_backup_path(root: &Path) -> PathBuf {
    root.join(PROJECT_BACKUP_NAME)
}

pub fn validate_project_bytes(bytes: &[u8]) -> bool {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return false;
    };
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("schemaVersion").and_then(|v| v.as_u64()) != Some(PROJECT_SCHEMA_VERSION) {
        return false;
    }
    if obj.get("savedAt").and_then(|v| v.as_f64()).is_none() {
        return false;
    }
    let episode_ok = obj
        .get("episode")
        .is_some_and(|v| v.is_null() || v.as_u64().is_some() || v.as_f64().is_some());
    if !episode_ok {
        return false;
    }
    let Some(edl) = obj.get("edl").and_then(|v| v.as_object()) else {
        return false;
    };
    if edl
        .get("sampleRate")
        .and_then(|v| v.as_f64())
        .is_none_or(|n| n <= 0.0)
    {
        return false;
    }
    if !edl.get("tracks").is_some_and(|v| v.is_array()) {
        return false;
    }
    if !edl.get("clips").is_some_and(|v| v.is_array()) {
        return false;
    }
    if !obj.get("sources").is_some_and(|v| v.is_array()) {
        return false;
    }
    let Some(view) = obj.get("view").and_then(|v| v.as_object()) else {
        return false;
    };
    if !view
        .get("framesPerPixel")
        .and_then(|v| v.as_f64())
        .is_some_and(|n| n > 0.0)
    {
        return false;
    }
    true
}

fn write_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = File::create(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn replace_file(tmp: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    if target.exists() {
        // Windows rename does not replace an existing destination.
        let _ = fs::remove_file(target);
    }
    fs::rename(tmp, target)
}

fn sync_parent_dir(dir: &Path) {
    #[cfg(unix)]
    {
        if let Ok(handle) = File::open(dir) {
            let _ = handle.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

/// Write the primary project atomically (temp + fsync + rename) and keep one
/// rotating backup of the previous valid primary. A corrupt primary is never
/// rotated over a valid backup.
pub fn save_project(root: &Path, json: &str) -> Result<(), AeError> {
    let bytes = json.as_bytes();
    if !validate_project_bytes(bytes) {
        return Err(AeError::new(
            "invalid_project",
            "refusing to save an invalid project document",
        ));
    }
    fs::create_dir_all(root)
        .map_err(|e| AeError::new("project_save", format!("create project dir: {e}")))?;
    let main = project_path(root);
    let backup = project_backup_path(root);
    let seq = SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp = root.join(format!("{PROJECT_FILE_NAME}.tmp-{pid}-{seq}"));
    write_synced(&tmp, bytes)
        .map_err(|e| AeError::new("project_save", format!("write project temp: {e}")))?;

    if main.exists() {
        match fs::read(&main) {
            Ok(existing) if validate_project_bytes(&existing) => {
                let backup_tmp =
                    root.join(format!("{PROJECT_BACKUP_NAME}.tmp-{pid}-{seq}"));
                let rotated = write_synced(&backup_tmp, &existing)
                    .and_then(|()| replace_file(&backup_tmp, &backup));
                if let Err(err) = rotated {
                    let _ = fs::remove_file(&backup_tmp);
                    let _ = fs::remove_file(&tmp);
                    return Err(AeError::new(
                        "project_save",
                        format!("rotate project backup: {err}"),
                    ));
                }
            }
            _ => {
                // Current primary is unreadable/corrupt: keep the last good
                // backup instead of overwriting it with garbage.
            }
        }
    }
    if let Err(err) = replace_file(&tmp, &main) {
        let _ = fs::remove_file(&tmp);
        return Err(AeError::new(
            "project_save",
            format!("replace project file: {err}"),
        ));
    }
    sync_parent_dir(root);
    Ok(())
}

fn read_valid_project(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    if !validate_project_bytes(&bytes) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Read the primary project; if it is missing or corrupt, fall back to the
/// rotating backup and report that clearly in the returned result.
pub fn load_project(root: &Path) -> Result<ProjectLoadResult, AeError> {
    let main = project_path(root);
    let backup = project_backup_path(root);
    let mut main_corrupted = false;
    let mut main_problem: Option<String> = None;

    if main.exists() {
        match fs::read(&main) {
            Ok(bytes) => {
                if validate_project_bytes(&bytes) {
                    let content = String::from_utf8(bytes).map_err(|e| {
                        AeError::new("project_corrupt", format!("decode project: {e}"))
                    })?;
                    return Ok(ProjectLoadResult {
                        content: Some(content),
                        source: "main".to_string(),
                        recovered: false,
                        main_corrupted: false,
                        error: None,
                    });
                }
                main_corrupted = true;
                main_problem = Some("project file is corrupt".to_string());
            }
            Err(err) => {
                main_corrupted = true;
                main_problem = Some(format!("read project file: {err}"));
            }
        }
    }

    if backup.exists() {
        if let Some(content) = read_valid_project(&backup) {
            let reason = if main_corrupted {
                "primary project file was corrupt; loaded backup".to_string()
            } else {
                "primary project file missing; loaded backup".to_string()
            };
            return Ok(ProjectLoadResult {
                content: Some(content),
                source: "backup".to_string(),
                recovered: true,
                main_corrupted,
                error: Some(reason),
            });
        }
    }

    if main_corrupted {
        return Err(AeError::new(
            "project_corrupt",
            format!(
                "project file is unusable and no valid backup exists ({})",
                main_problem.unwrap_or_else(|| "corrupt".to_string())
            ),
        ));
    }
    if backup.exists() {
        return Err(AeError::new(
            "project_corrupt",
            "project backup is corrupt and no primary project file exists",
        ));
    }
    Ok(ProjectLoadResult {
        content: None,
        source: "none".to_string(),
        recovered: false,
        main_corrupted: false,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_project_store_{label}_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn project_json(saved_at: u64) -> String {
        format!(
            r#"{{"schemaVersion":1,"savedAt":{saved_at},"episode":271,"edl":{{"sampleRate":48000,"tracks":[{{"id":"t1","name":"Voice","volumeDb":0,"muted":false,"solo":false}}],"clips":[{{"id":"c1","name":"Voice","sourceName":"271.flac","trackId":"t1","startFrame":"0","durationFrames":"48000","offsetFrames":"0","stretch":1.25,"pitchSemitones":-2.5,"formantCompensation":true}}],"selectedTrackId":"t1","selectedClipIds":["c1"]}},"sources":[{{"id":"src-271","name":"271.flac","sizeBytes":1234,"md5":"abc"}}],"view":{{"framesPerPixel":600,"viewStartFrame":"0","playheadFrame":"0","selection":null}}}}"#
        )
    }

    #[test]
    fn atomic_save_rotates_one_backup_and_leaves_no_tmp_files() {
        let root = temp_root("rotate");
        save_project(&root, &project_json(1)).unwrap();
        assert_eq!(
            fs::read_to_string(project_path(&root)).unwrap(),
            project_json(1)
        );
        assert!(!project_backup_path(&root).exists());

        save_project(&root, &project_json(2)).unwrap();
        assert_eq!(
            fs::read_to_string(project_path(&root)).unwrap(),
            project_json(2)
        );
        assert_eq!(
            fs::read_to_string(project_backup_path(&root)).unwrap(),
            project_json(1)
        );

        save_project(&root, &project_json(3)).unwrap();
        assert_eq!(
            fs::read_to_string(project_path(&root)).unwrap(),
            project_json(3)
        );
        assert_eq!(
            fs::read_to_string(project_backup_path(&root)).unwrap(),
            project_json(2)
        );

        let names: Vec<String> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names.len(), 2, "unexpected files: {names:?}");
        assert!(names.iter().all(|n| !n.contains(".tmp-")));
    }

    #[test]
    fn load_falls_back_to_backup_when_primary_is_corrupt_and_reports_it() {
        let root = temp_root("corrupt");
        save_project(&root, &project_json(1)).unwrap();
        save_project(&root, &project_json(2)).unwrap();
        fs::write(project_path(&root), b"{corrupted half write").unwrap();
        let loaded = load_project(&root).unwrap();
        assert_eq!(loaded.source, "backup");
        assert!(loaded.recovered);
        assert!(loaded.main_corrupted);
        assert_eq!(loaded.content.as_deref(), Some(project_json(1).as_str()));
        assert!(loaded.error.is_some());
    }

    #[test]
    fn load_uses_backup_when_primary_is_missing_after_interrupted_replace() {
        let root = temp_root("missing-main");
        save_project(&root, &project_json(1)).unwrap();
        save_project(&root, &project_json(2)).unwrap();
        fs::remove_file(project_path(&root)).unwrap();
        let loaded = load_project(&root).unwrap();
        assert_eq!(loaded.source, "backup");
        assert!(loaded.recovered);
        assert_eq!(loaded.content.as_deref(), Some(project_json(1).as_str()));
    }

    #[test]
    fn save_never_overwrites_a_good_backup_with_a_corrupt_primary() {
        let root = temp_root("keep-backup");
        save_project(&root, &project_json(1)).unwrap();
        save_project(&root, &project_json(2)).unwrap();
        fs::write(project_path(&root), b"garbage").unwrap();
        save_project(&root, &project_json(3)).unwrap();
        assert_eq!(
            fs::read_to_string(project_path(&root)).unwrap(),
            project_json(3)
        );
        assert_eq!(
            fs::read_to_string(project_backup_path(&root)).unwrap(),
            project_json(1)
        );
    }

    #[test]
    fn load_errors_when_primary_is_corrupt_and_no_valid_backup_exists() {
        let root = temp_root("no-backup");
        fs::write(project_path(&root), b"garbage").unwrap();
        let err = load_project(&root).unwrap_err();
        assert_eq!(err.code, "project_corrupt");
    }

    #[test]
    fn load_returns_none_when_no_project_exists() {
        let root = temp_root("empty");
        let loaded = load_project(&root).unwrap();
        assert_eq!(loaded.source, "none");
        assert!(loaded.content.is_none());
        assert!(!loaded.recovered);
    }

    #[test]
    fn save_rejects_invalid_json_without_touching_disk() {
        let root = temp_root("invalid");
        let err = save_project(&root, "{broken").unwrap_err();
        assert_eq!(err.code, "invalid_project");
        assert!(!project_path(&root).exists());
        assert!(!project_backup_path(&root).exists());
    }

    #[test]
    fn validates_project_envelope_fields() {
        assert!(validate_project_bytes(project_json(1).as_bytes()));
        assert!(!validate_project_bytes(b"{}"));
        let wrong_schema = project_json(1).replace(
            "\"schemaVersion\":1",
            "\"schemaVersion\":99",
        );
        assert!(!validate_project_bytes(wrong_schema.as_bytes()));
        let missing_tracks = project_json(1).replace("\"tracks\":", "\"tracksX\":");
        assert!(!validate_project_bytes(missing_tracks.as_bytes()));
    }
}
