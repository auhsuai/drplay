//! Export render pipeline (Phase 4): shared EDL mixer -> high-quality
//! resample -> channel mapping -> final clamp/quantize -> streaming encoder
//! -> reopen/verify before upload.

pub mod dither;
mod encoders;
mod m4a_mux;
mod options;
mod render;
mod stats;
#[cfg(test)]
mod tests;

pub use options::{ExportArtifact, ExportOptions, ExportRenderRequest};
pub use render::render_export;
#[allow(unused_imports)]
pub(crate) use stats::verify_export_file;
#[cfg(test)]
use super::engine::{ChunkProvider, EngineConfig};
#[cfg(test)]
use options::validate_options;
#[cfg(test)]
use stats::decode_media_stats;
