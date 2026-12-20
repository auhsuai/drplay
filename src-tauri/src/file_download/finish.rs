use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

use md5::{Digest, Md5};

use super::types::{
    FileDownloadError, FileDownloadRequest, FileDownloadResult, HASH_READ_CHUNK,
    RENAME_RETRIES,
};

/// Verifies a completed `.part` file and publishes it as the destination.
///
/// Order: length gate first (cheap, catches truncation), MD5 gate second.
/// A verification failure deletes the part + sidecar so a retry starts
/// clean instead of re-verifying the same bad bytes. A rename failure keeps
/// the part: the bytes are good, only the move failed, and the user can
/// retry the publish without re-downloading.
#[allow(clippy::too_many_arguments)]
pub(super) async fn finish_download(
    part: &Path,
    sidecar_path: &Path,
    dest: &Path,
    req: &FileDownloadRequest,
    downloaded: u64,
    resumed: bool,
) -> Result<FileDownloadResult, FileDownloadError> {
    // Length gate.
    if let Some(expected) = req.expected_size {
        if downloaded != expected {
            let _ = tokio::fs::remove_file(part).await;
            let _ = tokio::fs::remove_file(sidecar_path).await;
            return Err(FileDownloadError::SizeMismatch {
                expected,
                actual: downloaded,
            });
        }
    }
    // MD5 gate (Drive's md5Checksum, when the frontend could fetch it).
    if let Some(expected_md5) = req.md5.as_deref() {
        let actual_md5 = hash_file_md5(part).await?;
        if actual_md5.to_lowercase() != expected_md5.to_lowercase() {
            let _ = tokio::fs::remove_file(part).await;
            let _ = tokio::fs::remove_file(sidecar_path).await;
            return Err(FileDownloadError::ChecksumMismatch);
        }
    }

    // Publish: rename with retries (Windows AV/indexer can briefly hold a
    // fresh file). The part stays put on failure — the bytes are verified.
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..RENAME_RETRIES {
        match std::fs::rename(part, dest) {
            Ok(()) => {
                let _ = tokio::fs::remove_file(sidecar_path).await;
                return Ok(FileDownloadResult {
                    path: dest.to_string_lossy().into_owned(),
                    size: downloaded,
                    resumed,
                });
            }
            Err(e) => {
                last_err = Some(e);
                if attempt + 1 < RENAME_RETRIES {
                    tokio::time::sleep(Duration::from_millis(150 * (attempt as u64 + 1))).await;
                }
            }
        }
    }
    Err(FileDownloadError::PublishFailed {
        detail: last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "rename failed".to_string()),
    })
}

/// Why hashing a file failed, classified so each caller can add its own
/// user-facing context without duplicating the reader.
pub(crate) enum HashFileError {
    Open(std::io::Error),
    Read(std::io::Error),
}

/// Lowercase hex MD5 of a whole file, read sequentially in 1 MiB chunks.
/// Single implementation shared by download verification and the upload MD5
/// command (Slice 2).
pub(crate) async fn hash_file_md5_hex(path: &Path) -> Result<String, HashFileError> {
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(HashFileError::Open)?;
    let mut hasher = Md5::new();
    let mut buf = vec![0u8; HASH_READ_CHUNK];
    loop {
        let n = file
            .read(&mut buf)
            .await
            .map_err(HashFileError::Read)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    Ok(out)
}

/// Download-side wrapper: preserves the existing error prose exactly.
async fn hash_file_md5(path: &Path) -> Result<String, FileDownloadError> {
    hash_file_md5_hex(path)
        .await
        .map_err(|error| match error {
            HashFileError::Open(e) => FileDownloadError::Io {
                detail: format!("open the finished download to verify it: {e}"),
            },
            HashFileError::Read(e) => FileDownloadError::Io {
                detail: format!("read the finished download to verify it: {e}"),
            },
        })
}

pub(super) fn map_io_error(action: &str, err: std::io::Error) -> FileDownloadError {
    let detail = match err.kind() {
        ErrorKind::PermissionDenied => format!("{action}: permission denied"),
        ErrorKind::StorageFull => format!("{action}: no space left on device"),
        ErrorKind::NotFound => format!("{action}: path not found"),
        _ => format!("{action}: {err}"),
    };
    FileDownloadError::Io { detail }
}
