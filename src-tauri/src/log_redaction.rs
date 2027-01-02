//! Central log redaction: hides external URLs, hosts/domains, source names,
//! headers and credentials from every log record and user-facing error, while
//! keeping internal dev URLs (localhost / 127.0.0.1 / tauri.localhost) intact.

pub const ALIAS_VIDEO_SOURCE_1: &str = "video-source-1";
pub const ALIAS_VIDEO_SOURCE_2: &str = "video-source-2";
pub const ALIAS_SPORTS_SOURCE_1: &str = "sports-source-1";
pub const ALIAS_SPORTS_SOURCE_2: &str = "sports-source-2";
pub const ALIAS_SPORTS_SOURCE_3: &str = "sports-source-3";
pub const ALIAS_SPORTS_SOURCE_4: &str = "sports-source-4";
pub const ALIAS_SPORTS_SOURCE: &str = "sports-source";
pub const REDACTED_URL: &str = "<redacted-url>";
pub const REDACTED_DOMAIN: &str = "<redacted-domain>";
pub const REDACTED: &str = "<redacted>";

/// Every alias emitted by this module; stable contract shared with the UI.
pub const ALL_ALIASES: &[&str] = &[
    ALIAS_VIDEO_SOURCE_1,
    ALIAS_VIDEO_SOURCE_2,
    ALIAS_SPORTS_SOURCE_1,
    ALIAS_SPORTS_SOURCE_2,
    ALIAS_SPORTS_SOURCE_3,
    ALIAS_SPORTS_SOURCE_4,
    ALIAS_SPORTS_SOURCE,
];

/// Known source tokens replaced everywhere in log/error text (ASCII
/// case-insensitive). Longer entries first so overlapping tokens win.
const KNOWN_TOKENS: &[(&str, &str)] = &[
    ("sieutamphim", ALIAS_VIDEO_SOURCE_2),
    ("abyssplayer", ALIAS_VIDEO_SOURCE_2),
    ("kkphimplayer", ALIAS_VIDEO_SOURCE_2),
    ("totalsportek", ALIAS_SPORTS_SOURCE_4),
    ("streamfree", ALIAS_VIDEO_SOURCE_1),
    ("abysscdn", ALIAS_VIDEO_SOURCE_2),
    ("livescore", ALIAS_SPORTS_SOURCE_3),
    ("footybite", ALIAS_SPORTS_SOURCE_2),
    ("fsportshd", ALIAS_SPORTS_SOURCE_4),
    ("kingdome", ALIAS_SPORTS_SOURCE_4),
    ("minimus", ALIAS_SPORTS_SOURCE_4),
    ("minigus", ALIAS_SPORTS_SOURCE_4),
    ("clapper", ALIAS_SPORTS_SOURCE_4),
    ("thapcam", ALIAS_SPORTS_SOURCE_4),
    ("cakhia", ALIAS_SPORTS_SOURCE_4),
    ("alpro", ALIAS_SPORTS_SOURCE_4),
    ("livetl", ALIAS_SPORTS_SOURCE_4),
    ("hhpanda", ALIAS_VIDEO_SOURCE_1),
    ("dovomin", ALIAS_SPORTS_SOURCE_4),
    ("sssrr", ALIAS_VIDEO_SOURCE_2),
    ("espn", ALIAS_SPORTS_SOURCE_1),
];

/// Common public TLDs recognised for scheme-less domains. Deliberately
/// excludes file extensions (`log`, `md`, `rs`, `json`, `ts`, ...) so ordinary
/// filenames and version-like tokens pass through untouched.
const COMMON_TLDS: &[&str] = &[
    "com", "net", "org", "io", "co", "vn", "gd", "st", "vip", "site", "tech", "cloud", "art",
    "pro", "xyz", "info", "me", "tv", "app", "dev", "cyou", "icu", "ink", "gg", "to", "cc", "be",
    "uk", "us", "fr", "de", "es", "it", "ca", "au", "ru", "in", "nl", "pl", "br", "jp", "kr", "cn",
    "hk", "sg", "th", "id", "my", "ph", "eu", "ch", "se", "no", "dk", "fi", "at", "cz", "pt", "gr",
    "tr", "ir", "pk", "bd", "link", "live", "online", "top", "club", "world", "store", "shop",
    "fun", "space", "website", "host", "press", "digital", "media", "game", "games", "life",
    "soccer", "is", "lc", "ly", "am", "fm", "ag", "ai", "so", "sh", "ac", "ms", "gy", "tk", "ml",
    "ga", "cf", "gq", "best", "download", "stream", "win", "bid", "loan", "date", "review",
    "trade", "work", "click", "country", "example", "test", "invalid",
];

const HEADER_KEYS: &[&str] = &["authorization", "set-cookie", "cookie"];
const PARAM_KEYS: &[&str] = &[
    "refresh_token",
    "access_token",
    "signature",
    "password",
    "api_key",
    "apikey",
    "token",
    "pass",
    "sig",
];

