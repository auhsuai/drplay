//! Small UTC / Europe-London time helpers (no chrono dependency).

use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const SECONDS_PER_DAY: i64 = 86_400;

/// Days since 1970-01-01 for a proleptic Gregorian civil date.
pub(crate) fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 {
        month as i64 - 3
    } else {
        month as i64 + 9
    };
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub(crate) fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { y + 1 } else { y }, month, day)
}

/// 0 = Sunday .. 6 = Saturday.
pub(crate) fn weekday_from_days(z: i64) -> u32 {
    (z + 4).rem_euclid(7) as u32
}

pub(crate) fn floor_day(epoch: i64) -> i64 {
    epoch.div_euclid(SECONDS_PER_DAY) * SECONDS_PER_DAY
}

pub(crate) fn parse_iso_utc(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 16 {
        return None;
    }
    let num = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = s.get(range)?;
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        part.parse::<i64>().ok()
    };
    if bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' || bytes[13] != b':' {
        return None;
    }
    let year = num(0..4)?;
    let month = num(5..7)? as u32;
    let day = num(8..10)? as u32;
    let hour = num(11..13)?;
    let minute = num(14..16)?;
    let second = if bytes.len() >= 19 && bytes[16] == b':' {
        num(17..19)?
    } else {
        0
    };
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * SECONDS_PER_DAY + hour * 3600 + minute * 60 + second)
}

/// Parses ISO-8601 with an optional `Z` or `±HH:MM` offset (and optional
/// fractional seconds), e.g. Thapcam `2027-01-02T19:30:00+07:00`.
pub(crate) fn parse_iso_rfc3339(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 16 {
        return None;
    }
    let (core, rest) = if s.len() >= 19 && s.as_bytes()[16] == b':' {
        (&s[..19], &s[19..])
    } else {
        (&s[..16], &s[16..])
    };
    let mut normalized = core.to_string();
    if core.len() == 16 {
        normalized.push_str(":00");
    }
    let naive = parse_iso_utc(&format!("{normalized}Z"))?;
    let mut rest = rest;
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction
            .bytes()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        rest = &fraction[digits..];
    }
    if rest.is_empty() || rest.eq_ignore_ascii_case("z") {
        return Some(naive);
    }
    let sign = match rest.as_bytes()[0] {
        b'+' => -1i64,
        b'-' => 1i64,
        _ => return None,
    };
    let offset = rest.get(1..)?;
    let (hours, minutes) = if let Some((h, m)) = offset.split_once(':') {
        if h.len() != 2 || m.len() != 2 {
            return None;
        }
        (h, m)
    } else if offset.len() == 4 {
        (&offset[..2], &offset[2..])
    } else {
        return None;
    };
    if !hours.bytes().all(|b| b.is_ascii_digit()) || !minutes.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let hours = hours.parse::<i64>().ok()?;
    let minutes = minutes.parse::<i64>().ok()?;
    if hours > 23 || minutes > 59 {
        return None;
    }
    Some(naive + sign * (hours * 3600 + minutes * 60))
}

pub(crate) fn format_iso_utc(epoch: i64) -> String {
    let days = epoch.div_euclid(SECONDS_PER_DAY);
    let secs = epoch.rem_euclid(SECONDS_PER_DAY);
    let (year, month, day) = civil_from_days(days);
    let hour = secs / 3600;
    let minute = (secs % 3600) / 60;
    let second = secs % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

#[cfg(test)]
pub(crate) fn format_date_utc(epoch: i64) -> String {
    let (year, month, day) = civil_from_days(epoch.div_euclid(SECONDS_PER_DAY));
    format!("{year:04}-{month:02}-{day:02}")
}

pub(crate) fn format_compact_date(epoch: i64) -> String {
    let (year, month, day) = civil_from_days(epoch.div_euclid(SECONDS_PER_DAY));
    format!("{year:04}{month:02}{day:02}")
}

#[cfg(test)]
pub(crate) fn parse_compact_date(raw: &str) -> Option<i64> {
    if raw.len() != 8 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let year = raw[0..4].parse::<i64>().ok()?;
    let month = raw[4..6].parse::<u32>().ok()?;
    let day = raw[6..8].parse::<u32>().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(days_from_civil(year, month, day) * SECONDS_PER_DAY)
}

fn last_sunday_day(year: i64, month: u32) -> u32 {
    let next_month = if month == 12 { 1 } else { month + 1 };
    let next_year = if month == 12 { year + 1 } else { year };
    let last_day = days_from_civil(next_year, next_month, 1) - days_from_civil(year, month, 1);
    let weekday_last = weekday_from_days(days_from_civil(year, month, last_day as u32));
    last_day as u32 - weekday_last
}

/// Europe/London is BST (UTC+1) between the last Sunday of March 01:00 UTC
/// and the last Sunday of October 01:00 UTC.
fn is_bst_utc(epoch: i64) -> bool {
    let (year, _, _) = civil_from_days(epoch.div_euclid(SECONDS_PER_DAY));
    let start = days_from_civil(year, 3, last_sunday_day(year, 3)) * SECONDS_PER_DAY + 3600;
    let end = days_from_civil(year, 10, last_sunday_day(year, 10)) * SECONDS_PER_DAY + 3600;
    epoch >= start && epoch < end
}

/// Converts a footybite UK wall-clock date/time (`YYYY-MM-DD`, `HH:MM`) to UTC.
pub(crate) fn parse_uk_local_to_utc(date: &str, clock: &str) -> Option<i64> {
    let date = date.trim();
    let clock = clock.trim();
    let naive = parse_iso_utc(&format!("{date}T{clock}:00Z"))?;
    // Kickoff times are never within an hour of the DST change instant.
    Some(if is_bst_utc(naive) {
        naive - 3600
    } else {
        naive
    })
}

/// Parses Livescore `Esd` timestamps (`YYYYMMDDHHMMSS`, UTC).
pub(crate) fn parse_esd_utc(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() != 14 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let year = s[0..4].parse::<i64>().ok()?;
    let month = s[4..6].parse::<u32>().ok()?;
    let day = s[6..8].parse::<u32>().ok()?;
    let hour = s[8..10].parse::<i64>().ok()?;
    let minute = s[10..12].parse::<i64>().ok()?;
    let second = s[12..14].parse::<i64>().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * SECONDS_PER_DAY + hour * 3600 + minute * 60 + second)
}

pub(crate) fn now_epoch() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// European football season year for calendar lookups (Jul-Jun).
pub(crate) fn season_year(epoch: i64) -> i64 {
    let (year, month, _) = civil_from_days(epoch.div_euclid(SECONDS_PER_DAY));
    if month >= 7 {
        year
    } else {
        year - 1
    }
}
