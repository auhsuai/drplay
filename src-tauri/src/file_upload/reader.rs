//! Reading chunks off the local file.
//!
//! The only place the engine touches disk, and the seam P3 read-ahead is built
//! on. A read is a [`ChunkPrefetch`]: the buffer is filled by a task of its own,
//! so the disk fills the *next* chunk while the current one is on the wire.
//!
//! Two properties hold the design together:
//!
//! * At most two buffers are alive — the one being sent and the one being read.
//!   Taking a buffer consumes the handle, and arming the next one happens only
//!   after that handover, so a third buffer can never exist.
//! * A prefetch that is dropped is *aborted*. A cancelled upload, a `308` that
//!   moved the offset and a retry all drop a buffer whose offset nobody wants
//!   any more; leaving that task reading would burn HDD time for bytes that can
//!   never be sent.

use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::task::JoinHandle;

use super::types::UploadError;

/// The file an upload reads from.
pub(crate) struct ChunkReader {
    /// Held open for the whole upload. On Windows an open handle is also what
    /// stops the file being replaced underneath a chunk read, which is why the
    /// per-chunk reads below can safely re-open the same path.
    file: tokio::fs::File,
    /// Shared so a prefetch task can own it (`tokio::spawn` needs `'static`).
    path: Arc<PathBuf>,
}

impl ChunkReader {
    pub(crate) async fn open(path: &Path) -> Result<Self, UploadError> {
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|e| map_io_error("open the file to upload", e))?;
        Ok(Self {
            file,
            path: Arc::new(path.to_path_buf()),
        })
    }

    pub(crate) async fn len(&self) -> Result<u64, UploadError> {
        let metadata = self
            .file
            .metadata()
            .await
            .map_err(|e| map_io_error("read the size of the file to upload", e))?;
        Ok(metadata.len())
    }
}

/// Where a chunk lives. Carried by the handle so a buffer that was read for one
/// offset can never be mistaken for another (the silent-corruption bug a `308`
/// that moves the offset backwards invites).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ReadJob {
    offset: u64,
    len: u64,
}

/// A chunk being read off disk by its own task.
///
/// Dropping it aborts the read, so the engine can walk away from a buffer at any
/// point (cancel, pause-teardown, a moved offset) without leaking a task.
pub(crate) struct ChunkPrefetch {
    /// `Option` only so the handle can be moved out in [`ChunkPrefetch::take`]
    /// while `Drop` still owns the abort. `None` means "already taken/aborted".
    handle: Option<JoinHandle<Result<Bytes, UploadError>>>,
    job: ReadJob,
}

impl ChunkPrefetch {
    /// Whether this buffer is the chunk starting at `offset` with `len` bytes.
    pub(crate) fn is_for(&self, offset: u64, len: u64) -> bool {
        self.job == ReadJob { offset, len }
    }

    /// Wait for the buffer.
    ///
    /// A read that never produced bytes (aborted, or panicked) is an error, never
    /// a short buffer: a silently truncated chunk would put a `Content-Range`
    /// that lies about what it carries.
    pub(crate) async fn take(mut self) -> Result<Bytes, UploadError> {
        let Some(handle) = self.handle.take() else {
            return Err(UploadError::Cancelled);
        };
        match handle.await {
            Ok(buffer) => buffer,
            Err(join) if join.is_cancelled() => Err(UploadError::Cancelled),
            Err(join) => Err(UploadError::Io {
                detail: format!(
                    "the read-ahead task for byte {} stopped: {join}",
                    self.job.offset
                ),
            }),
        }
    }

    /// Wrap a spawned read. `pub(crate)` + `#[cfg(test)]`: the engine only ever
    /// gets a handle through [`ChunkSource::prefetch_at`], but a fake source in
    /// the tests must produce the *same* handle type to exercise the real abort
    /// and take semantics instead of a reimplementation of them.
    #[cfg(test)]
    pub(crate) fn spawned(
        handle: JoinHandle<Result<Bytes, UploadError>>,
        offset: u64,
        len: u64,
    ) -> Self {
        Self {
            handle: Some(handle),
            job: ReadJob { offset, len },
        }
    }
}

impl Drop for ChunkPrefetch {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

/// The engine's whole disk dependency, so a test can supply buffers with its own
/// timing instead of a real file.
pub(crate) trait ChunkSource: Send + Sync {
    /// Start reading `len` bytes at `offset`. The buffer arrives when the
    /// returned handle is awaited.
    fn prefetch_at(&self, offset: u64, len: u64) -> Result<ChunkPrefetch, UploadError>;
}

impl ChunkSource for ChunkReader {
    fn prefetch_at(&self, offset: u64, len: u64) -> Result<ChunkPrefetch, UploadError> {
        // Checked here, not inside the task: a chunk that cannot fit in memory
        // must fail the upload, not a detached task nobody awaits.
        let capacity = usize::try_from(len).map_err(|_| UploadError::Io {
            detail: format!("a {len} byte chunk does not fit in memory"),
        })?;
        let path = Arc::clone(&self.path);
        let handle = tokio::spawn(async move { read_chunk(&path, offset, capacity).await });
        Ok(ChunkPrefetch {
            handle: Some(handle),
            job: ReadJob { offset, len },
        })
    }
}

/// Read exactly `capacity` bytes at `offset` from its own handle.
///
/// Positional-by-construction: seek + read on a handle no other task shares, so
/// a read in flight can never move the cursor under another one.
async fn read_chunk(path: &Path, offset: u64, capacity: usize) -> Result<Bytes, UploadError> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| map_io_error("open the file to upload", e))?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|e| map_io_error("seek in the file to upload", e))?;
    let mut buffer = vec![0u8; capacity];
    file.read_exact(&mut buffer)
        .await
        .map_err(|e| map_io_error("read a chunk of the file to upload", e))?;
    Ok(Bytes::from(buffer))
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
