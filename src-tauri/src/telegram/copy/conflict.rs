use std::collections::HashSet;

use super::types::{FOLDER_MIME, GOOGLE_NATIVE_MIME_PREFIX};
use crate::file_upload::DriveChildEntry;

// ---------------------------------------------------------------------------
// Duplicate rules (mirrors src/utils/uploadConflictRules.ts)
// ---------------------------------------------------------------------------

pub(super) fn is_folder_entry(entry: &DriveChildEntry) -> bool {
    entry.mime_type == FOLDER_MIME
}

fn split_extension(file_name: &str) -> (&str, &str) {
    match file_name.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < file_name.len() => (&file_name[..dot], &file_name[dot..]),
        _ => (file_name, ""),
    }
}

fn split_counter(stem: &str) -> (&str, u64) {
    let Some(inner) = stem.strip_suffix(')') else {
        return (stem, 1);
    };
    let Some(open) = inner.rfind(" (") else {
        return (stem, 1);
    };
    let digits = &inner[open + 2..];
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return (stem, 1);
    }
    match digits.parse::<u64>() {
        Ok(parsed) if parsed < (1u64 << 53) => (&stem[..open], parsed.saturating_add(1)),
        _ => (stem, 1),
    }
}

/// First `base (n).ext` not in `existing_names` (exact, case-sensitive match),
/// identical to `nextKeepBothFileName` in `src/utils/uploadConflictRules.ts`.
pub fn next_keep_both_file_name(file_name: &str, existing_names: &HashSet<String>) -> String {
    let (stem, extension) = split_extension(file_name);
    let (base, start) = split_counter(stem);
    let mut n = start;
    loop {
        let candidate = format!("{base} ({n}){extension}");
        if !existing_names.contains(&candidate) {
            return candidate;
        }
        n = n.saturating_add(1);
    }
}

pub(super) fn parse_rfc3339_ms(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let parse_part = |range: std::ops::Range<usize>| -> Option<i64> {
        std::str::from_utf8(&bytes[range]).ok()?.parse::<i64>().ok()
    };
    let year = parse_part(0..4)?;
    let month = parse_part(5..7)?;
    let day = parse_part(8..10)?;
    let hour = parse_part(11..13)?;
    let minute = parse_part(14..16)?;
    let second = parse_part(17..19)?;
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !(bytes[10] == b'T' || bytes[10] == b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut index = 19usize;
    let mut millis = 0i64;
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        let fraction = std::str::from_utf8(&bytes[start..index]).ok()?;
        let mut padded = fraction.chars().take(3).collect::<String>();
        while padded.len() < 3 {
            padded.push('0');
        }
        millis = padded.parse::<i64>().ok()?;
    }
    if index >= bytes.len() {
        return None;
    }
    let offset_secs = match bytes[index] {
        b'Z' | b'z' => {
            if index + 1 != bytes.len() {
                return None;
            }
            0i64
        }
        b'+' | b'-' => {
            if index + 6 != bytes.len() || bytes[index + 3] != b':' {
                return None;
            }
            let sign = if bytes[index] == b'+' { 1i64 } else { -1i64 };
            let oh = std::str::from_utf8(&bytes[index + 1..index + 3])
                .ok()?
                .parse::<i64>()
                .ok()?;
            let om = std::str::from_utf8(&bytes[index + 4..index + 6])
                .ok()?
                .parse::<i64>()
                .ok()?;
            if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
                return None;
            }
            sign * (oh * 3600 + om * 60)
        }
        _ => return None,
    };
    // Howard Hinnant's days_from_civil, shifted to the Unix epoch.
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_secs;
    Some(secs * 1_000 + millis)
}

fn modified_timestamp(entry: &DriveChildEntry) -> Option<i64> {
    entry.modified_time.as_deref().and_then(parse_rfc3339_ms)
}

/// Deterministic winner: newest parseable modifiedTime first, then id
/// descending; missing/invalid timestamps rank below any valid one.
fn pick_conflict_candidate<'a>(entries: &[&'a DriveChildEntry]) -> Option<&'a DriveChildEntry> {
    let mut best: Option<&DriveChildEntry> = None;
    for entry in entries {
        let Some(current) = best else {
            best = Some(entry);
            continue;
        };
        let better = match (modified_timestamp(entry), modified_timestamp(current)) {
            (Some(a), Some(b)) if a != b => a > b,
            (Some(_), None) => true,
            (None, Some(_)) => false,
            _ => entry.id > current.id,
        };
        if better {
            best = Some(entry);
        }
    }
    best
}

/// Existing non-folder entry with the exact same name, or `None`.
pub fn find_file_conflict<'a>(
    entries: &'a [DriveChildEntry],
    name: &str,
) -> Option<&'a DriveChildEntry> {
    let matches: Vec<&DriveChildEntry> = entries
        .iter()
        .filter(|entry| entry.name == name && !is_folder_entry(entry))
        .collect();
    pick_conflict_candidate(&matches)
}

pub(super) fn needs_identical_hash(existing: &DriveChildEntry, total_size: u64) -> bool {
    if existing.mime_type.starts_with(GOOGLE_NATIVE_MIME_PREFIX) {
        return false;
    }
    let md5 = existing
        .md5_checksum
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    !md5.is_empty() && existing.size == Some(total_size)
}

/// `true` only when a regular Drive file has the same size and md5 as the
/// local Telegram bytes; Google-native items and missing hashes are never
/// identical (mirrors `isIdenticalFile` in `uploadConflictRules.ts`).
pub fn is_identical_file(
    existing: &DriveChildEntry,
    total_size: u64,
    local_md5: Option<&str>,
) -> bool {
    if existing.mime_type.starts_with(GOOGLE_NATIVE_MIME_PREFIX) {
        return false;
    }
    let existing_md5 = existing
        .md5_checksum
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    let local_md5 = local_md5.map(str::trim).unwrap_or("");
    if existing_md5.is_empty() || local_md5.is_empty() {
        return false;
    }
    if existing.size != Some(total_size) {
        return false;
    }
    existing_md5.eq_ignore_ascii_case(local_md5)
}
