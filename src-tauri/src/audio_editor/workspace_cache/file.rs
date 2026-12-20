use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, Mutex};

use symphonia::core::io::MediaSource;

use crate::audio_editor::source::AeError;

use super::lease::{WorkspaceFileData, WorkspaceLease};

/// A snapshot handle to one cached workspace file. Reading is transparent:
/// RAM entries read from the in-memory buffer, temp entries from the
/// contiguous temp file.
#[derive(Clone)]
pub struct WorkspaceFile {
    pub(super) key: String,
    pub(super) name: String,
    pub(super) len: u64,
    pub(super) data: WorkspaceFileData,
    pub(super) lease: Option<Arc<WorkspaceLease>>,
}

pub struct WorkspaceReader {
    inner: WorkspaceReaderInner,
    len: u64,
    key: String,
    _lease: Option<Arc<WorkspaceLease>>,
}

enum WorkspaceReaderInner {
    Ram {
        data: Arc<Mutex<Vec<u8>>>,
        pos: u64,
    },
    Temp(File),
}

impl WorkspaceFile {
    pub fn from_path(path: &Path) -> Result<Self, AeError> {
        let meta = fs::metadata(path).map_err(|err| {
            AeError::new("io", format!("open audio source {}: {err}", path.display()))
        })?;
        if !meta.is_file() {
            return Err(AeError::new(
                "io",
                format!("audio source is not a file: {}", path.display()),
            ));
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "audio.bin".to_string());
        Ok(Self {
            key: path.to_string_lossy().to_string(),
            name,
            len: meta.len(),
            data: WorkspaceFileData::Temp(path.to_path_buf()),
            lease: None,
        })
    }