fn is_internal_host(host: &str) -> bool {
    let normalized = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "localhost" | "127.0.0.1" | "tauri.localhost" | "::1"
    ) || normalized.ends_with(".tauri.localhost")
}

/// Maps a hostname (no scheme) to its stable source alias, if known.
fn alias_for_host(host: &str) -> Option<&'static str> {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    let labels: Vec<&str> = host.split('.').collect();
    let label_contains = |needle: &str| labels.iter().any(|label| label.contains(needle));
    let host_is = |domain: &str| host == domain || host.ends_with(&format!(".{domain}"));

    if host_is("hhpanda.st") || host_is("streamfree.vip") {
        return Some(ALIAS_VIDEO_SOURCE_1);
    }
    if host_is("abysscdn.com")
        || host_is("sssrr.org")
        || host_is("short.icu")
        || host_is("short.ink")
        || host_is("abyssplayer.com")
        || label_contains("kkphimplayer")
    {
        return Some(ALIAS_VIDEO_SOURCE_2);
    }
    if let Some(last) = labels.last() {
        let valid_tld = last.len() >= 2
            && last.len() <= 12
            && last.bytes().all(|byte| byte.is_ascii_alphabetic());
        if valid_tld && labels.iter().any(|label| label.starts_with("sieutamphim")) {
            return Some(ALIAS_VIDEO_SOURCE_2);
        }
    }
    if host_is("espn.com") || host_is("espncdn.com") {
        return Some(ALIAS_SPORTS_SOURCE_1);
    }
    if host_is("footybite.gd") || host_is("footybite.soccer") || host_is("footybite.is") {
        return Some(ALIAS_SPORTS_SOURCE_2);
    }
    if host_is("livescore.com") {
        return Some(ALIAS_SPORTS_SOURCE_3);
    }
    if host_is("totalsportek10.com") || host_is("dovomin.cyou") {
        return Some(ALIAS_SPORTS_SOURCE_4);
    }
    if [
        "totalsportek",
        "dovomin",
        "kingdome",
        "clapper",
        "minimus",
        "minigus",
        "fsportshd",
    ]
    .iter()
    .any(|needle| label_contains(needle))
    {
        return Some(ALIAS_SPORTS_SOURCE_4);
    }
    None
}

fn host_of_url(raw: &str) -> Option<String> {
    if let Ok(parsed) = url::Url::parse(raw) {
        return parsed.host_str().map(|host| {
            host.trim_matches(|c| c == '[' || c == ']')
                .to_ascii_lowercase()
        });
    }
    let after_scheme = raw.split_once("://").map(|(_, rest)| rest).unwrap_or(raw);
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if host_port.is_empty() {
        return None;
    }
    let host = if host_port.starts_with('[') {
        host_port
            .split(']')
            .next()
            .map(|inner| inner.trim_start_matches('[').to_string())
            .unwrap_or_default()
    } else {
        host_port.split(':').next().unwrap_or(host_port).to_string()
    };
    let cleaned = host.trim_end_matches('.').to_ascii_lowercase();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Neutral classification label for a reqwest error (never the raw message).
pub fn reqwest_error_class(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        return "timeout";
    }
    if error.is_decode() || error.is_body() {
        return "decode";
    }
    if error.is_connect() {
        // Local classification only: the raw text must never be logged.
        let lower = error.to_string().to_ascii_lowercase();
        if lower.contains("dns") || lower.contains("resolve") {
            return "dns";
        }
        if lower.contains("tls")
            || lower.contains("ssl")
            || lower.contains("certificate")
            || lower.contains("handshake")
        {
            return "tls";
        }
        return "connect";
    }
    if error.status().is_some() {
        return "http-status";
    }
    "unknown"
}

/// Sanitized reqwest error detail: `error.without_url()` run through
/// redact_text, prefixed with the neutral class (and status code when any).
pub fn sanitized_reqwest_error(error: reqwest::Error) -> String {
    let class = reqwest_error_class(&error);
    let status = error.status().map(|status| status.as_u16());
    let text = redact_text(&error.without_url().to_string());
    let base = match status {
        Some(code) => format!("http-status {code}"),
        None => class.to_string(),
    };
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed == base {
        base
    } else {
        format!("{base}: {trimmed}")
    }
}

/// Public helper for source-side logging: returns the alias for a known source
/// URL, the URL unchanged for an internal dev URL, or `<redacted-url>`.
pub fn redact_url(url: &str) -> String {
    let Some(host) = host_of_url(url) else {
        return REDACTED_URL.to_string();
    };
    if is_internal_host(&host) {
        return url.to_string();
    }
    alias_for_host(&host)
        .map(str::to_string)
        .unwrap_or_else(|| REDACTED_URL.to_string())
}

fn is_url_delimiter(ch: char) -> bool {
    // `]` is not a delimiter so bracketed IPv6 hosts stay inside one URL span.
    ch.is_whitespace() || matches!(ch, ')' | '}' | '"' | '\'' | '<' | '>' | '`' | '|')
}

