//! S2 render-core integration tests: ENGINE-002..005, HWDEC evidence,
//! NO-WINDOW invariant, RESIZE and the audio-only idle check. Real DLL, real
//! media; missing fixtures skip loudly. These take the same serial lock as
//! the S1 engine tests (player::tests::serial) so window/thread counting
//! stays deterministic.
mod common;
mod contracts;
mod engine_core;
mod s3_lifecycle;
mod s3_repaint;
