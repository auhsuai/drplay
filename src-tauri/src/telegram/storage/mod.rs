//! Telegram local persistence: MTProto session JSON, profile cache, avatar bytes.
//!
//! Threat model: files are protected best-effort against other non-admin local
//! accounts via an owner-only DACL on Windows. Administrators, SYSTEM and code
//! running as the same user can still read them. Build-time api_hash
//! obfuscation is not encryption either.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use grammers_client::session::types::{
    ChannelState, DcOption, PeerId, PeerInfo, UpdateState, UpdatesState,
};
use grammers_client::session::{BoxFuture, Session, SessionData};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::error::TelegramError;
use super::types::{avatar_data_url, BasicProfile, StoredProfile, TelegramProfile};

const SESSION_FILE_NAME: &str = "session.json";
const PROFILE_FILE_NAME: &str = "profile.json";
const AVATAR_FILE_NAME: &str = "avatar.bin";

#[derive(Debug, Clone)]
pub struct TelegramPaths {
    root: PathBuf,
}

impl TelegramPaths {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn session_path(&self) -> PathBuf {
        self.root.join(SESSION_FILE_NAME)
    }

    pub fn profile_path(&self) -> PathBuf {
        self.root.join(PROFILE_FILE_NAME)
    }

    pub fn avatar_path(&self) -> PathBuf {
        self.root.join(AVATAR_FILE_NAME)
    }