fn find_next_scheme(input: &str, from: usize) -> Option<(usize, usize)> {
    let bytes = input.as_bytes();
    let mut index = from;
    while index < bytes.len() {
        if (bytes[index] == b'h' || bytes[index] == b'H') && input.is_char_boundary(index) {
            if index + 8 <= bytes.len() && input[index..index + 8].eq_ignore_ascii_case("https://")
            {
                return Some((index, 8));
            }
            if index + 7 <= bytes.len() && input[index..index + 7].eq_ignore_ascii_case("http://") {
                return Some((index, 7));
            }
        }
        index += 1;
    }
    None
}

fn redact_scheme_urls(input: &str, preserved: &mut Vec<String>) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some((start, scheme_len)) = find_next_scheme(input, cursor) {
        out.push_str(&input[cursor..start]);
        let after = &input[start + scheme_len..];
        let raw_end_rel = after.find(is_url_delimiter).unwrap_or(after.len());
        let raw_end = start + scheme_len + raw_end_rel;
        let mut trimmed_end = raw_end;
        while trimmed_end > start + scheme_len
            && matches!(input.as_bytes()[trimmed_end - 1], b'.' | b',' | b';' | b':')
        {
            trimmed_end -= 1;
        }
        let raw_url = &input[start..trimmed_end];
        let trailing = &input[trimmed_end..raw_end];
        let host = host_of_url(raw_url);
        match host {
            Some(host) if is_internal_host(&host) => {
                let marker = format!("\u{1}{}\u{2}", preserved.len());
                preserved.push(raw_url.to_string());
                out.push_str(&marker);
            }
            Some(host) => {
                if let Some(alias) = alias_for_host(&host) {
                    out.push_str(alias);
                } else {
                    out.push_str(REDACTED_URL);
                }
            }
            None => out.push_str(REDACTED_URL),
        }
        out.push_str(trailing);
        cursor = raw_end;
    }
    out.push_str(&input[cursor..]);
    out
}

fn is_ipv4(token: &str) -> bool {
    let parts: Vec<&str> = token.split('.').collect();
    parts.len() == 4
        && parts.iter().all(|part| {
            !part.is_empty()
                && part.len() <= 3
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && part.parse::<u16>().is_ok_and(|value| value <= 255)
        })
}

fn is_common_domain(token: &str) -> bool {
    if !token.contains('.') || token.starts_with('.') || token.ends_with('.') {
        return false;
    }
    let labels: Vec<&str> = token.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    for label in &labels {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return false;
        }
    }
    let last = labels.last().copied().unwrap_or("").to_ascii_lowercase();
    last.len() >= 2
        && last.len() <= 24
        && last.bytes().all(|byte| byte.is_ascii_alphabetic())
        && COMMON_TLDS.contains(&last.as_str())
}

fn span_after_host(input: &str, host_end: usize) -> usize {
    let bytes = input.as_bytes();
    let mut end = host_end;
    if bytes.get(end) == Some(&b':') {
        let mut port_end = end + 1;
        while port_end < bytes.len() && bytes[port_end].is_ascii_digit() {
            port_end += 1;
        }
        if port_end > end + 1 {
            end = port_end;
        }
    }
    if matches!(bytes.get(end), Some(b'/') | Some(b'?') | Some(b'#')) {
        let tail = &input[end..];
        let rel_end = tail.find(is_url_delimiter).unwrap_or(tail.len());
        end += rel_end;
    }
    end
}

