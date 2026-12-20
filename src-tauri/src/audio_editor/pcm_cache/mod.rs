//! Decoded PCM caches (memory LRU + refcount, atomic disk chunks) and the
//! BBC-style binary peaks builder/pyramid.

mod chunk_file;
mod disk;
mod memory;
mod peaks;

#[cfg(test)]
mod tests;

pub use chunk_file::{atomic_write_checked, min_max_from_chunk};
pub use disk::*;
pub use memory::*;
pub use peaks::*;
