//! Making a server-supplied error body safe to quote.
//!
//! The same rule `file_download` applies: the body comes from Google, not from
//! us, so it cannot carry *our* credentials — but it can echo a signed URL or a
//! token a proxy or a debug build put in its response, and this text ends up in
//! a message and a log line. The engine therefore flattens it to one line,
//! redacts credential-shaped runs and truncates it.
//!
//! `file_download::sanitize_error_detail` is the identical function; it lives
//! here as well because P1 must not modify that module (its own split is a
//! separate, behavior-preserving task). When both modules are split, this must
//! move to one shared helper instead of staying duplicated.

use super::constants::{MAX_ERROR_DETAIL_CHARS, MIN_SECRET_RUN_CHARS, REDACTED};

/// `true` for characters that appear in credentials but rarely in 40+ char
/// prose runs (base64url, JWT, API-key alphabets plus their punctuation).
fn is_credential_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~' | '+' | '/' | '=')
}

/// Flatten, redact and truncate a server error body so it can be embedded in a
/// one-line message:
///
/// 1. every control character (including `\n` / `\r`) becomes a space and
///    whitespace runs collapse, so the message stays one log line;
/// 2. any run of [`MIN_SECRET_RUN_CHARS`] or more credential characters is
///    replaced by [`REDACTED`] — prose has no such run, a token always does;
/// 3. the result is cut to [`MAX_ERROR_DETAIL_CHARS`] characters (chars, not
///    bytes, so a multi-byte character is never split).
pub(crate) fn sanitize_error_detail(raw: &str) -> String {
    let mut spaced = String::with_capacity(raw.len());
    let mut last_was_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !last_was_space {
                spaced.push(' ');
            }
            last_was_space = true;
        } else {
            spaced.push(ch);
            last_was_space = false;
        }
    }
    let trimmed = spaced.trim();

    let mut redacted = String::with_capacity(trimmed.len());
    let mut run_start = 0usize;
    let mut run_len = 0usize;
    for (idx, ch) in trimmed.char_indices() {
        if is_credential_char(ch) {
            if run_len == 0 {
                run_start = idx;
            }
            run_len += 1;
            continue;
        }
        if run_len >= MIN_SECRET_RUN_CHARS {
            redacted.push_str(REDACTED);
        } else if run_len > 0 {
            redacted.push_str(&trimmed[run_start..idx]);
        }
        run_len = 0;
        redacted.push(ch);
    }
    if run_len >= MIN_SECRET_RUN_CHARS {
        redacted.push_str(REDACTED);
    } else if run_len > 0 {
        redacted.push_str(&trimmed[run_start..]);
    }

    redacted.chars().take(MAX_ERROR_DETAIL_CHARS).collect()
}
