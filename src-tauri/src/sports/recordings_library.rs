//! Saved sports recordings library (Slice R3).
//!
//! Keeps recording filenames official (`YYYY-MM-DD Home vs Away - Source.ts`),
//! persists the user-configured recordings directory and a small JSON metadata
//! manifest under the app data directory (never next to the video bytes), and
//! scans the configured folder for completed `.ts` files plus crash-left
//! `.ts.part` files. Recording bytes are never modified here.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

use super::recorder::{part_path_for, FreeSpaceFn, PART_SUFFIX};
use super::recording::SportsRecordingManager;
use super::time;

pub(crate) const RECORDING_FILE_EXTENSION: &str = ".ts";
const MAX_MATCH_NAME_CHARS: usize = 96;
const MAX_SOURCE_NAME_CHARS: usize = 48;
const MAX_STEM_CHARS: usize = 160;
/// `shortcut: orphan recordings without manifest metadata estimate duration from
/// file size at ~6.4 Mbps (800_000 B/s); upgrade to a TS PTS scan if exact
/// duration for crash-left files matters.`
const FALLBACK_TS_BYTES_PER_SECOND: u64 = 800_000;

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct RecordingManifestEntry {
    pub path: String,
    pub match_id: String,
    pub match_name: String,
    pub home_team: Option<String>,
    pub away_team: Option<String>,
    pub league_name: Option<String>,
    pub score_home: Option<u32>,
    pub score_away: Option<u32>,
    pub source_name: String,
    pub language: Option<String>,
    pub date: String,
    pub kickoff_epoch: Option<i64>,
    pub started_at_epoch: i64,
    pub duration_ms: u64,
    pub size: u64,
    pub complete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct ManifestFile {
    records: Vec<RecordingManifestEntry>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct RecordingsManifest {
    path: Option<PathBuf>,
    records: Vec<RecordingManifestEntry>,
}

impl RecordingsManifest {
    pub(crate) fn load(path: Option<PathBuf>) -> Self {
        let Some(path) = path else {
            return Self::default();
        };
        match std::fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<ManifestFile>(&text) {
                Ok(file) => Self {
                    path: Some(path),
                    records: file.records,
                },
                Err(error) => {
                    log::warn!("[sports-recordings] manifest parse failed: {error}");
                    Self {
                        path: Some(path),
                        records: Vec::new(),
                    }
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Self {
                path: Some(path),
                records: Vec::new(),
            },
            Err(error) => {
                log::warn!("[sports-recordings] manifest read failed: {}", error.kind());
                Self {
                    path: Some(path),
                    records: Vec::new(),
                }
            }
        }
    }

    pub(crate) fn find(&self, path: &Path) -> Option<&RecordingManifestEntry> {
        let key = path.to_string_lossy();
        self.records.iter().rev().find(|record| record.path == key)
    }

    pub(crate) fn upsert(&mut self, entry: RecordingManifestEntry) {
        self.records.retain(|record| record.path != entry.path);
        self.records.push(entry);
    }

    pub(crate) fn replace_path(&mut self, old_path: &Path, entry: RecordingManifestEntry) {
        let old_key = old_path.to_string_lossy();
        self.records
            .retain(|record| record.path != old_key && record.path != entry.path);
        self.records.push(entry);
    }

    pub(crate) fn update_source(
        &mut self,
        final_path: &Path,
        source_name: &str,
        language: Option<&str>,
    ) {
        let key = final_path.to_string_lossy();
        if let Some(record) = self.records.iter_mut().find(|record| record.path == key) {
            record.source_name = source_name.to_string();
            record.language = language.map(str::to_string);
        }
    }

    pub(crate) fn remove_file(&mut self, path: &Path) -> bool {
        let key_path = manifest_key_path(path);
        let before = self.records.len();
        let target_name = key_path
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase());
        let target_parent = key_path.parent().map(canonical_or_owned);
        self.records.retain(|record| {
            let record_path = Path::new(&record.path);
            let record_name = record_path
                .file_name()
                .map(|name| name.to_string_lossy().to_lowercase());
            let same_parent = record_path.parent().map(canonical_or_owned) == target_parent;
            !(record.path == key_path.to_string_lossy()
                || (record_name == target_name && same_parent))
        });
        self.records.len() != before
    }

    pub(crate) fn save(&self) -> Result<(), String> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let file = ManifestFile {
            records: self.records.clone(),
        };
        let json = serde_json::to_vec_pretty(&file).map_err(|error| {
            log::warn!("[sports-recordings] manifest serialize failed: {error}");
            "io [recordings] could not save recordings metadata".to_string()
        })?;
        write_json_atomic(path, &json).map_err(|kind| {
            log::warn!("[sports-recordings] manifest write failed: {kind}");
            "io [recordings] could not save recordings metadata".to_string()
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsSavedRecording {
    pub path: String,
    pub file_name: String,
    pub display_name: String,
    pub match_name: String,
    pub home_team: Option<String>,
    pub away_team: Option<String>,
    pub league_name: Option<String>,
    pub score_home: Option<u32>,
    pub score_away: Option<u32>,
    pub source_name: Option<String>,
    pub language: Option<String>,
    pub date: Option<String>,
    pub year: Option<i32>,
    pub duration_ms: u64,
    pub size_bytes: u64,
    pub incomplete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsSavedRecordingsList {
    pub recordings: Vec<SportsSavedRecording>,
    pub total_size_bytes: u64,
    pub directory: String,
    pub free_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsRecordingSettings {
    pub recordings_dir: String,
    pub free_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct SettingsFile {
    recordings_dir: String,
}

pub(crate) fn format_recording_date(epoch: i64) -> String {
    let days = epoch.div_euclid(time::SECONDS_PER_DAY);
    let (year, month, day) = time::civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

fn sanitize_filename_component(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_control() {
            out.push(' ');
            continue;
        }
        let mapped = match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '-',
            _ => ch,
        };
        out.push(mapped);
    }
    let collapsed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed
        .trim()
        .trim_end_matches(|ch: char| ch == '.' || ch == ' ' || ch == '-')
        .trim();
    let limited: String = trimmed.chars().take(max_chars).collect();
    limited
        .trim()
        .trim_end_matches(|ch: char| ch == '.' || ch == ' ' || ch == '-')
        .to_string()
}

pub(crate) fn build_recording_stem(date: &str, match_name: &str, source_name: &str) -> String {
    let date_part = sanitize_filename_component(date, 10);
    let date_part = if date_part.is_empty() {
        "0000-00-00".to_string()
    } else {
        date_part
    };
    let match_part = sanitize_filename_component(match_name, MAX_MATCH_NAME_CHARS);
    let match_part = if match_part.is_empty() {
        "Match".to_string()
    } else {
        match_part
    };
    let source_part = sanitize_filename_component(source_name, MAX_SOURCE_NAME_CHARS);
    let source_part = if source_part.is_empty() {
        "Source".to_string()
    } else {
        source_part
    };
    let stem = format!("{date_part} {match_part} - {source_part}");
    let limited: String = stem.chars().take(MAX_STEM_CHARS).collect();
    limited
        .trim()
        .trim_end_matches(|ch: char| ch == '.' || ch == ' ' || ch == '-')
        .to_string()
}

fn available_recording_path(dir: &Path, stem: &str) -> bool {
    let candidate = dir.join(format!("{stem}{RECORDING_FILE_EXTENSION}"));
    !candidate.exists() && !part_path_for(&candidate).exists()
}

pub(crate) fn build_recording_filename(
    dir: &Path,
    date: &str,
    match_name: &str,
    source_name: &str,
) -> PathBuf {
    let stem = build_recording_stem(date, match_name, source_name);
    let first = dir.join(format!("{stem}{RECORDING_FILE_EXTENSION}"));
    if available_recording_path(dir, &stem) {
        return first;
    }
    for index in 2u32..10_000 {
        let candidate_stem = format!("{stem} ({index})");
        if available_recording_path(dir, &candidate_stem) {
            return dir.join(format!("{candidate_stem}{RECORDING_FILE_EXTENSION}"));
        }
    }
    first
}

fn strip_ts_suffix(name: &str) -> &str {
    if name.len() >= RECORDING_FILE_EXTENSION.len() {
        if let Some(suffix) = name.get(name.len() - RECORDING_FILE_EXTENSION.len()..) {
            if suffix.eq_ignore_ascii_case(RECORDING_FILE_EXTENSION) {
                return &name[..name.len() - RECORDING_FILE_EXTENSION.len()];
            }
        }
    }
    name
}

pub(crate) fn manifest_key_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_suffix(PART_SUFFIX) {
        return PathBuf::from(stripped);
    }
    path.to_path_buf()
}

fn canonical_or_owned(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn parse_date_prefix(name: &str) -> Option<String> {
    let bytes = name.as_bytes();
    if bytes.len() < 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes[0..4].iter().all(u8::is_ascii_digit)
        || !bytes[5..7].iter().all(u8::is_ascii_digit)
        || !bytes[8..10].iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    let date = name.get(0..10)?;
    if time::parse_iso_utc(&format!("{date}T00:00:00Z")).is_some() {
        Some(date.to_string())
    } else {
        None
    }
}

fn year_from_date(date: &str) -> Option<i32> {
    if date.len() >= 4 {
        date.get(0..4)?.parse::<i32>().ok()
    } else {
        None
    }
}

fn parse_teams(match_name: &str) -> (Option<String>, Option<String>) {
    match match_name.split_once(" vs ") {
        Some((home, away)) => {
            let home = home.trim();
            let away = away.trim();
            if home.is_empty() || away.is_empty() {
                (None, None)
            } else {
                (Some(home.to_string()), Some(away.to_string()))
            }
        }
        None => (None, None),
    }
}

pub(crate) fn estimate_duration_ms(size: u64) -> u64 {
    if size == 0 {
        return 0;
    }
    let scaled = size.saturating_mul(1000);
    let millis =
        scaled.saturating_add(FALLBACK_TS_BYTES_PER_SECOND - 1) / FALLBACK_TS_BYTES_PER_SECOND;
    millis.max(1)
}

pub(crate) fn scan_recordings(
    dir: &Path,
    manifest: &RecordingsManifest,
    _free_space: &FreeSpaceFn,
) -> Result<Vec<SportsSavedRecording>, String> {
    let reader = match std::fs::read_dir(dir) {
        Ok(reader) => reader,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            log::warn!("[sports-recordings] scan failed: {}", error.kind());
            return Err("io [recordings] could not read recordings folder".to_string());
        }
    };

    let mut rows: Vec<(String, u64, SportsSavedRecording)> = Vec::new();
    for entry in reader.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let lower = file_name.to_ascii_lowercase();
        let is_part = lower.ends_with(".ts.part");
        let is_final = !is_part && lower.ends_with(".ts");
        if !is_part && !is_final {
            continue;
        }
        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) => {
                log::warn!("[sports-recordings] file metadata failed: {}", error.kind());
                continue;
            }
        };
        let size = metadata.len();
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs())
            .unwrap_or(0);
        let key_path = if is_part {
            path.with_extension("")
        } else {
            path.clone()
        };
        let record = manifest.find(&key_path);

        let base_name = if is_part {
            file_name.strip_suffix(PART_SUFFIX).unwrap_or(file_name)
        } else {
            file_name
        };
        let display_name = strip_ts_suffix(base_name).to_string();

        let date = record
            .map(|item| item.date.trim())
            .filter(|date| !date.is_empty())
            .map(str::to_string)
            .or_else(|| parse_date_prefix(&display_name));
        let rest = match date.as_deref() {
            Some(date) => display_name
                .strip_prefix(&format!("{date} "))
                .unwrap_or(&display_name),
            None => display_name.as_str(),
        };
        let (parsed_match, parsed_source) = match rest.rsplit_once(" - ") {
            Some((match_part, source_part)) => (
                match_part.trim().to_string(),
                Some(source_part.trim().to_string()).filter(|value| !value.is_empty()),
            ),
            None => (rest.trim().to_string(), None),
        };

        let manifest_match = record
            .map(|item| item.match_name.trim())
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let match_name = manifest_match.unwrap_or_else(|| {
            if parsed_match.is_empty() {
                display_name.clone()
            } else {
                parsed_match
            }
        });
        let manifest_source = record
            .map(|item| item.source_name.trim())
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let source_name = manifest_source.or(parsed_source);
        let (parsed_home, parsed_away) = parse_teams(&match_name);
        let home_team = record
            .and_then(|item| item.home_team.clone())
            .filter(|value| !value.trim().is_empty())
            .or(parsed_home);
        let away_team = record
            .and_then(|item| item.away_team.clone())
            .filter(|value| !value.trim().is_empty())
            .or(parsed_away);
        let duration_ms = match record.map(|item| item.duration_ms).unwrap_or(0) {
            0 if size > 0 => estimate_duration_ms(size),
            value => value,
        };
        let item = SportsSavedRecording {
            path: path.to_string_lossy().into_owned(),
            file_name: file_name.to_string(),
            display_name,
            match_name,
            home_team,
            away_team,
            league_name: record.and_then(|entry| entry.league_name.clone()),
            score_home: record.and_then(|entry| entry.score_home),
            score_away: record.and_then(|entry| entry.score_away),
            source_name,
            language: record.and_then(|entry| entry.language.clone()),
            year: date.as_deref().and_then(year_from_date),
            date,
            duration_ms,
            size_bytes: size,
            incomplete: is_part,
        };
        let sort_date = item.date.clone().unwrap_or_default();
        rows.push((sort_date, modified, item));
    }

    rows.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.file_name.cmp(&b.2.file_name))
    });
    Ok(rows.into_iter().map(|row| row.2).collect())
}

