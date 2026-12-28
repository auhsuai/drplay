//! Hidden HHPanda feature gate.
//!
//! Registers the process-wide `Super+Shift+K` accelerator, brings the main
//! window forward and asks the frontend to open the key dialog. The access key
//! is checked here against a SHA-256 digest so the plaintext never ships in the
//! production bundle; the frontend only ever sends the trimmed input.

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{Error as ShortcutError, GlobalShortcutExt, ShortcutState};

/// Frontend event mirrored in `src/utils/hhpandaGate.ts`.
pub(crate) const HHPANDA_GATE_SHORTCUT_EVENT: &str = "hhpanda-gate-shortcut";
pub(crate) const HHPANDA_GATE_HOTKEY: &str = "Super+Shift+K";

/// SHA-256 of the access key. Only the digest lives in production source.
const HHPANDA_GATE_KEY_SHA256: [u8; 32] = [
    0x5a, 0xfc, 0xce, 0xa0, 0x2b, 0x38, 0xd0, 0x92, 0x01, 0x13, 0x03, 0xa1, 0xbe, 0xeb, 0x26, 0x1e,
    0x69, 0x70, 0x4f, 0xab, 0x44, 0x39, 0xef, 0xd1, 0x41, 0x49, 0xfd, 0xf8, 0x33, 0xc7, 0x44, 0x70,
];

/// Case-sensitive exact match after trimming outer whitespace only.
pub(crate) fn verify_key(input: &str) -> bool {
    let digest = Sha256::digest(input.trim().as_bytes());
    let mut diff = 0u8;
    for (actual, expected) in digest.iter().zip(HHPANDA_GATE_KEY_SHA256.iter()) {
        diff |= actual ^ expected;
    }
    diff == 0
}

/// IPC entry point used by the key dialog. Never logs or echoes the input.
#[tauri::command]
pub fn verify_hhpanda_gate_key(key: String) -> bool {
    verify_key(&key)
}

/// Registers the global shortcut. Any failure is logged with context and
/// swallowed so startup and the rest of the app keep working.
pub(crate) fn install(app: &AppHandle) {
    let result = app
        .global_shortcut()
        .on_shortcut(HHPANDA_GATE_HOTKEY, |app, _shortcut, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            crate::tray::restore_main_window(app);
            if let Err(error) = app.emit(HHPANDA_GATE_SHORTCUT_EVENT, ()) {
                log::warn!("[hhpanda_gate] failed to emit {HHPANDA_GATE_SHORTCUT_EVENT}: {error}");
            }
        });
    if let Err(error) = result {
        match error {
            ShortcutError::GlobalHotkey(message) => {
                log::warn!(
                    "[hhpanda_gate] shortcut {HHPANDA_GATE_HOTKEY} refused or already in use: {message}"
                );
            }
            other => {
                log::warn!(
                    "[hhpanda_gate] shortcut {HHPANDA_GATE_HOTKEY} registration failed: {other}"
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

    const TEST_KEY: &str = "Gr@26Sq6%U3dG^r%m13u@@G3sgIQI*@G";

    #[test]
    fn accepts_the_exact_key() {
        assert!(verify_key(TEST_KEY));
    }

    #[test]
    fn trims_only_outer_whitespace() {
        assert!(verify_key(&format!("  {TEST_KEY}\t\n")));
    }

    #[test]
    fn rejects_case_change() {
        assert!(!verify_key(&TEST_KEY.to_lowercase()));
        assert!(!verify_key(&TEST_KEY.to_uppercase()));
    }

    #[test]
    fn rejects_single_character_difference() {
        let altered = TEST_KEY.replace('@', "#");
        assert!(!verify_key(&altered));
    }

    #[test]
    fn rejects_empty_whitespace_and_embedded_whitespace() {
        assert!(!verify_key(""));
        assert!(!verify_key("   "));
        let with_inner_space = format!("{} {}", &TEST_KEY[..5], &TEST_KEY[5..]);
        assert!(!verify_key(&with_inner_space));
    }

    #[test]
    fn stored_hash_matches_the_expected_key_digest() {
        let digest = Sha256::digest(TEST_KEY.as_bytes());
        assert_eq!(digest.as_slice(), &HHPANDA_GATE_KEY_SHA256);
    }

    #[test]
    fn command_accepts_valid_key_and_rejects_invalid_key() {
        assert!(verify_hhpanda_gate_key(TEST_KEY.to_string()));
        assert!(!verify_hhpanda_gate_key("not-the-key".to_string()));
    }

    #[test]
    fn accelerator_parses_and_matches_windows_key_plus_shift_k() {
        let parsed: Shortcut = HHPANDA_GATE_HOTKEY
            .parse()
            .expect("Super+Shift+K must be a valid accelerator");
        assert!(parsed.matches(Modifiers::SUPER | Modifiers::SHIFT, Code::KeyK));
    }
}