fn redact_bare_hosts(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut index = 0usize;
    while index < input.len() {
        let ch = input[index..].chars().next().unwrap_or('\0');
        if !ch.is_ascii_alphanumeric() {
            out.push(ch);
            index += ch.len_utf8();
            continue;
        }
        let start = index;
        let mut scan_end = index;
        while scan_end < bytes.len()
            && (bytes[scan_end].is_ascii_alphanumeric()
                || bytes[scan_end] == b'.'
                || bytes[scan_end] == b'-')
        {
            scan_end += 1;
        }
        let mut token_end = scan_end;
        while token_end > start && matches!(bytes[token_end - 1], b'.' | b'-') {
            token_end -= 1;
        }
        let token = &input[start..token_end];
        let suffix = &input[token_end..scan_end];
        let lower = token.to_ascii_lowercase();

        if is_internal_host(&lower) {
            let end = span_after_host(input, token_end);
            out.push_str(&input[start..end]);
            index = end;
            continue;
        }

        if is_ipv4(token) {
            let after_port = span_after_host(input, token_end);
            let host_only_end = {
                let mut end = token_end;
                if bytes.get(end) == Some(&b':') {
                    let mut port_end = end + 1;
                    while port_end < bytes.len() && bytes[port_end].is_ascii_digit() {
                        port_end += 1;
                    }
                    if port_end > end + 1 {
                        end = port_end;
                    }
                }
                end
            };
            let has_path = matches!(
                bytes.get(host_only_end),
                Some(b'/') | Some(b'?') | Some(b'#')
            );
            let replacement = if has_path {
                REDACTED_URL
            } else {
                REDACTED_DOMAIN
            };
            if has_path {
                out.push_str(replacement);
                index = after_port;
            } else {
                out.push_str(replacement);
                if host_only_end == token_end {
                    out.push_str(suffix);
                    index = scan_end;
                } else {
                    index = host_only_end;
                }
            }
            continue;
        }

        if is_common_domain(token) {
            let alias = alias_for_host(&lower);
            let host_only_end = {
                let mut end = token_end;
                if bytes.get(end) == Some(&b':') {
                    let mut port_end = end + 1;
                    while port_end < bytes.len() && bytes[port_end].is_ascii_digit() {
                        port_end += 1;
                    }
                    if port_end > end + 1 {
                        end = port_end;
                    }
                }
                end
            };
            let has_path = matches!(
                bytes.get(host_only_end),
                Some(b'/') | Some(b'?') | Some(b'#')
            );
            let replacement = match (alias, has_path) {
                (Some(alias), _) => alias,
                (None, true) => REDACTED_URL,
                (None, false) => REDACTED_DOMAIN,
            };
            if has_path {
                let tail = &input[host_only_end..];
                let raw_end = host_only_end + tail.find(is_url_delimiter).unwrap_or(tail.len());
                let mut end = raw_end;
                while end > host_only_end && matches!(bytes[end - 1], b'.' | b',' | b';' | b':') {
                    end -= 1;
                }
                out.push_str(replacement);
                out.push_str(&input[end..raw_end]);
                index = raw_end;
            } else {
                out.push_str(replacement);
                if host_only_end == token_end {
                    out.push_str(suffix);
                    index = scan_end;
                } else {
                    index = host_only_end;
                }
            }
            continue;
        }

        out.push_str(token);
        out.push_str(suffix);
        index = scan_end;
    }
    out
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let hay = haystack.as_bytes();
    let ndl = needle.as_bytes();
    if ndl.is_empty() || ndl.len() > hay.len() {
        return None;
    }
    (0..=hay.len() - ndl.len())
        .find(|&index| hay[index..index + ndl.len()].eq_ignore_ascii_case(ndl))
}