pub(crate) fn load_settings_path(path: &Path) -> Option<PathBuf> {
    match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<SettingsFile>(&text) {
            Ok(file) => {
                let trimmed = file.recordings_dir.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(PathBuf::from(trimmed))
                }
            }
            Err(error) => {
                log::warn!("[sports-recordings] settings parse failed: {error}");
                None
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            log::warn!("[sports-recordings] settings read failed: {}", error.kind());
            None
        }
    }
}

pub(crate) fn save_settings_path(path: &Path, directory: &Path) -> Result<(), String> {
    let file = SettingsFile {
        recordings_dir: directory.to_string_lossy().into_owned(),
    };
    let json = serde_json::to_vec_pretty(&file).map_err(|error| {
        log::warn!("[sports-recordings] settings serialize failed: {error}");
        "io [recordings] could not save recordings settings".to_string()
    })?;
    write_json_atomic(path, &json).map_err(|kind| {
        log::warn!("[sports-recordings] settings write failed: {kind}");
        "io [recordings] could not save recordings settings".to_string()
    })
}

pub(crate) fn write_json_atomic(path: &Path, bytes: &[u8]) -> Result<(), std::io::ErrorKind> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.kind())?;
    }
    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp = PathBuf::from(tmp_os);
    if let Err(error) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error.kind());
    }
    if let Err(error) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error.kind());
    }
    Ok(())
}

