use std::collections::HashMap;
use std::fs;
use std::sync::Arc;

use super::*;
use crate::audio_editor::channels::ITU_SURROUND_GAIN;
use crate::audio_editor::decode::decode_range;
use crate::audio_editor::engine::MapChunkProvider;

mod common;
mod formats;
mod mismatch;
mod mix;
mod options;
mod verify;

use common::*;