fn char_boundary_before(input: &str, index: usize) -> Option<char> {
    if index == 0 {
        return None;
    }
    input[..index].chars().next_back()
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn redact_headers(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut index = 0usize;
    while index < input.len() {
        if input.is_char_boundary(index) {
            let matched_key = HEADER_KEYS.iter().find(|key| {
                let key_bytes = key.as_bytes();
                let end = index + key_bytes.len();
                end <= bytes.len()
                    && bytes[index..end].eq_ignore_ascii_case(key_bytes)
                    && char_boundary_before(input, index)
                        .is_none_or(|prev| !prev.is_ascii_alphanumeric() && prev != '_')
            });
            if let Some(key) = matched_key {
                let key_end = index + key.len();
                let mut colon_pos = key_end;
                while colon_pos < bytes.len() && bytes[colon_pos] == b' ' {
                    colon_pos += 1;
                }
                if bytes.get(colon_pos) == Some(&b':') {
                    let mut value_start = colon_pos + 1;
                    while value_start < bytes.len()
                        && (bytes[value_start] == b' ' || bytes[value_start] == b'\t')
                    {
                        value_start += 1;
                    }
                    let mut value_end = value_start;
                    while value_end < bytes.len()
                        && !matches!(bytes[value_end], b'\n' | b'\r' | b'"' | b'\'')
                    {
                        value_end += 1;
                    }
                    out.push_str(&input[index..value_start]);
                    out.push_str(REDACTED);
                    index = value_end;
                    continue;
                }
            }
        }
        let ch = input[index..].chars().next().unwrap_or('\0');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn redact_bearer(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut cursor = 0usize;
    while let Some(rel) = find_ascii_case_insensitive(&input[cursor..], "bearer") {
        let start = cursor + rel;
        let key_end = start + "bearer".len();
        let boundary_ok = char_boundary_before(input, start)
            .is_none_or(|prev| !prev.is_ascii_alphanumeric() && prev != '_');
        if !boundary_ok {
            out.push_str(&input[cursor..key_end]);
            cursor = key_end;
            continue;
        }
        let mut value_start = key_end;
        while value_start < bytes.len()
            && (bytes[value_start] == b' ' || bytes[value_start] == b'\t')
        {
            value_start += 1;
        }
        if value_start == key_end {
            out.push_str(&input[cursor..key_end]);
            cursor = key_end;
            continue;
        }
        out.push_str(&input[cursor..value_start]);
        let mut value_end = value_start;
        while value_end < bytes.len()
            && !bytes[value_end].is_ascii_whitespace()
            && !matches!(bytes[value_end], b'"' | b'\'' | b')' | b']' | b',' | b';')
        {
            value_end += 1;
        }
        out.push_str(REDACTED);
        cursor = value_end;
    }
    out.push_str(&input[cursor..]);
    out
}

fn redact_params(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut index = 0usize;
    while index < input.len() {
        if input.is_char_boundary(index) {
            let boundary_ok = char_boundary_before(input, index)
                .is_none_or(|prev| !prev.is_ascii_alphanumeric() && prev != '_' && prev != '-');
            if boundary_ok {
                let mut matched = None;
                for key in PARAM_KEYS {
                    let key_bytes = key.as_bytes();
                    let key_end = index + key_bytes.len();
                    if key_end > bytes.len()
                        || !bytes[index..key_end].eq_ignore_ascii_case(key_bytes)
                    {
                        continue;
                    }
                    if key_end < bytes.len()
                        && (is_word_byte(bytes[key_end]) || bytes[key_end] == b'-')
                    {
                        continue;
                    }
                    let mut eq_pos = key_end;
                    while eq_pos < bytes.len() && bytes[eq_pos] == b' ' {
                        eq_pos += 1;
                    }
                    if bytes.get(eq_pos) == Some(&b'=') {
                        matched = Some(eq_pos);
                        break;
                    }
                }
                if let Some(eq_pos) = matched {
                    let mut value_start = eq_pos + 1;
                    while value_start < bytes.len()
                        && (bytes[value_start] == b' ' || bytes[value_start] == b'\t')
                    {
                        value_start += 1;
                    }
                    let mut value_end = value_start;
                    while value_end < bytes.len()
                        && !bytes[value_end].is_ascii_whitespace()
                        && !matches!(
                            bytes[value_end],
                            b'&' | b';' | b',' | b')' | b']' | b'}' | b'"' | b'\''
                        )
                    {
                        value_end += 1;
                    }
                    out.push_str(&input[index..value_start]);
                    out.push_str(REDACTED);
                    index = value_end;
                    continue;
                }
            }
        }
        let ch = input[index..].chars().next().unwrap_or('\0');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn replace_known_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut index = 0usize;
    while index < input.len() {
        if input.is_char_boundary(index) {
            let mut replaced = false;
            for (token, alias) in KNOWN_TOKENS {
                let token_bytes = token.as_bytes();
                let end = index + token_bytes.len();
                if end <= bytes.len() && bytes[index..end].eq_ignore_ascii_case(token_bytes) {
                    out.push_str(alias);
                    index = end;
                    replaced = true;
                    break;
                }
            }
            if replaced {
                continue;
            }
        }
        let ch = input[index..].chars().next().unwrap_or('\0');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn replace_ascii_phrase_case_insensitive(input: &str, needle: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel) = find_ascii_case_insensitive(&input[cursor..], needle) {
        let start = cursor + rel;
        out.push_str(&input[cursor..start]);
        out.push_str(replacement);
        cursor = start + needle.len();
    }
    out.push_str(&input[cursor..]);
    out
}

fn neutralize_reqwest_phrases(input: &str) -> String {
    let step = replace_ascii_phrase_case_insensitive(
        input,
        "error sending request for url",
        "request failed for",
    );
    replace_ascii_phrase_case_insensitive(&step, "error sending request", "request failed")
}

fn restore_placeholders(mut text: String, preserved: &[String]) -> String {
    for (index, original) in preserved.iter().enumerate() {
        let marker = format!("\u{1}{index}\u{2}");
        if text.contains(&marker) {
            text = text.replace(&marker, original);
        }
    }
    text
}

/// Redacts external URLs/domains/IPs/source names/secrets from arbitrary text.
/// Idempotent, never panics, and preserves internal dev URLs and harmless
/// debug tokens (HTTP codes, retry counters, durations, versions, filenames).
pub fn redact_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut preserved: Vec<String> = Vec::new();
    let step = redact_scheme_urls(input, &mut preserved);
    let step = redact_bare_hosts(&step);
    let step = redact_headers(&step);
    let step = redact_bearer(&step);
    let step = redact_params(&step);
    let step = replace_known_tokens(&step);
    let step = neutralize_reqwest_phrases(&step);
    restore_placeholders(step, &preserved)
}

/// Maps a module log target to its stable neutral alias. Targets that are
/// already aliases stay as-is; unrelated targets pass through redact_text.
pub fn alias_for_target(target: &str) -> String {
    if ALL_ALIASES.contains(&target) {
        return target.to_string();
    }
    let lower = target.to_ascii_lowercase();
    if lower.contains("hhpanda") {
        return ALIAS_VIDEO_SOURCE_1.to_string();
    }
    if lower.contains("sieutamphim") {
        return ALIAS_VIDEO_SOURCE_2.to_string();
    }
    if lower.contains("espn") {
        return ALIAS_SPORTS_SOURCE_1.to_string();
    }
    if lower.contains("footybite") {
        return ALIAS_SPORTS_SOURCE_2.to_string();
    }
    if lower.contains("livescore") {
        return ALIAS_SPORTS_SOURCE_3.to_string();
    }
    if lower.contains("sports::sources") {
        return ALIAS_SPORTS_SOURCE_4.to_string();
    }
    if lower.contains("sports") {
        return ALIAS_SPORTS_SOURCE.to_string();
    }
    redact_text(target)
}

/// `[YYYY-MM-DD][HH:MM:SS]` UTC timestamp in the same shape the logger plugin
/// used before redaction.
pub fn utc_timestamp_brackets() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    let days = seconds.div_euclid(86_400);
    let rem = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    format!("[{year:04}-{month:02}-{day:02}][{hour:02}:{minute:02}:{second:02}]")
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    (year, month as u32, day as u32)
}

/// One complete log line: `[timestamp][alias][LEVEL] redacted message`.
pub fn format_log_line(timestamp: &str, target: &str, level: &str, message: &str) -> String {
    format!(
        "{timestamp}[{}][{}] {}",
        alias_for_target(target),
        level.to_ascii_uppercase(),
        redact_text(message)
    )
}

/// `eprintln!` that always runs its output through redact_text.
#[macro_export]
macro_rules! redacted_eprintln {
    ($($arg:tt)*) => {{
        eprintln!("{}", $crate::log_redaction::redact_text(&format!($($arg)*)));
    }};
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every real source identifier/domain that must never survive redaction.
    const FORBIDDEN: &[&str] = &[
        "hhpanda",
        "streamfree",
        "streamfree.vip",
        "hhpanda.st",
        "sieutamphim",
        "abysscdn",
        "abysscdn.com",
        "sssrr",
        "sssrr.org",
        "short.icu",
        "short.ink",
        "abyssplayer",
        "abyssplayer.com",
        "kkphimplayer",
        "espn",
        "espn.com",
        "espncdn.com",
        "footybite",
        "footybite.gd",
        "livescore",
        "livescore.com",
        "totalsportek",
        "totalsportek10.com",
        "dovomin",
        "dovomin.cyou",
        "kingdome",
        "clapper",
        "minimus",
        "minigus",
        "fsportshd",
    ];

    fn assert_no_forbidden(text: &str, context: &str) {
        let lower = text.to_ascii_lowercase();
        for needle in FORBIDDEN {
            assert!(
                !lower.contains(needle),
                "{context}: leaked `{needle}` in: {text}"
            );
        }
        assert!(
            !lower.contains("error sending request"),
            "{context}: raw library error leaked in: {text}"
        );
        // Any remaining scheme URL must be an allowed internal dev URL.
        let mut rest = text;
        while let Some(index) = rest.find("http://").or_else(|| rest.find("https://")) {
            let tail = &rest[index..];
            let end = tail
                .find(|c: char| c.is_whitespace() || c == ')')
                .unwrap_or(tail.len());
            let url = &tail[..end];
            assert!(
                url.starts_with("http://localhost")
                    || url.starts_with("http://127.0.0.1")
                    || url.starts_with("http://tauri.localhost"),
                "{context}: external URL survived in: {text}"
            );
            rest = &tail[end..];
        }
    }

    #[test]
    fn external_url_with_credentials_query_path_fragment_is_fully_hidden() {
        let line =
            "GET https://user:pass@site.example.com:8443/secret/path?token=abc123&x=1#frag failed";
        let out = redact_text(line);
        assert_eq!(out, "GET <redacted-url> failed");
        for leak in [
            "user",
            "pass",
            "site.example.com",
            "8443",
            "/secret",
            "token=",
            "abc123",
            "frag",
        ] {
            assert!(!out.contains(leak), "leaked {leak} in {out}");
        }
        let ipv6 = redact_text("GET https://[2001:db8::1]:8443/private?token=x failed");
        assert_eq!(ipv6, "GET <redacted-url> failed");
    }

    #[test]
    fn reqwest_error_wrapped_url_is_clean() {
        let line = "request failed: error sending request for url (https://www.hhpanda.st/wp-json/wp/v2/posts?search=secret&per_page=30)";
        let out = redact_text(line);
        assert_eq!(out, "request failed: request failed for (video-source-1)");
        assert_no_forbidden(&out, "reqwest error");
        assert!(!out.contains("wp-json"), "path leaked: {out}");
        assert!(!out.contains("search="), "query leaked: {out}");
    }

    #[test]
    fn bare_domains_map_to_alias_or_redacted_domain() {
        assert_eq!(
            redact_text("host www.hhpanda.st down"),
            "host video-source-1 down"
        );
        assert_eq!(
            redact_text("host streamfree.vip down"),
            "host video-source-1 down"
        );
        assert_eq!(
            redact_text("host www.sieutamphim.tech and abysscdn.com"),
            "host video-source-2 and video-source-2"
        );
        assert_eq!(
            redact_text("host abc.sssrr.org and short.icu"),
            "host video-source-2 and video-source-2"
        );
        assert_eq!(
            redact_text("host site.api.espn.com and a.espncdn.com"),
            "host sports-source-1 and sports-source-1"
        );
        assert_eq!(
            redact_text("host footybite.gd and prod-public-api.livescore.com"),
            "host sports-source-2 and sports-source-3"
        );
        assert_eq!(
            redact_text("host live3.totalsportek10.com and dovomin.cyou"),
            "host sports-source-4 and sports-source-4"
        );
        assert_eq!(
            redact_text("host unknown-domain.example.com here"),
            "host <redacted-domain> here"
        );
        assert_eq!(
            redact_text("host totalunknown.xyz here"),
            "host <redacted-domain> here"
        );
        assert_eq!(
            redact_text("scheme-less www.hhpanda.st/watch/x?token=abc"),
            "scheme-less video-source-1"
        );
        assert_eq!(
            redact_text("scheme-less unknown.example.com/watch/x?token=abc"),
            "scheme-less <redacted-url>"
        );
        assert_eq!(
            redact_text("ip 203.0.113.9 and 127.0.0.1"),
            "ip <redacted-domain> and 127.0.0.1"
        );
    }

    #[test]
    fn internal_dev_urls_are_preserved_exactly() {
        for url in [
            "http://localhost:1420/foo/bar?token=keep&x=1#frag",
            "http://127.0.0.1:4567/key/0?range=a-b",
            "http://tauri.localhost/index.html?path=hhpanda-cover",
        ] {
            let line = format!("local proxy {url} answered 503");
            assert_eq!(redact_text(&line), line);
        }
        assert_eq!(
            redact_text("binding 127.0.0.1:1420 and localhost:3000"),
            "binding 127.0.0.1:1420 and localhost:3000"
        );
    }

    #[test]
    fn source_names_in_targets_and_labels_become_aliases() {
        assert_eq!(
            alias_for_target("tauri_app_lib::hhpanda::resolve"),
            "video-source-1"
        );
        assert_eq!(
            alias_for_target("tauri_app_lib::sieutamphim::resolve"),
            "video-source-2"
        );
        assert_eq!(
            alias_for_target("tauri_app_lib::sports::providers::espn"),
            "sports-source-1"
        );
        assert_eq!(
            alias_for_target("tauri_app_lib::sports::providers::footybite"),
            "sports-source-2"
        );
        assert_eq!(
            alias_for_target("tauri_app_lib::sports::providers::livescore"),
            "sports-source-3"
        );
        assert_eq!(
            alias_for_target("tauri_app_lib::sports::sources"),
            "sports-source-4"
        );
        assert_eq!(
            alias_for_target("tauri_app_lib::sports::health"),
            "sports-source"
        );
        assert_eq!(
            alias_for_target("tauri_app_lib::stream_proxy::hhpanda"),
            "video-source-1"
        );
        assert_eq!(alias_for_target("video-source-1"), "video-source-1");
        assert_eq!(
            alias_for_target("tauri_app_lib::stream_proxy::server"),
            "tauri_app_lib::stream_proxy::server"
        );
        assert_eq!(
            redact_text("[hhpanda] [sieutamphim] [espn] [footybite] [livescore]"),
            "[video-source-1] [video-source-2] [sports-source-1] [sports-source-2] [sports-source-3]"
        );
        assert_eq!(
            redact_text("base-url source=hhpanda.st label=SieuTamPhim"),
            "base-url source=video-source-1 label=video-source-2"
        );
    }

    #[test]
    fn secrets_headers_and_cookies_are_redacted() {
        let line = "url?token=abc123&access_token=def456&api_key=ghi789 x";
        let out = redact_text(line);
        assert!(!out.contains("abc123"), "{out}");
        assert!(!out.contains("def456"), "{out}");
        assert!(!out.contains("ghi789"), "{out}");
        assert!(out.contains("token=<redacted>"), "{out}");
        assert!(out.contains("access_token=<redacted>"), "{out}");
        assert!(out.contains("api_key=<redacted>"), "{out}");

        let auth = redact_text("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig");
        assert_eq!(auth, "Authorization: <redacted>");
        let cookie = redact_text("Cookie: session=abcdef; theme=dark");
        assert!(!cookie.contains("abcdef"), "{cookie}");
        assert!(!cookie.contains("dark"), "{cookie}");
        let bearer = redact_text("sent Bearer tok123456 to server");
        assert!(!bearer.contains("tok123456"), "{bearer}");
        assert!(bearer.contains("Bearer <redacted>"), "{bearer}");
    }

    #[test]
    fn harmless_debug_tokens_are_preserved_and_redaction_is_idempotent() {
        let samples = [
            "HTTP 503 (http-status) retry 1/2",
            "timeout after 123ms",
            "version 1.2.3 and v2.9.1",
            "log file drplay.log",
            "Cargo.lock and README.md",
            "video-source-1 sports-source-4 <redacted-url> <redacted-domain>",
            "retry 1/2 HTTP 429 rate-limited",
        ];
        for sample in samples {
            let once = redact_text(sample);
            assert_eq!(once, sample, "harmless text changed");
            assert_eq!(redact_text(&once), once, "not idempotent");
        }
        let tricky = "failed https://www.hhpanda.st/x?token=1 (timeout) retry 1/2 HTTP 503";
        let once = redact_text(tricky);
        assert_eq!(redact_text(&once), once, "not idempotent: {once}");
    }

    #[test]
    fn format_log_line_uses_alias_target_and_redacted_message() {
        let line = format_log_line(
            "[2026-12-30][11:28:23]",
            "tauri_app_lib::hhpanda::resolve",
            "WARN",
            "GET https://www.hhpanda.st/show?token=abc failed (timeout) retry 1/2 HTTP 503",
        );
        assert_eq!(
            line,
            "[2026-12-30][11:28:23][video-source-1][WARN] GET video-source-1 failed (timeout) retry 1/2 HTTP 503"
        );
        assert_no_forbidden(&line, "format_log_line");
    }

    #[test]
    fn each_source_group_alias_and_simulated_failures_are_clean() {
        // (target, expected alias, simulated source log line)
        let cases: &[(&str, &str, &str)] = &[
            (
                "tauri_app_lib::hhpanda::client",
                "video-source-1",
                "[hhpanda] fetch-home HTTP 429 (rate-limited) retry 1/2 after https://www.hhpanda.st/wp-json/wp/v2/posts?search=abc",
            ),
            (
                "tauri_app_lib::hhpanda::resolve",
                "video-source-1",
                "[hhpanda] detail failed (timeout) retry 2/2: error sending request for url (https://streamfree.vip/embed/v/x?token=abc)",
            ),
            (
                "tauri_app_lib::sieutamphim::client",
                "video-source-2",
                "[sieutamphim] playback HTTP 503 (http-status) retry 1/2 from https://www.sieutamphim.tech/xem-phim/a/tap-1-hx-server/",
            ),
            (
                "tauri_app_lib::sieutamphim::cover",
                "video-source-2",
                "[sieutamphim] cover failed (connect) from https://www.abysscdn.com/?v=slug and https://abc.sssrr.org/sora/1/tok",
            ),
            (
                "tauri_app_lib::sports::providers::espn",
                "sports-source-1",
                "[sports] espn fixtures HTTP 503 (http-status) retry 1/2 from https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?dates=20261229",
            ),
            (
                "tauri_app_lib::sports::providers::footybite",
                "sports-source-2",
                "[sports] footybite fixtures failed (timeout): error sending request for url (https://footybite.gd/date/tomorrow)",
            ),
            (
                "tauri_app_lib::sports::providers::livescore",
                "sports-source-3",
                "[sports] livescore fixtures HTTP 429 (rate-limited) retry 2/2 from https://prod-public-api.livescore.com/v1/api/app/date/soccer/20261229/0?MD=1",
            ),
            (
                "tauri_app_lib::sports::sources",
                "sports-source-4",
                "[sports] match-sources mirror failed (connect) from https://live.totalsportek10.com/x/1 and https://dovomin.cyou/web713?x=.m3u8",
            ),
            (
                "tauri_app_lib::sports::health",
                "sports-source",
                "[sports] health probe failed (dns) for https://kingdome.top/new-stream-embed/web713",
            ),
        ];
        for (target, alias, raw) in cases {
            let line = format_log_line("[2026-12-30][11:28:23]", target, "WARN", raw);
            assert_no_forbidden(&line, target);
            assert!(line.contains(alias), "{target}: missing alias in {line}");
            assert!(
                line.contains("HTTP 4")
                    || line.contains("HTTP 5")
                    || line.contains("failed")
                    || line.contains("timeout"),
                "{target}: missing classification/status in {line}"
            );
            assert!(
                line.contains("retry") || line.contains("failed"),
                "{target}: missing failure context in {line}"
            );
            // Idempotent through a second redaction pass.
            let first_pass = redact_text(&line);
            assert_eq!(
                redact_text(&first_pass),
                first_pass,
                "not idempotent: {line}"
            );
        }
    }

    #[test]
    fn neutral_video_source_2_flow_prefixes_survive_without_source_tokens() {
        let line = format_log_line(
            "[2026-12-30][14:36:57]",
            "tauri_app_lib::sieutamphim::resolve",
            "WARN",
            "video-source-2-open-stream-failed:unknown_show_id",
        );
        assert_eq!(
            line,
            "[2026-12-30][14:36:57][video-source-2][WARN] video-source-2-open-stream-failed:unknown_show_id"
        );
        assert!(!line.to_ascii_lowercase().contains("stp-"));
        assert_no_forbidden(&line, "neutral video-source-2 prefix");
    }

    #[test]
    fn error_class_and_operation_words_survive() {
        let cases = [
            ("request failed (timeout) retry 1/2", "timeout"),
            ("request failed (dns) retry 1/2", "dns"),
            ("request failed (connect) retry 1/2", "connect"),
            ("request failed (tls) retry 1/2", "tls"),
            ("request failed (decode) retry 1/2", "decode"),
            ("request failed (unknown) retry 1/2", "unknown"),
            ("HTTP 503 (http-status) retry 1/2", "http-status"),
            ("HTTP 429 (rate-limited) retry 1/2", "rate-limited"),
        ];
        for (raw, expected) in cases {
            let line = format_log_line(
                "[2026-12-30][11:28:23]",
                "tauri_app_lib::sports::providers::espn",
                "WARN",
                raw,
            );
            assert!(line.contains(expected), "missing {expected}: {line}");
            assert!(
                line.contains("retry 1/2") || line.contains("HTTP"),
                "{line}"
            );
        }
        assert_eq!(
            redact_text("[video-source-1] fetch-home HTTP 503"),
            "[video-source-1] fetch-home HTTP 503"
        );
    }
}
