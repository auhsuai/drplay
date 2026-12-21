//! Container-level tests: synthetic fixtures that mirror the REAL file layout,
//! plus the read-plan assertions that make the whole design checkable.
//!
//! The fixture builder below writes genuine EBML bytes rather than mocking the
//! parser's inputs, so a test failure means the byte handling is wrong — not
#[allow(unused_imports)]
use super::*;

mod chunked_window;
mod common;
mod matroska_parse;
mod mp4_dispatch;
mod read_plan;