    pub fn load_profile(&self) -> Option<TelegramProfile> {
        let bytes = match fs::read(self.profile_path()) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return None,
            Err(err) => {
                log::warn!("[telegram] profile cache read failed: {err}");
                return None;
            }
        };
        let stored: StoredProfile = match serde_json::from_slice(&bytes) {
            Ok(profile) => profile,
            Err(err) => {
                log::warn!("[telegram] profile cache parse failed: {err}");
                return None;
            }
        };
        let avatar_data_url = match fs::read(self.avatar_path()) {
            Ok(bytes) if !bytes.is_empty() => Some(avatar_data_url(&bytes)),
            Ok(_) => None,
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => {
                log::warn!("[telegram] avatar cache read failed: {err}");
                None
            }
        };
        Some(TelegramProfile {
            id: stored.id,
            first_name: stored.first_name,
            last_name: stored.last_name,
            full_name: stored.full_name,
            username: stored.username,
            avatar_data_url,
        })
    }

    pub fn save_profile(
        &self,
        basic: &BasicProfile,
        avatar_bytes: Option<&[u8]>,
    ) -> Result<(), TelegramError> {
        let stored = StoredProfile::from_basic(basic);
        let bytes = serde_json::to_vec(&stored).map_err(|err| {
            log::warn!("[telegram] profile cache serialize failed: {err}");
            TelegramError::IoError
        })?;
        atomic_write(&self.profile_path(), &bytes).map_err(|err| {
            log::warn!("[telegram] profile cache save failed: {err}");
            TelegramError::IoError
        })?;
        match avatar_bytes.filter(|bytes| !bytes.is_empty()) {
            Some(bytes) => atomic_write(&self.avatar_path(), bytes).map_err(|err| {
                log::warn!("[telegram] avatar save failed: {err}");
                TelegramError::IoError
            })?,
            None => match fs::remove_file(self.avatar_path()) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => log::warn!("[telegram] stale avatar removal failed: {err}"),
            },
        }
        Ok(())
    }

    pub fn clear_all(&self) -> Result<(), TelegramError> {
        let mut failed = false;
        for path in [self.session_path(), self.profile_path(), self.avatar_path()] {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => {
                    let name = path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("file");
                    log::warn!("[telegram] failed to remove {name}: {err}");
                    failed = true;
                }
            }
        }
        if failed {
            Err(TelegramError::IoError)
        } else {
            Ok(())
        }
    }
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid target path"))?;
    fs::create_dir_all(parent)?;
    harden_path(parent, true);

    let tmp_path = parent.join(format!(
        ".tmp_{}_{}",
        std::process::id(),
        Uuid::new_v4()
    ));
    let written = (|| -> io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        replace_file(&tmp_path, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    written?;
    harden_path(path, false);
    Ok(())
}

fn replace_file(tmp: &Path, target: &Path) -> io::Result<()> {
    #[cfg(windows)]
    if target.exists() {
        // Windows rename does not replace an existing destination.
        let _ = fs::remove_file(target);
    }
    fs::rename(tmp, target)
}

fn harden_path(path: &Path, is_dir: bool) {
    #[cfg(windows)]
    {
        if let Err(reason) = windows_acl::apply_owner_only(path, is_dir) {
            log::warn!("[telegram] owner-only ACL not applied: {reason}");
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (path, is_dir);
    }
}

#[cfg(windows)]
mod windows_acl {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    fn to_wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_wide(ptr: *const u16) -> String {
        let mut len = 0usize;
        // SAFETY: ptr is a NUL-terminated string returned by Win32.
        unsafe {
            while *ptr.add(len) != 0 {
                len += 1;
            }
            String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
        }
    }

    fn current_user_sid() -> Result<String, String> {
        let mut token: HANDLE = ptr::null_mut();
        // SAFETY: valid out-pointer and pseudo process handle.
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
        if ok == 0 || token.is_null() {
            return Err("OpenProcessToken failed".to_string());
        }

        let mut needed: u32 = 0;
        // SAFETY: first call queries required buffer length only.
        unsafe {
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            // SAFETY: token was opened above.
            unsafe { CloseHandle(token) };
            return Err("GetTokenInformation length query failed".to_string());
        }

        let words = (needed as usize + std::mem::size_of::<usize>() - 1)
            / std::mem::size_of::<usize>();
        let mut buffer = vec![0usize; words.max(1)];
        let mut returned: u32 = 0;
        // SAFETY: buffer is aligned and at least `needed` bytes.
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast::<c_void>(),
                needed,
                &mut returned,
            )
        };
        // SAFETY: token was opened above.
        unsafe { CloseHandle(token) };
        if ok == 0 {
            return Err("GetTokenInformation(TokenUser) failed".to_string());
        }

        // SAFETY: buffer holds a TOKEN_USER whose SID lives inside the buffer.
        let sid = unsafe { (*(buffer.as_ptr() as *const TOKEN_USER)).User.Sid };
        if sid.is_null() {
            return Err("token user SID is null".to_string());
        }
        let mut sid_string: *mut u16 = ptr::null_mut();
        // SAFETY: sid is valid; sid_string receives a LocalAlloc'd UTF-16 string.
        let ok = unsafe { ConvertSidToStringSidW(sid, &mut sid_string) };
        if ok == 0 || sid_string.is_null() {
            return Err("ConvertSidToStringSidW failed".to_string());
        }
        let text = read_wide(sid_string);
        // SAFETY: sid_string came from ConvertSidToStringSidW (LocalAlloc).
        unsafe { LocalFree(sid_string.cast::<c_void>()) };
        Ok(text)
    }

    /// Replace the path's DACL with a protected single ACE granting full access
    /// to the current user only. Best effort: callers log and continue on error.
    pub fn apply_owner_only(path: &Path, is_dir: bool) -> Result<(), String> {
        let sid = current_user_sid()?;
        let sddl = if is_dir {
            format!("D:P(A;OICI;FA;;;{sid})")
        } else {
            format!("D:P(A;;FA;;;{sid})")
        };
        let sddl_wide = to_wide(&sddl);

        let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
        // SAFETY: sddl_wide is NUL-terminated; descriptor is freed below.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                ptr::null_mut(),
            )
        };
        if ok == 0 || descriptor.is_null() {
            return Err("ConvertStringSecurityDescriptorToSecurityDescriptorW failed".to_string());
        }

        let mut present = 0i32;
        let mut dacl: *mut ACL = ptr::null_mut();
        let mut defaulted = 0i32;
        // SAFETY: descriptor is valid; out-pointers receive the DACL.
        let ok = unsafe {
            GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted)
        };
        if ok == 0 || present == 0 || dacl.is_null() {
            // SAFETY: descriptor was allocated above.
            unsafe { LocalFree(descriptor.cast::<c_void>()) };
            return Err("GetSecurityDescriptorDacl failed".to_string());
        }

        let path_wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: path_wide and dacl are valid for the call.
        let status = unsafe {
            SetNamedSecurityInfoW(
                path_wide.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                dacl,
                ptr::null_mut(),
            )
        };
        // SAFETY: descriptor was allocated above.
        unsafe { LocalFree(descriptor.cast::<c_void>()) };
        if status != 0 {
            return Err(format!("SetNamedSecurityInfoW failed (code {status})"));
        }
        Ok(())
    }
}

