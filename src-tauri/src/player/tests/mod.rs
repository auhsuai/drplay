//! Integration tests for the in-process libmpv engine (ENGINE-001/006/007/
//! 021/024 + playback smoke + shutdown semantics). These need the real DLL
//! (`src-tauri/bin/libmpv-2.dll`); when it is absent they skip with a loud
//! message instead of failing. Wire-mapping unit tests live with their
//! modules (events.rs, engine.rs, ffi.rs, options.rs).

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::engine::Engine;
use super::ffi;
use super::{
    ensure_spawned, preferred_engine_from, startup_engine, status_from_slot, ActiveEngine,
    EngineSlot, UnavailableReason,
};
use crate::mpv::IpcMessage;

mod common;
mod lifecycle;
mod playback;
mod startup;
mod teardown;

pub(crate) use common::*;
