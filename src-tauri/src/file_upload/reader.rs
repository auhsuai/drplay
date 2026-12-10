//! Reading chunks off the local file.
//!
//! The only place the engine touches disk. Read-ahead (P3) replaces the body of
//! [`ChunkReader::read_at`] with a ping-pong prefetch pair — the next chunk is
//! read while the current one is on the wire — holding at most two buffers.
//! Nothing above this type changes when that lands, which is why every read
//! goes through here instead of seeking inline in the engine.

use std::io::SeekFrom;
use std::path::Path;

use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::types::UploadError;

pub(crate) struct ChunkReader {
    file: tokio::fs::File,
}

impl ChunkReader {
    pub(crate) async fn open(path: &Path) -> Result<Self, UploadError> {
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|e| map_io_error("open the file to upload", e))?;
        Ok(Self { file })
    }

    pub(crate) async fn len(&self) -> Result<u64, UploadError> {
        let metadata = self
            .file
            .metadata()
            .await
            .map_err(|e| map_io_error("read the size of the file to upload", e))?;
        Ok(metadata.len())
    }

    /// Read exactly `len` bytes starting at `offset`. Seeking on every read
    /// (instead of trusting the cursor) is what makes a partial `308` safe: the
    /// engine can jump to any offset the server asks for.
    pub(crate) async fn read_at(&mut self, offset: u64, len: u64) -> Result<Bytes, UploadError> {
        let capacity = usize::try_from(len).map_err(|_| UploadError::Io {
            detail: format!("a {len} byte chunk does not fit in memory"),
        })?;
        self.file
            .seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| map_io_error("seek in the file to upload", e))?;
        let mut buffer = vec![0u8; capacity];
        self.file
            .read_exact(&mut buffer)
            .await
            .map_err(|e| map_io_error("read a chunk of the file to upload", e))?;
        Ok(Bytes::from(buffer))
    }
}

pub(crate) fn map_io_error(action: &str, err: std::io::Error) -> UploadError {
    let detail = match err.kind() {
        std::io::ErrorKind::PermissionDenied => format!("{action}: permission denied"),
        std::io::ErrorKind::NotFound => format!("{action}: path not found"),
        std::io::ErrorKind::UnexpectedEof => {
            // The file shrank under us mid-upload: a silent short read here
            // would send a `Content-Range` that lies about the bytes.
            format!("{action}: the file ended before the requested range did")
        }
        _ => format!("{action}: {err}"),
    };
    UploadError::Io { detail }
}
