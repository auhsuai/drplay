//! Shared parsing/formatting for Google Drive resource keys.
//!
//! Drive v3 expects link-shared file resource keys on the
//! `X-Goog-Drive-Resource-Keys` header as `<fileId>/<resourceKey>` pairs
//! separated by commas (developers.google.com/workspace/drive/api/guides/resource-keys).
//! Both the localhost stream proxy and the file-download transport follow the
//! same rule: attach the header only to the configured Drive origin, never to a
//! foreign redirect hop, and never emit an empty header.

pub(crate) const DRIVE_RESOURCE_KEYS_HEADER: &str = "X-Goog-Drive-Resource-Keys";
pub(crate) const DRIVE_RESOURCE_KEY_QUERY_PARAM: &str = "resourceKey";
/// Upper bound on a resource key accepted from a URL/request; keeps a hostile
/// local caller from building an unbounded header value.
pub(crate) const MAX_RESOURCE_KEY_LEN: usize = 1024;

/// Resource keys are opaque tokens. Header syntax reserves `/` and `,` as
/// separators, and controls/whitespace must never reach an HTTP header value.
pub(crate) fn is_valid_resource_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_RESOURCE_KEY_LEN
        && value
            .bytes()
            .all(|b| b.is_ascii_graphic() && b != b'/' && b != b',')
}

/// Formats the header value for one file, or `None` when the key is absent,
/// blank, or malformed (no header is sent in that case).
pub(crate) fn header_value(file_id: &str, resource_key: Option<&str>) -> Option<String> {
    let key = resource_key?.trim();
    if file_id.is_empty() || !is_valid_resource_key(key) {
        return None;
    }
    Some(format!("{file_id}/{key}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_only_valid_non_empty_keys() {
        assert_eq!(
            header_value("file-1", Some("rk-1")).as_deref(),
            Some("file-1/rk-1")
        );
        assert_eq!(header_value("file-1", None), None);
        assert_eq!(header_value("file-1", Some("")), None);
        assert_eq!(header_value("file-1", Some("   ")), None);
        assert_eq!(header_value("file-1", Some("bad/key")), None);
        assert_eq!(header_value("file-1", Some("bad,key")), None);
        assert_eq!(header_value("file-1", Some("line\nbreak")), None);
        assert_eq!(header_value("", Some("rk-1")), None);
    }

    #[test]
    fn trims_surrounding_whitespace() {
        assert_eq!(
            header_value("file-1", Some("  rk-1  ")).as_deref(),
            Some("file-1/rk-1")
        );
    }
}
