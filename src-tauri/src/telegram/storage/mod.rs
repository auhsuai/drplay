//! Telegram local persistence: MTProto session JSON, profile cache, avatar bytes.
//!
//! Threat model: files are protected best-effort against other non-admin local
//! accounts via an owner-only DACL on Windows. Administrators, SYSTEM and code
//! running as the same user can still read them. Build-time api_hash
//! obfuscation is not encryption either.

mod atomic;
mod profile;
mod session;

pub(crate) use atomic::atomic_write;
pub use profile::TelegramPaths;
pub use session::FileSession;
#[allow(unused_imports)]
pub use session::FileSessionError;

const SESSION_FILE_NAME: &str = "session.json";

#[cfg(test)]
use std::fs;
#[cfg(test)]
use std::path::PathBuf;

#[cfg(test)]
fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "drplay_telegram_storage_{}_{}_{}",
        std::process::id(),
        tag,
        uuid::Uuid::new_v4()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("temp dir");
    dir
}