#[derive(Debug)]
pub enum FileSessionError {
    Poisoned,
    Io(io::Error),
    Encode(String),
}

impl std::fmt::Display for FileSessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Poisoned => write!(f, "session lock is poisoned"),
            Self::Io(err) => write!(f, "session file I/O error: {err}"),
            Self::Encode(err) => write!(f, "session serialization error: {err}"),
        }
    }
}

impl std::error::Error for FileSessionError {}

#[derive(Serialize, Deserialize)]
struct PersistedSession {
    home_dc: i32,
    dc_options: Vec<(i32, DcOption)>,
    peer_infos: Vec<(PeerId, PeerInfo)>,
    updates_state: UpdatesState,
}

impl PersistedSession {
    fn from_data(data: &SessionData) -> Self {
        Self {
            home_dc: data.home_dc,
            dc_options: data
                .dc_options
                .iter()
                .map(|(id, option)| (*id, option.clone()))
                .collect(),
            peer_infos: data
                .peer_infos
                .iter()
                .map(|(id, peer)| (*id, peer.clone()))
                .collect(),
            updates_state: data.updates_state.clone(),
        }
    }

    fn into_data(self) -> SessionData {
        let mut data = SessionData {
            home_dc: self.home_dc,
            ..Default::default()
        };
        for (id, option) in self.dc_options {
            data.dc_options.insert(id, option);
        }
        data.peer_infos = self.peer_infos.into_iter().collect();
        data.updates_state = self.updates_state;
        data
    }
}

pub struct FileSession {
    path: PathBuf,
    data: Mutex<SessionData>,
    /// Serializes concurrent snapshot+write cycles from multiple clients
    /// (login client + long-lived transfer client) sharing this session.
    save_lock: Mutex<()>,
}

impl FileSession {
    pub fn fresh(path: PathBuf) -> Self {
        Self {
            path,
            data: Mutex::new(SessionData::default()),
            save_lock: Mutex::new(()),
        }
    }

    pub fn load(path: PathBuf) -> Result<Option<Self>, FileSessionError> {
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(FileSessionError::Io(err)),
        };
        let persisted: PersistedSession = serde_json::from_slice(&bytes)
            .map_err(|err| FileSessionError::Encode(err.to_string()))?;
        Ok(Some(Self {
            path,
            data: Mutex::new(persisted.into_data()),
            save_lock: Mutex::new(()),
        }))
    }

    fn lock(&self) -> Result<MutexGuard<'_, SessionData>, FileSessionError> {
        self.data.lock().map_err(|_| FileSessionError::Poisoned)
    }

    fn snapshot(&self) -> Result<SessionData, FileSessionError> {
        let data = self.lock()?;
        Ok(SessionData {
            home_dc: data.home_dc,
            dc_options: data.dc_options.clone(),
            peer_infos: data.peer_infos.clone(),
            updates_state: data.updates_state.clone(),
        })
    }

    pub fn save_now(&self) -> Result<(), FileSessionError> {
        let _save_guard = self
            .save_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let snapshot = self.snapshot()?;
        let persisted = PersistedSession::from_data(&snapshot);
        let bytes = serde_json::to_vec(&persisted)
            .map_err(|err| FileSessionError::Encode(err.to_string()))?;
        atomic_write(&self.path, &bytes).map_err(FileSessionError::Io)
    }

    /// A valid logged-in session must have the self user cached. A file can
    /// exist before login finishes (the pool persists the DC auth key on first
    /// connect), so file existence alone is not treated as "connected".
    pub fn has_self_user(&self) -> bool {
        self.lock().is_ok_and(|data| {
            data.peer_infos.values().any(|peer| {
                matches!(
                    peer,
                    PeerInfo::User {
                        is_self: Some(true),
                        ..
                    }
                )
            })
        })
    }
}

