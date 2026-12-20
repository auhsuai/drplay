//! In-memory LRU cache for decoded PCM chunks with refcount pinning.

use std::collections::HashMap;
use std::sync::Arc;

use crate::audio_editor::decode::DecodedChunk;

/// Default in-memory PCM budget (proposal, pending user approval). Two 1h
/// stereo sources at 48 kHz need ~1.4 GB decoded end-to-end; 256 MB holds
/// ~11 minutes of stereo 48 kHz f32 around the playhead/waveform view.
pub const DEFAULT_PCM_MEMORY_BUDGET_BYTES: usize = 256 * 1024 * 1024;

/// Fixed-budget LRU cache with refcount pinning for decoded PCM chunks.
pub struct PcmMemoryCache {
    entries: HashMap<String, (Arc<DecodedChunk>, usize)>,
    order: Vec<String>,
    refcounts: HashMap<String, u32>,
    max_bytes: usize,
    used_bytes: usize,
}

impl PcmMemoryCache {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: Vec::new(),
            refcounts: HashMap::new(),
            max_bytes,
            used_bytes: 0,
        }
    }

    pub fn used_bytes(&self) -> usize {
        self.used_bytes
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&mut self, key: &str) -> Option<Arc<DecodedChunk>> {
        let (chunk, _) = self.entries.get(key)?.clone();
        self.touch(key);
        Some(chunk)
    }

    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push(key.to_string());
    }

    pub fn insert(&mut self, key: String, chunk: Arc<DecodedChunk>) -> bool {
        let bytes = chunk.bytes();
        if bytes > self.max_bytes {
            return false;
        }
        if let Some((_old, old_bytes)) = self.entries.remove(&key) {
            self.used_bytes = self.used_bytes.saturating_sub(old_bytes);
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.used_bytes + bytes > self.max_bytes {
            if !self.evict_one(&key) {
                return false;
            }
        }
        self.entries.insert(key.clone(), (chunk, bytes));
        self.order.push(key);
        self.used_bytes += bytes;
        true
    }

    fn evict_one(&mut self, skip: &str) -> bool {
        let victim = self
            .order
            .iter()
            .find(|k| {
                k.as_str() != skip && self.refcounts.get(*k).copied().unwrap_or(0) == 0
            })
            .cloned();
        let Some(victim) = victim else {
            return false;
        };
        if let Some((_, bytes)) = self.entries.remove(&victim) {
            self.used_bytes = self.used_bytes.saturating_sub(bytes);
        }
        self.order.retain(|k| k != &victim);
        self.refcounts.remove(&victim);
        true
    }

    pub fn pin(&mut self, key: &str) -> bool {
        if !self.entries.contains_key(key) {
            return false;
        }
        *self.refcounts.entry(key.to_string()).or_insert(0) += 1;
        true
    }

    /// Drop one pin. When the refcount reaches 0 the chunk is released
    /// immediately (freed from RAM) as required by the cache contract.
    pub fn unpin(&mut self, key: &str) {
        let release = match self.refcounts.get_mut(key) {
            Some(count) => {
                *count = count.saturating_sub(1);
                *count == 0
            }
            None => false,
        };
        if release {
            if let Some((_, bytes)) = self.entries.remove(key) {
                self.used_bytes = self.used_bytes.saturating_sub(bytes);
            }
            self.order.retain(|k| k != key);
            self.refcounts.remove(key);
        }
    }

    pub fn ref_count(&self, key: &str) -> u32 {
        self.refcounts.get(key).copied().unwrap_or(0)
    }

    pub fn remove(&mut self, key: &str) {
        if let Some((_, bytes)) = self.entries.remove(key) {
            self.used_bytes = self.used_bytes.saturating_sub(bytes);
        }
        self.order.retain(|k| k != key);
        self.refcounts.remove(key);
    }

    /// Drop every cached chunk whose key starts with `prefix` (source removal).
    pub fn remove_prefix(&mut self, prefix: &str) {
        let keys: Vec<String> = self
            .entries
            .keys()
            .filter(|k| k.starts_with(prefix))
            .cloned()
            .collect();
        for key in keys {
            self.remove(&key);
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.refcounts.clear();
        self.used_bytes = 0;
    }
}
