//! Tests for the Telegram -> Drive copy pipeline.
//!
//! Real `TransferService` driven by the shared `FakeTransferTransport` (fake
//! Telegram `upload.getFile` server) and the shared `FakeTransport` (fake
//! Drive resumable server) — no network, no Tauri runtime.

mod common;
mod controls;
mod duplicates;
mod happy_path;
mod manifest;
mod ram_path;
mod store_and_rules;