pub(crate) fn normalize_directory_input(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid_input [recordings] directory must not be empty".to_string());
    }
    if trimmed.chars().any(|ch| ch == '\0') {
        return Err(
            "invalid_input [recordings] directory path contains invalid characters".to_string(),
        );
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("invalid_input [recordings] directory must be an absolute path".to_string());
    }
    Ok(path)
}

pub(crate) async fn ensure_directory_ready(path: &Path) -> Result<(), String> {
    if let Ok(metadata) = tokio::fs::metadata(path).await {
        if !metadata.is_dir() {
            return Err("invalid_input [recordings] selected path is not a folder".to_string());
        }
        return Ok(());
    }
    if let Err(error) = tokio::fs::create_dir_all(path).await {
        log::warn!("[sports-recordings] create folder failed: {}", error.kind());
        return Err("io [recordings] could not create recordings folder".to_string());
    }
    match tokio::fs::metadata(path).await {
        Ok(metadata) if metadata.is_dir() => Ok(()),
        Ok(_) => Err("invalid_input [recordings] selected path is not a folder".to_string()),
        Err(error) => {
            log::warn!("[sports-recordings] folder check failed: {}", error.kind());
            Err("io [recordings] could not access recordings folder".to_string())
        }
    }
}

pub(crate) fn free_bytes_for(free_space: &FreeSpaceFn, dir: &Path) -> Option<u64> {
    free_space(dir)
}

