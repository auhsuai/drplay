//! Readable classification of filesystem and 7z archive errors.

use std::io;

pub(super) fn io_kind(err: &io::Error) -> &'static str {
    match err.kind() {
        io::ErrorKind::PermissionDenied => "permission denied",
        io::ErrorKind::StorageFull => "no space left on device",
        io::ErrorKind::NotFound => "path not found",
        _ => "I/O error",
    }
}

/// Describes a failure that happened while READING decoded archive data.
///
/// This is deliberately more specific than [`io_kind`]: a solid-block desync or
/// a truncated payload surfaces as a per-entry CRC mismatch inside
/// sevenz-rust2's `Crc32VerifyingReader`, which wraps
/// `Error::ChecksumVerificationFailed` in an `io::Error` (kind `Other`). That
/// used to collapse to a bare "I/O error" and made an archive-integrity bug
/// look like a filesystem problem. The `ErrorKind` and the decoder's own class
/// are both reported; no blobs, names, or paths are included.
pub(super) fn read_failure_class(err: &io::Error) -> String {
    let kind = format!("{:?}", err.kind());
    if let Some(cause) = err.get_ref() {
        if let Some(sevenz_err) = cause.downcast_ref::<sevenz_rust2::Error>() {
            if matches!(sevenz_err, sevenz_rust2::Error::ChecksumVerificationFailed) {
                return format!(
                    "{kind} (per-entry CRC mismatch while decoding archive data: the decompressed \
                     bytes did not match what the archive recorded)"
                );
            }
            return format!("{kind} (archive decoder: {})", describe_archive_error(sevenz_err));
        }
    }
    if err.kind() == io::ErrorKind::InvalidData {
        return format!("{kind} (archive data did not match its recorded checksum)");
    }
    kind
}

/// 7z errors carry decoded archive internals; only the class is surfaced.
pub(super) fn describe_archive_error(err: &sevenz_rust2::Error) -> String {
    use sevenz_rust2::Error as E;
    match err {
        E::BadSignature(_) => "the archive signature is not 7z".to_string(),
        E::UnsupportedVersion { .. } => "the archive uses an unsupported 7z version".to_string(),
        E::ChecksumVerificationFailed | E::NextHeaderCrcMismatch => {
            "the archive failed its internal checksum".to_string()
        }
        E::UnsupportedCompressionMethod(_) | E::ExternalUnsupported | E::Unsupported(_) => {
            "the archive uses an unsupported compression method".to_string()
        }
        E::PasswordRequired | E::MaybeBadPassword(_) => {
            "the archive is encrypted".to_string()
        }
        E::FileNotFound => "the archive could not be found".to_string(),
        E::Io(_, _) | E::FileOpen(_, _) => "the archive could not be read".to_string(),
        E::MaxMemLimited { .. } => "the archive needs more memory than allowed".to_string(),
        _ => "the archive could not be parsed".to_string(),
    }
}
