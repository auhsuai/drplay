//! Telegram profile cache and avatar bytes persistence.

use std::fs;
use std::io;
use std::path::PathBuf;

use super::super::error::TelegramError;
use super::super::types::{avatar_data_url, BasicProfile, StoredProfile, TelegramProfile};
use super::{atomic_write, SESSION_FILE_NAME};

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

#[cfg(test)]
mod tests {
    use super::super::temp_dir;
    use super::*;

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
}
