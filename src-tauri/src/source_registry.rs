//! Rust-side source registry: opaque IDs returned to the webview map back to
//! raw source metadata kept only in the Rust process (and its app-data file).
//! The frontend persists only the opaque IDs; stream resolution, covers, health
//! probes and logo fetching all resolve through this registry.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const REGISTRY_VERSION: u32 = 1;
const ID_HEX_CHARS: usize = 24;
const MAX_SAFE_NAME_LEN: usize = 200;
const PROTECTED_MAGIC: &[u8; 8] = b"DRPREG01";

static LOAD_DEGRADED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LookupError {
    InvalidIdFormat,
    UnknownId,
    RegistryUnavailable,
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    if plain.is_empty() || plain.len() > u32::MAX as usize {
        return None;
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: both blobs point to valid buffers for the duration of the call;
    // DPAPI allocates the output buffer, which is copied and freed with LocalFree.
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return None;
    }
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    Some(result)
}

#[cfg(windows)]
fn dpapi_unprotect(protected: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    if protected.is_empty() || protected.len() > u32::MAX as usize {
        return None;
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: protected.len() as u32,
        pbData: protected.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: see dpapi_protect; no UI prompt is allowed from this background path.
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return None;
    }
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    Some(result)
}

#[cfg(not(windows))]
fn dpapi_protect(_plain: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(windows))]
fn dpapi_unprotect(_protected: &[u8]) -> Option<Vec<u8>> {
    None
}

fn encode_for_disk(json: &[u8]) -> Vec<u8> {
    if let Some(protected) = dpapi_protect(json) {
        let mut out = Vec::with_capacity(PROTECTED_MAGIC.len() + protected.len());
        out.extend_from_slice(PROTECTED_MAGIC);
        out.extend_from_slice(&protected);
        return out;
    }
    log::warn!("[source-registry] OS protection unavailable; using plaintext fallback");
    json.to_vec()
}

fn decode_from_disk(bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
    if let Some(rest) = bytes.strip_prefix(PROTECTED_MAGIC) {
        return dpapi_unprotect(rest).ok_or("unprotect failed");
    }
    // Legacy/unprotected file written before OS protection was enabled.
    Ok(bytes.to_vec())
}