    pub fn from_bytes(name: &str, bytes: Vec<u8>) -> Self {
        let len = bytes.len() as u64;
        Self {
            key: format!("mem:{name}"),
            name: name.to_string(),
            len,
            data: WorkspaceFileData::Ram(Arc::new(Mutex::new(bytes))),
            lease: None,
        }
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn extension(&self) -> String {
        Path::new(&self.name)
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .unwrap_or_default()
    }

    pub fn is_temp(&self) -> bool {
        matches!(self.data, WorkspaceFileData::Temp(_))
    }

    pub fn open_reader(&self) -> Result<WorkspaceReader, AeError> {
        match &self.data {
            WorkspaceFileData::Ram(data) => Ok(WorkspaceReader {
                inner: WorkspaceReaderInner::Ram {
                    data: data.clone(),
                    pos: 0,
                },
                len: self.len,
                key: self.key.clone(),
                _lease: self.lease.clone(),
            }),
            WorkspaceFileData::Temp(path) => {
                let file = File::open(path).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "open workspace temp file for key={} ({}): {err}",
                            self.key,
                            path.display()
                        ),
                    )
                })?;
                let actual = file
                    .metadata()
                    .map_err(|err| {
                        AeError::new(
                            "workspace_temp_read",
                            format!(
                                "stat workspace temp file for key={} ({}): {err}",
                                self.key,
                                path.display()
                            ),
                        )
                    })?
                    .len();
                if actual != self.len {
                    return Err(AeError::new(
                        "workspace_temp_corrupt",
                        format!(
                            "workspace temp file size {} != expected {} for key={} ({})",
                            actual,
                            self.len,
                            self.key,
                            path.display()
                        ),
                    ));
                }
                Ok(WorkspaceReader {
                    inner: WorkspaceReaderInner::Temp(file),
                    len: self.len,
                    key: self.key.clone(),
                    _lease: self.lease.clone(),
                })
            }
        }
    }

    pub fn read_all(&self) -> Result<Vec<u8>, AeError> {
        let len = usize::try_from(self.len).map_err(|_| {
            AeError::new(
                "workspace_range",
                format!("workspace file too large to read whole: key={} len={}", self.key, self.len),
            )
        })?;
        self.read_range(0, len)
    }

    pub fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, AeError> {
        let end = offset.checked_add(len as u64).ok_or_else(|| {
            AeError::new(
                "workspace_range",
                format!("workspace read range overflow: key={} offset={offset}", self.key),
            )
        })?;
        if end > self.len {
            return Err(AeError::new(
                "workspace_range",
                format!(
                    "workspace read out of bounds: key={} offset={offset} len={len} size={}",
                    self.key, self.len
                ),
            ));
        }
        match &self.data {
            WorkspaceFileData::Ram(data) => {
                let guard = data.lock().map_err(|_| {
                    AeError::new(
                        "lock",
                        format!("workspace RAM buffer lock poisoned for key={}", self.key),
                    )
                })?;
                if guard.len() as u64 != self.len {
                    return Err(AeError::new(
                        "workspace_temp_corrupt",
                        format!(
                            "workspace RAM buffer size {} != expected {} for key={}",
                            guard.len(),
                            self.len,
                            self.key
                        ),
                    ));
                }
                let start = offset as usize;
                Ok(guard[start..start + len].to_vec())
            }
            WorkspaceFileData::Temp(path) => {
                let mut file = File::open(path).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "open workspace temp file for key={} ({}): {err}",
                            self.key,
                            path.display()
                        ),
                    )
                })?;
                let actual = file
                    .metadata()
                    .map_err(|err| {
                        AeError::new(
                            "workspace_temp_read",
                            format!(
                                "stat workspace temp file for key={} ({}): {err}",
                                self.key,
                                path.display()
                            ),
                        )
                    })?
                    .len();
                if actual != self.len {
                    return Err(AeError::new(
                        "workspace_temp_corrupt",
                        format!(
                            "workspace temp file size {} != expected {} for key={} ({})",
                            actual,
                            self.len,
                            self.key,
                            path.display()
                        ),
                    ));
                }
                file.seek(SeekFrom::Start(offset)).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "seek workspace temp file for key={} offset={offset}: {err}",
                            self.key
                        ),
                    )
                })?;
                let mut buf = vec![0u8; len];
                file.read_exact(&mut buf).map_err(|err| {
                    AeError::new(
                        "workspace_temp_read",
                        format!(
                            "read workspace temp file for key={} offset={offset} len={len}: {err}",
                            self.key
                        ),
                    )
                })?;
                Ok(buf)
            }
        }
    }
}

impl Read for WorkspaceReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match &mut self.inner {
            WorkspaceReaderInner::Ram { data, pos } => {
                let guard = data.lock().map_err(|_| {
                    std::io::Error::other(
                        format!("workspace RAM buffer lock poisoned for key={}", self.key),
                    )
                })?;
                if *pos >= self.len || buf.is_empty() {
                    return Ok(0);
                }
                let start = *pos as usize;
                let end = (*pos + buf.len() as u64).min(self.len) as usize;
                if end > guard.len() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        format!("workspace RAM buffer size mismatch for key={}", self.key),
                    ));
                }
                let n = end - start;
                buf[..n].copy_from_slice(&guard[start..end]);
                *pos += n as u64;
                Ok(n)
            }
            WorkspaceReaderInner::Temp(file) => file.read(buf),
        }
    }
}

impl Seek for WorkspaceReader {
    fn seek(&mut self, from: SeekFrom) -> std::io::Result<u64> {
        match &mut self.inner {
            WorkspaceReaderInner::Ram { data: _, pos } => {
                let target: i128 = match from {
                    SeekFrom::Start(offset) => i128::from(offset),
                    SeekFrom::Current(delta) => i128::from(*pos) + i128::from(delta),
                    SeekFrom::End(delta) => i128::from(self.len) + i128::from(delta),
                };
                if target < 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "workspace seek before start",
                    ));
                }
                *pos = target as u64;
                Ok(*pos)
            }
            WorkspaceReaderInner::Temp(file) => file.seek(from),
        }
    }
}

impl MediaSource for WorkspaceReader {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}