impl Session for FileSession {
    type Error = FileSessionError;

    fn home_dc_id(&self) -> Result<i32, Self::Error> {
        Ok(self.lock()?.home_dc)
    }

    fn set_home_dc_id(&self, dc_id: i32) -> BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            {
                let mut data = self.lock()?;
                data.home_dc = dc_id;
            }
            self.save_now()
        })
    }

    fn dc_option(&self, dc_id: i32) -> Result<Option<DcOption>, Self::Error> {
        Ok(self.lock()?.dc_options.get(&dc_id).cloned())
    }

    fn set_dc_option(&self, dc_option: &DcOption) -> BoxFuture<'_, Result<(), Self::Error>> {
        let dc_option = dc_option.clone();
        Box::pin(async move {
            {
                let mut data = self.lock()?;
                data.dc_options.insert(dc_option.id, dc_option);
            }
            self.save_now()
        })
    }

    fn peer(&self, peer: PeerId) -> BoxFuture<'_, Result<Option<PeerInfo>, Self::Error>> {
        Box::pin(async move { Ok(self.lock()?.peer_infos.get(&peer).cloned()) })
    }

    fn cache_peer(&self, peer: PeerInfo) -> BoxFuture<'_, Result<(), Self::Error>> {
        let peer = peer.clone();
        Box::pin(async move {
            {
                let mut data = self.lock()?;
                data.peer_infos
                    .entry(peer.id())
                    .or_insert_with(|| peer.clone())
                    .extend_info(&peer);
            }
            self.save_now()
        })
    }

    fn updates_state(&self) -> BoxFuture<'_, Result<UpdatesState, Self::Error>> {
        Box::pin(async move { Ok(self.lock()?.updates_state.clone()) })
    }

    fn set_update_state(
        &self,
        update: UpdateState,
    ) -> BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            {
                let mut data = self.lock()?;
                match update {
                    UpdateState::All(updates_state) => {
                        data.updates_state = updates_state;
                    }
                    UpdateState::Primary { pts, date, seq } => {
                        data.updates_state.pts = pts;
                        data.updates_state.date = date;
                        data.updates_state.seq = seq;
                    }
                    UpdateState::Secondary { qts } => {
                        data.updates_state.qts = qts;
                    }
                    UpdateState::Channel { id, pts } => {
                        data.updates_state.channels.retain(|c| c.id != id);
                        data.updates_state.channels.push(ChannelState { id, pts });
                    }
                }
            }
            self.save_now()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddrV4, SocketAddrV6};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_telegram_storage_{}_{}_{}",
            std::process::id(),
            tag,
            Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[tokio::test]
    async fn session_roundtrips_through_disk() {
        let dir = temp_dir("session_roundtrip");
        let path = dir.join(SESSION_FILE_NAME);
        let session = FileSession::fresh(path.clone());

        session.set_home_dc_id(2).await.expect("set home dc");
        let dc = DcOption {
            id: 2,
            ipv4: SocketAddrV4::new(Ipv4Addr::new(127, 0, 0, 1), 443),
            ipv6: SocketAddrV6::new(Ipv6Addr::LOCALHOST, 443, 0, 0),
            auth_key: Some([7u8; 256]),
        };
        session.set_dc_option(&dc).await.expect("set dc option");
        session
            .cache_peer(PeerInfo::User {
                id: 42,
                auth: Some(grammers_client::session::types::PeerAuth::from_hash(99)),
                bot: Some(false),
                is_self: Some(true),
            })
            .await
            .expect("cache peer");
        session
            .set_update_state(UpdateState::All(UpdatesState {
                pts: 1,
                qts: 2,
                date: 3,
                seq: 4,
                channels: vec![ChannelState { id: 5, pts: 6 }],
            }))
            .await
            .expect("set update state");

        let loaded = FileSession::load(path)
            .expect("load results")
            .expect("session exists");
        assert_eq!(loaded.home_dc_id().unwrap(), 2);
        assert_eq!(loaded.dc_option(2).unwrap().unwrap().auth_key, Some([7u8; 256]));
        let peer = loaded
            .peer(PeerId::user(42).unwrap())
            .await
            .unwrap()
            .expect("peer cached");
        match peer {
            PeerInfo::User { id, auth, is_self, .. } => {
                assert_eq!(id, 42);
                assert_eq!(auth.map(|auth| auth.hash()), Some(99));
                assert_eq!(is_self, Some(true));
            }
            _ => panic!("expected user peer"),
        }
        let state = loaded.updates_state().await.unwrap();
        assert_eq!(state.pts, 1);
        assert_eq!(state.channels, vec![ChannelState { id: 5, pts: 6 }]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_session_file_is_an_error_not_a_panic() {
        let dir = temp_dir("corrupt");
        let path = dir.join(SESSION_FILE_NAME);
        fs::write(&path, b"{ definitely not json").unwrap();
        assert!(FileSession::load(path).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn profile_and_avatar_cache_roundtrip_and_clear() {
        let dir = temp_dir("profile");
        let paths = TelegramPaths::new(dir.clone());
        let basic = BasicProfile {
            id: 42,
            first_name: Some("Ada".into()),
            last_name: None,
            full_name: "Ada".into(),
            username: Some("ada".into()),
        };
        let avatar = [0xffu8, 0xd8, 0xff, 0xd9];
        paths.save_profile(&basic, Some(&avatar)).expect("save profile");
        let loaded = paths.load_profile().expect("profile loaded");
        assert_eq!(loaded.id, 42);
        assert_eq!(loaded.full_name, "Ada");
        assert_eq!(
            loaded.avatar_data_url.as_deref(),
            Some("data:image/jpeg;base64,/9j/2Q==")
        );

        // Saving without avatar removes the stale avatar file.
        paths.save_profile(&basic, None).expect("save without avatar");
        let loaded = paths.load_profile().expect("profile loaded");
        assert!(loaded.avatar_data_url.is_none());
        assert!(!paths.avatar_path().exists());

        fs::write(paths.session_path(), b"x").unwrap();
        paths.clear_all().expect("clear all");
        assert!(!paths.session_path().exists());
        assert!(!paths.profile_path().exists());
        assert!(!paths.avatar_path().exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_replaces_existing_file() {
        let dir = temp_dir("atomic");
        let target = dir.join("data.json");
        atomic_write(&target, b"first").unwrap();
        atomic_write(&target, b"second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".tmp_"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn owner_only_acl_can_be_applied_to_new_files() {
        let dir = temp_dir("acl");
        let file = dir.join("secret.txt");
        atomic_write(&file, b"secret").unwrap();
        assert!(windows_acl::apply_owner_only(&file, false).is_ok());
        assert!(windows_acl::apply_owner_only(&dir, true).is_ok());
        assert_eq!(fs::read(&file).unwrap(), b"secret");
        let _ = fs::remove_dir_all(&dir);
    }
}
