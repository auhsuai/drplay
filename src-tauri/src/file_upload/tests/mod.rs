//! Shared fixtures and the Drive stand-in the upload tests drive.
//!
//! The fake owns the file's bytes: every accepted chunk is appended, and a chunk
//! that does not start exactly where the file ends is recorded as a protocol
//! violation. That turns "did the engine seek correctly" into an assertion
//! instead of an opinion.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::transport::UploadTransport;
use super::types::{
    ByteRange, ChunkOutcome, InitiateOutcome, UploadError, UploadRequest, UploadResult,
};

mod commands;
mod common;
mod engine;
mod failures;
mod fake_transport;
mod hash;
mod idempotency;
mod prefetch;
mod protocol;
mod replace;
mod resume;

pub(crate) use common::*;
pub(crate) use fake_transport::*;
