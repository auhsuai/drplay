//! Streaming the pinned entry to disk inside the staging directory.

use std::io;
use std::path::Path;

use super::super::error::FallbackError;
use super::errors::{io_kind, read_failure_class};

/// Streams one entry to `out_path`, refusing to exceed `ceiling` bytes.
pub(super) fn write_entry(
    data: &mut dyn io::Read,
    out_path: &Path,
    ceiling: u64,
) -> Result<u64, FallbackError> {
    use std::io::Write as _;

    let mut file = std::fs::File::create(out_path)
        .map_err(|e| FallbackError::PublishFailed { detail: format!("could not create the extracted file: {}", io_kind(&e)) })?;

    let mut buffer = vec![0u8; 256 * 1024];
    let mut written: u64 = 0;
    loop {
        let read = match data.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => n,
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => {
                return Err(FallbackError::ArchiveUnreadable {
                    detail: format!("the archive stream failed: {}", read_failure_class(&e)),
                })
            }
        };
        written += read as u64;
        if written > ceiling {
            return Err(FallbackError::ExeTooLarge { actual: written, ceiling });
        }
        file.write_all(&buffer[..read]).map_err(|e| {
            FallbackError::PublishFailed {
                detail: format!("could not write the extracted file: {}", io_kind(&e)),
            }
        })?;
    }
    file.flush()
        .map_err(|e| FallbackError::PublishFailed { detail: format!("could not flush the extracted file: {}", io_kind(&e)) })?;
    Ok(written)
}

pub(super) fn tokio_free_create_parent(path: &Path) -> Result<(), FallbackError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| FallbackError::PublishFailed {
            detail: format!("could not create the extraction folder: {}", io_kind(&e)),
        })?;
    }
    Ok(())
}
