//! Three-thread playback engine: UI commands -> render/decode thread -> audio
//! callback. The callback only pops from a lock-free rtrb SPSC ring and writes
//! atomics: no allocation, locks, I/O, IPC or logging.

mod clip_source;
mod handle;
mod mixer;
mod render_thread;
mod shared;
mod types;

#[cfg(test)]
mod tests;

pub(crate) use mixer::clip_source_position_rel;
pub use handle::{
    default_device_info, playback_pin_plan, start_engine, DeviceStreamInfo, EngineHandle,
};
pub use mixer::Mixer;
pub use shared::{fill_callback, latency_frames_from_timestamp, EngineShared};
pub use types::{
    ChunkProvider, EngineClip, EngineCommand, EngineConfig, EngineState, EngineTrack,
    MapChunkProvider, ResampleQuality, StretchPreset, TrackPeak, COMMAND_QUEUE_CAPACITY,
    FALLBACK_DEVICE_LATENCY_MS, RENDER_BLOCK_FRAMES, RING_FRAMES, RING_SAMPLES,
};