fn write_registry_file(path: &Path, json: &[u8]) -> std::io::Result<()> {
    let bytes = encode_for_disk(json);
    let tmp = path.with_extension("json.tmp");
    if let Err(error) = std::fs::write(&tmp, &bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ShowRecord {
    pub(crate) source: String,
    pub(crate) slug: String,
    #[serde(default)]
    pub(crate) url: Option<String>,
    #[serde(default)]
    pub(crate) image_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct EpisodeRecord {
    pub(crate) source: String,
    pub(crate) show_id: String,
    pub(crate) slug: String,
    pub(crate) post_id: String,
    pub(crate) ep: String,
    pub(crate) sv: u8,
    #[serde(default)]
    pub(crate) href: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct SportsRecord {
    #[serde(default)]
    pub(crate) page_url: Option<String>,
    #[serde(default)]
    pub(crate) sources: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RegistryData {
    version: u32,
    #[serde(default)]
    shows: HashMap<String, ShowRecord>,
    #[serde(default)]
    episodes: HashMap<String, EpisodeRecord>,
    #[serde(default)]
    sports: HashMap<String, SportsRecord>,
    #[serde(default)]
    logos: HashMap<String, String>,
}

impl Default for RegistryData {
    fn default() -> Self {
        Self {
            version: REGISTRY_VERSION,
            shows: HashMap::new(),
            episodes: HashMap::new(),
            sports: HashMap::new(),
            logos: HashMap::new(),
        }
    }
}

struct RegistryState {
    data: Mutex<RegistryData>,
    dirty: AtomicBool,
}

static STATE: OnceLock<RegistryState> = OnceLock::new();

fn state() -> &'static RegistryState {
    STATE.get_or_init(|| RegistryState {
        data: Mutex::new(RegistryData::default()),
        dirty: AtomicBool::new(false),
    })
}

fn load_from_path(path: &Path) -> RegistryData {
    LOAD_DEGRADED.store(false, Ordering::Release);
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return RegistryData::default();
        }
        Err(error) => {
            LOAD_DEGRADED.store(true, Ordering::Release);
            log::warn!("[source-registry] failed to read persisted mapping: {error}");
            return RegistryData::default();
        }
    };
    let json = match decode_from_disk(&bytes) {
        Ok(json) => json,
        Err(error) => {
            LOAD_DEGRADED.store(true, Ordering::Release);
            log::warn!("[source-registry] cannot decrypt persisted mapping ({error})");
            let backup = path.with_extension("json.unreadable");
            if let Err(copy_error) = std::fs::copy(path, &backup) {
                log::warn!("[source-registry] failed to back up unreadable mapping: {copy_error}");
            }
            return RegistryData::default();
        }
    };
    match serde_json::from_slice::<RegistryData>(&json) {
        Ok(mut data) => {
            data.version = REGISTRY_VERSION;
            data
        }
        Err(error) => {
            LOAD_DEGRADED.store(true, Ordering::Release);
            log::warn!("[source-registry] failed to parse persisted mapping: {error}");
            RegistryData::default()
        }
    }
}

pub(crate) fn opaque_token(prefix: &str, parts: &[&str]) -> String {
    opaque_id(prefix, parts)
}

fn opaque_id(prefix: &str, parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(prefix.as_bytes());
    for part in parts {
        hasher.update([0]);
        hasher.update(part.as_bytes());
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(prefix.len() + 1 + ID_HEX_CHARS);
    out.push_str(prefix);
    out.push('_');
    for byte in digest.iter().take(ID_HEX_CHARS / 2) {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub(crate) fn is_safe_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SAFE_NAME_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub(crate) fn is_canonical_opaque_id(prefix: &str, value: &str) -> bool {
    let Some(rest) = value.strip_prefix(prefix) else {
        return false;
    };
    rest.len() == ID_HEX_CHARS
        && rest
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn valid_id_or_empty(prefix: &str, value: &str) -> bool {
    is_canonical_opaque_id(prefix, value)
}

fn classify_miss(load_degraded: bool, map_empty: bool, state_uninitialized: bool) -> LookupError {
    if state_uninitialized || (load_degraded && map_empty) {
        LookupError::RegistryUnavailable
    } else {
        LookupError::UnknownId
    }
}

fn lookup_show(prefix: &str, id: &str) -> Result<ShowRecord, LookupError> {
    if !valid_id_or_empty(prefix, id) {
        return Err(LookupError::InvalidIdFormat);
    }
    let Some(state) = STATE.get() else {
        return Err(LookupError::RegistryUnavailable);
    };
    let guard = state
        .data
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(record) = guard.shows.get(id) {
        return Ok(record.clone());
    }
    Err(classify_miss(
        LOAD_DEGRADED.load(Ordering::Acquire),
        guard.shows.is_empty(),
        false,
    ))
}

fn lookup_episode(prefix: &str, id: &str) -> Result<EpisodeRecord, LookupError> {
    if !valid_id_or_empty(prefix, id) {
        return Err(LookupError::InvalidIdFormat);
    }
    let Some(state) = STATE.get() else {
        return Err(LookupError::RegistryUnavailable);
    };
    let guard = state
        .data
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(record) = guard.episodes.get(id) {
        return Ok(record.clone());
    }
    Err(classify_miss(
        LOAD_DEGRADED.load(Ordering::Acquire),
        guard.episodes.is_empty(),
        false,
    ))
}

fn with_data<T>(work: impl FnOnce(&mut RegistryData) -> T) -> T {
    let state = state();
    let mut guard = state
        .data
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let result = work(&mut guard);
    state.dirty.store(true, Ordering::Release);
    result
}

fn register_show(
    id: String,
    source: &str,
    slug: &str,
    url: Option<&str>,
    image_url: Option<&str>,
) -> String {
    with_data(|data| {
        let entry = data.shows.entry(id.clone()).or_insert_with(|| ShowRecord {
            source: source.to_string(),
            slug: slug.to_string(),
            url: None,
            image_url: None,
        });
        entry.source = source.to_string();
        entry.slug = slug.to_string();
        if let Some(url) = url.filter(|value| !value.trim().is_empty()) {
            entry.url = Some(url.to_string());
        }
        if let Some(image) = image_url.filter(|value| !value.trim().is_empty()) {
            entry.image_url = Some(image.to_string());
        }
    });
    id
}

pub(crate) fn register_hhpanda_show(slug: &str, url: &str, image_url: Option<&str>) -> String {
    let id = opaque_id("vs1", &["show", slug]);
    register_show(id, "video-source-1", slug, Some(url), image_url)
}

pub(crate) fn hhpanda_show_lookup(id: &str) -> Result<ShowRecord, LookupError> {
    lookup_show("vs1_", id)
}

pub(crate) fn hhpanda_show(id: &str) -> Option<ShowRecord> {
    hhpanda_show_lookup(id).ok()
}

pub(crate) fn register_hhpanda_episode(
    show_id: &str,
    slug: &str,
    post_id: &str,
    ep: &str,
    sv: u8,
    href: &str,
) -> String {
    let id = opaque_id("ve1", &["episode", slug, post_id, ep, &sv.to_string()]);
    with_data(|data| {
        data.episodes.insert(
            id.clone(),
            EpisodeRecord {
                source: "video-source-1".to_string(),
                show_id: show_id.to_string(),
                slug: slug.to_string(),
                post_id: post_id.to_string(),
                ep: ep.to_string(),
                sv,
                href: Some(href.to_string()),
            },
        );
    });
    id
}

pub(crate) fn hhpanda_episode_lookup(id: &str) -> Result<EpisodeRecord, LookupError> {
    lookup_episode("ve1_", id)
}

pub(crate) fn hhpanda_episode(id: &str) -> Option<EpisodeRecord> {
    hhpanda_episode_lookup(id).ok()
}

pub(crate) fn register_stp_show(slug: &str, url: Option<&str>, image_url: Option<&str>) -> String {
    let id = opaque_id("vs2", &["show", slug]);
    register_show(id, "video-source-2", slug, url, image_url)
}

pub(crate) fn stp_show_lookup(id: &str) -> Result<ShowRecord, LookupError> {
    lookup_show("vs2_", id)
}

pub(crate) fn stp_show(id: &str) -> Option<ShowRecord> {
    stp_show_lookup(id).ok()
}

pub(crate) fn register_sports_match(
    match_id: &str,
    page_url: Option<&str>,
    sources: &[String],
) -> SportsRecord {
    let record = SportsRecord {
        page_url: page_url.map(str::to_string),
        sources: sources.to_vec(),
    };
    with_data(|data| {
        data.sports.insert(match_id.to_string(), record.clone());
    });
    record
}

pub(crate) fn sports_match(match_id: &str) -> Option<SportsRecord> {
    let state = state();
    let guard = state
        .data
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.sports.get(match_id).cloned()
}

pub(crate) fn register_sports_logo(url: &str) -> String {
    let id = opaque_id("sl", &["logo", url]);
    with_data(|data| {
        data.logos.insert(id.clone(), url.to_string());
    });
    id
}

pub(crate) fn sports_logo(id: &str) -> Option<String> {
    if !valid_id_or_empty("sl_", id) {
        return None;
    }
    let state = state();
    let guard = state
        .data
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.logos.get(id).cloned()
}

/// Configured persistence path is held separately from the lazy state so
/// `init` can run without creating a second registry instance.
static CONFIGURED_PATH: OnceLock<PathBuf> = OnceLock::new();
/// Serializes snapshot + temp-file rename so concurrent commands cannot
/// overwrite each other's registry snapshot or race on the shared `.tmp`.
static FLUSH_LOCK: Mutex<()> = Mutex::new(());

/// One-time app-startup hook: load the persisted mapping and configure writes.
pub fn init(path: PathBuf) {
    let loaded = load_from_path(&path);
    let state = state();
    if let Ok(mut guard) = state.data.lock() {
        *guard = loaded;
    }
    let _ = CONFIGURED_PATH.set(path);
}

/// Persists the registry once after a command's batch of registrations.
/// Failures are logged and never fail the user's command.
pub(crate) fn flush() {
    let _flush_guard = FLUSH_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(path) = CONFIGURED_PATH.get() else {
        return;
    };
    let state = state();
    if !state.dirty.swap(false, Ordering::AcqRel) {
        return;
    }
    let bytes = {
        let guard = state
            .data
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match serde_json::to_vec(&*guard) {
            Ok(bytes) => bytes,
            Err(error) => {
                log::warn!("[source-registry] failed to serialize mapping: {error}");
                state.dirty.store(true, Ordering::Release);
                return;
            }
        }
    };
    if let Some(parent) = path.parent() {
        if let Err(error) = std::fs::create_dir_all(parent) {
            log::warn!("[source-registry] failed to create mapping dir: {error}");
            state.dirty.store(true, Ordering::Release);
            return;
        }
    }
    if let Err(error) = write_registry_file(&path, &bytes) {
        log::warn!("[source-registry] failed to persist mapping: {error}");
        state.dirty.store(true, Ordering::Release);
    }
}

// Legacy import records used by the one-time Dexie migration. Raw metadata is
// sent here only while upgrading old local rows, then the browser drops it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRecord {
    pub kind: String,
    #[serde(default)]
    pub old_slug: Option<String>,
    #[serde(default)]
    pub ep: Option<String>,
    #[serde(default)]
    pub sv: Option<u8>,
    #[serde(default)]
    pub post_id: Option<String>,
    #[serde(default)]
    pub href: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub match_id: Option<String>,
    #[serde(default)]
    pub footybite_url: Option<String>,
    #[serde(default)]
    pub home_logo: Option<String>,
    #[serde(default)]
    pub away_logo: Option<String>,
    #[serde(default)]
    pub sources: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home_logo_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub away_logo_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<String>>,
}

fn migrate_cover_file(
    app: &tauri::AppHandle,
    subdir: &str,
    old_slug: &str,
    new_id: &str,
) -> Option<String> {
    use tauri::Manager;
    if !is_safe_name(old_slug) || !is_safe_name(new_id) {
        return None;
    }
    let root = app.path().app_data_dir().ok()?.join(subdir);
    let exts = ["jpg", "jpeg", "png", "webp", "avif", "gif"];
    for ext in exts {
        let src = root.join(format!("{old_slug}.{ext}"));
        if !src.is_file() {
            continue;
        }
        let dst = root.join(format!("{new_id}.{ext}"));
        if dst.is_file() {
            return Some(dst.to_string_lossy().into_owned());
        }
        match std::fs::rename(&src, &dst) {
            Ok(()) => return Some(dst.to_string_lossy().into_owned()),
            Err(error) => {
                log::warn!("[source-registry] legacy cover rename failed: {error}");
                return None;
            }
        }
    }
    None
}

fn empty_legacy_result() -> LegacyResult {
    LegacyResult {
        id: None,
        source_id: None,
        cover_path: None,
        home_logo_id: None,
        away_logo_id: None,
        sources: None,
    }
}

fn migrate_legacy_records(
    records: Vec<LegacyRecord>,
    mut migrate_cover: impl FnMut(&str, &str, &str) -> Option<String>,
) -> Vec<LegacyResult> {
    let mut out = Vec::with_capacity(records.len());
    for record in records {
        let result = match record.kind.as_str() {
            "hhpanda_show" => {
                let Some(old_slug) = record.old_slug.as_deref() else {
                    log::warn!(
                        "[source-registry] legacy record skipped: hhpanda_show missing oldSlug"
                    );
                    out.push(empty_legacy_result());
                    continue;
                };
                if !is_safe_name(old_slug) {
                    log::warn!(
                        "[source-registry] legacy record skipped: hhpanda_show invalid slug"
                    );
                    out.push(empty_legacy_result());
                    continue;
                }
                let id = register_hhpanda_show(
                    old_slug,
                    record.url.as_deref().unwrap_or(""),
                    record.thumbnail.as_deref(),
                );
                let cover_path = migrate_cover("hhpanda-covers", old_slug, &id);
                LegacyResult {
                    id: Some(id),
                    source_id: None,
                    cover_path,
                    home_logo_id: None,
                    away_logo_id: None,
                    sources: None,
                }
            }
            "hhpanda_episode" => {
                let Some(old_slug) = record.old_slug.as_deref() else {
                    log::warn!(
                        "[source-registry] legacy record skipped: hhpanda_episode missing oldSlug"
                    );
                    out.push(empty_legacy_result());
                    continue;
                };
                if !is_safe_name(old_slug) {
                    log::warn!(
                        "[source-registry] legacy record skipped: hhpanda_episode invalid slug"
                    );
                    out.push(empty_legacy_result());
                    continue;
                }
                let post_id = record.post_id.as_deref().unwrap_or_default();
                let ep = record.ep.as_deref().unwrap_or_default();
                let href = record.href.as_deref().unwrap_or_default();
                let sv = record.sv.unwrap_or(1);
                let show_id = register_hhpanda_show(
                    old_slug,
                    record.url.as_deref().unwrap_or(""),
                    record.thumbnail.as_deref(),
                );
                let source_id = register_hhpanda_episode(&show_id, old_slug, post_id, ep, sv, href);
                LegacyResult {
                    id: Some(show_id),
                    source_id: Some(source_id),
                    cover_path: None,
                    home_logo_id: None,
                    away_logo_id: None,
                    sources: None,
                }
            }
            "stp_show" => {
                let Some(old_slug) = record.old_slug.as_deref() else {
                    log::warn!("[source-registry] legacy record skipped: video-source-2-show missing oldSlug");
                    out.push(empty_legacy_result());
                    continue;
                };
                if !is_safe_name(old_slug) {
                    log::warn!(
                        "[source-registry] legacy record skipped: video-source-2-show invalid slug"
                    );
                    out.push(empty_legacy_result());
                    continue;
                }
                let poster = record.poster.as_deref();
                let id = register_stp_show(old_slug, record.url.as_deref(), poster);
                let cover_path = migrate_cover("stp-covers", old_slug, &id);
                LegacyResult {
                    id: Some(id),
                    source_id: None,
                    cover_path,
                    home_logo_id: None,
                    away_logo_id: None,
                    sources: None,
                }
            }
            "sports_match" => {
                let Some(match_id) = record.match_id.as_deref() else {
                    log::warn!(
                        "[source-registry] legacy record skipped: sports_match missing matchId"
                    );
                    out.push(empty_legacy_result());
                    continue;
                };
                if !is_safe_name(match_id) {
                    log::warn!(
                        "[source-registry] legacy record skipped: sports_match invalid match id"
                    );
                    out.push(empty_legacy_result());
                    continue;
                }
                let aliases: Vec<String> = record
                    .sources
                    .iter()
                    .map(|source| crate::log_redaction::alias_for_target(source))
                    .collect();
                register_sports_match(match_id, record.footybite_url.as_deref(), &aliases);
                let home_logo_id = record.home_logo.as_deref().map(register_sports_logo);
                let away_logo_id = record.away_logo.as_deref().map(register_sports_logo);
                LegacyResult {
                    id: Some(match_id.to_string()),
                    source_id: None,
                    cover_path: None,
                    home_logo_id,
                    away_logo_id,
                    sources: Some(aliases),
                }
            }
            _ => {
                log::warn!("[source-registry] legacy record skipped: unknown kind");
                out.push(empty_legacy_result());
                continue;
            }
        };
        out.push(result);
    }
    out
}

#[tauri::command]
pub fn source_migrate_legacy(
    app: tauri::AppHandle,
    records: Vec<LegacyRecord>,
) -> Result<Vec<LegacyResult>, String> {
    let out = migrate_legacy_records(records, |subdir, old_slug, new_id| {
        migrate_cover_file(&app, subdir, old_slug, new_id)
    });
    flush();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(tag: &str) -> PathBuf {
        std::env::temp_dir()
            .join(format!("drplay_registry_{}_{tag}", std::process::id()))
            .join("registry.json")
    }

    #[test]
    fn opaque_ids_do_not_embed_slug_or_domain_suffix() {
        let id = opaque_id("vs1", &["show", "tien-nghich"]);
        assert!(id.starts_with("vs1_"));
        assert!(!id.contains("tien-nghich"));
        assert_eq!(id.len(), 4 + ID_HEX_CHARS);
        assert!(is_safe_name(&id));
    }

    #[test]
    fn hhpanda_and_stp_ids_are_deterministic_and_distinct() {
        let a = opaque_id("vs1", &["show", "same"]);
        let b = opaque_id("vs1", &["show", "same"]);
        let c = opaque_id("vs2", &["show", "same"]);
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn legacy_record_shape_deserializes_camel_case() {
        let record: LegacyRecord = serde_json::from_value(serde_json::json!({
            "kind": "hhpanda_show",
            "oldSlug": "old",
            "url": "https://example.invalid/old",
            "thumbnail": "https://example.invalid/cover.jpg"
        }))
        .expect("record");
        assert_eq!(record.kind, "hhpanda_show");
        assert_eq!(record.old_slug.as_deref(), Some("old"));
    }

    #[test]
    fn persisted_registry_round_trips_records() {
        let path = temp_path("roundtrip");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
        let mut data = RegistryData::default();
        data.sports.insert(
            "abc".to_string(),
            SportsRecord {
                page_url: Some("https://example.invalid/match".to_string()),
                sources: vec!["sports-source-2".to_string()],
            },
        );
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, serde_json::to_vec(&data).unwrap()).unwrap();
        let loaded = load_from_path(&path);
        assert_eq!(loaded.sports["abc"].sources, vec!["sports-source-2"]);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn protected_registry_round_trips_and_hides_raw_payload() {
        let path = temp_path("protected");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut data = RegistryData::default();
        data.sports.insert(
            "abc".to_string(),
            SportsRecord {
                page_url: Some("https://example.invalid/secret-match".to_string()),
                sources: vec!["sports-source-2".to_string()],
            },
        );
        write_registry_file(&path, &serde_json::to_vec(&data).unwrap()).unwrap();
        let raw = std::fs::read(&path).unwrap();
        #[cfg(windows)]
        {
            assert!(raw.starts_with(PROTECTED_MAGIC));
            assert!(!raw.windows(15).any(|w| w == b"example.invalid"));
        }
        let loaded = load_from_path(&path);
        assert_eq!(
            loaded.sports["abc"].page_url.as_deref(),
            Some("https://example.invalid/secret-match")
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn legacy_batch_isolates_bad_records_and_registers_valid_ones() {
        let records: Vec<LegacyRecord> = serde_json::from_value(serde_json::json!([
            { "kind": "stp_show" },
            { "kind": "stp_show", "oldSlug": "batch-valid" }
        ]))
        .expect("records");
        let results = migrate_legacy_records(records, |_, _, _| None);
        assert_eq!(results.len(), 2);
        assert!(results[0].id.is_none());
        let id = results[1].id.clone().expect("valid record id");
        assert_eq!(id, opaque_id("vs2", &["show", "batch-valid"]));
        let record = stp_show(&id).expect("registered show");
        assert_eq!(record.slug, "batch-valid");
        assert_eq!(record.source, "video-source-2");
    }

    #[test]
    fn corrupt_registry_falls_back_to_empty() {
        let path = temp_path("corrupt");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"{not-json").unwrap();
        let loaded = load_from_path(&path);
        assert!(loaded.sports.is_empty());
        assert!(loaded.shows.is_empty());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn canonical_ids_require_24_lower_hex_after_prefix() {
        assert!(is_canonical_opaque_id(
            "vs2_",
            "vs2_0123456789abcdef01234567"
        ));
        assert!(is_canonical_opaque_id(
            "vs1_",
            "vs1_0123456789abcdef01234567"
        ));
        assert!(is_canonical_opaque_id(
            "ve1_",
            "ve1_0123456789abcdef01234567"
        ));
        assert!(!is_canonical_opaque_id("vs2_", "vs2_0123456789abcdef"));
        assert!(!is_canonical_opaque_id("vs2_", "show-a"));
        assert!(!is_canonical_opaque_id(
            "vs2_",
            "vs2_0123456789ABCDEF01234567"
        ));
    }

    #[test]
    fn stp_show_lookup_distinguishes_format_and_unknown() {
        let id = register_stp_show("lookup-format-test", None, None);
        assert!(stp_show_lookup(&id).is_ok());
        assert_eq!(
            stp_show_lookup("vs2_0123456789abcdef").unwrap_err(),
            LookupError::InvalidIdFormat
        );
        assert_eq!(
            stp_show_lookup("show-a").unwrap_err(),
            LookupError::InvalidIdFormat
        );
        assert_eq!(
            stp_show_lookup("vs2_ffffffffffffffffffffffff").unwrap_err(),
            LookupError::UnknownId
        );
        assert_eq!(
            hhpanda_episode_lookup("ve1_0123456789abcdef").unwrap_err(),
            LookupError::InvalidIdFormat
        );
        assert_eq!(
            hhpanda_show_lookup("vs1_0123456789abcdef").unwrap_err(),
            LookupError::InvalidIdFormat
        );
    }

    #[test]
    fn lookup_miss_classification_tracks_registry_load_failure() {
        assert_eq!(classify_miss(false, false, false), LookupError::UnknownId);
        assert_eq!(
            classify_miss(true, true, false),
            LookupError::RegistryUnavailable
        );
        assert_eq!(classify_miss(true, false, false), LookupError::UnknownId);
        assert_eq!(
            classify_miss(false, true, true),
            LookupError::RegistryUnavailable
        );
    }
}