pub(crate) fn saved_list_for(
    dir: &Path,
    manifest: &RecordingsManifest,
    free_space: &FreeSpaceFn,
) -> Result<SportsSavedRecordingsList, String> {
    let recordings = scan_recordings(dir, manifest, free_space)?;
    let total_size_bytes = recordings
        .iter()
        .fold(0u64, |total, item| total.saturating_add(item.size_bytes));
    Ok(SportsSavedRecordingsList {
        recordings,
        total_size_bytes,
        directory: dir.to_string_lossy().into_owned(),
        free_bytes: free_bytes_for(free_space, dir),
    })
}

#[tauri::command]
pub fn sports_recordings_get_settings(
    state: State<'_, Arc<SportsRecordingManager>>,
) -> Result<SportsRecordingSettings, String> {
    state.settings()
}

#[tauri::command]
pub async fn sports_recordings_set_directory(
    state: State<'_, Arc<SportsRecordingManager>>,
    directory: String,
) -> Result<SportsRecordingSettings, String> {
    let manager = Arc::clone(state.inner());
    manager.set_directory(&directory).await
}

#[tauri::command]
pub fn sports_recordings_saved_list(
    state: State<'_, Arc<SportsRecordingManager>>,
) -> Result<SportsSavedRecordingsList, String> {
    state.saved_list()
}

#[tauri::command]
pub fn sports_recordings_open_folder(
    app: tauri::AppHandle,
    state: State<'_, Arc<SportsRecordingManager>>,
) -> Result<(), String> {
    let settings = state.settings()?;
    app.opener()
        .open_path(settings.recordings_dir, None::<&str>)
        .map_err(|error| {
            log::warn!("[sports-recordings] open folder failed: {error}");
            "io [recordings] could not open recordings folder".to_string()
        })
}

#[tauri::command]
pub fn sports_recordings_saved_delete(
    state: State<'_, Arc<SportsRecordingManager>>,
    path: String,
) -> Result<(), String> {
    state.delete_saved(&path)
}
