use std::sync::atomic::Ordering;

use tauri::State;

use crate::audio_editor::engine::{
    self, default_device_info, EngineConfig, EngineState, EngineTrack,
};
use crate::audio_editor::source::{AeError, ChunkResult, PrepareResult, SourceMeta};

use super::core::CoreProvider;
use super::project_store;
use super::state::{AudioEditorState, EXPORT_SEQ};
use super::types::{
    DeviceInfo, OpenSourceResult, PeaksProgress, PeaksRangeResult, PcmWindowResult, SourceRefCount,
    SyncSourceRefsResult, WorkspaceLifecycleResult, WorkspaceRetentionResult, WorkspaceSweepResult,
};
#[tauri::command]
pub async fn audio_editor_prepare_source(
    state: State<'_, AudioEditorState>,
    meta: SourceMeta,
    chunk_size: Option<u64>,
) -> Result<PrepareResult, AeError> {
    state.core.prepare(&meta, chunk_size)
}

#[tauri::command]
pub async fn audio_editor_download_chunk(
    state: State<'_, AudioEditorState>,
    meta: SourceMeta,
    chunk_size: Option<u64>,
    chunk_index: u32,
    access_token: String,
) -> Result<ChunkResult, AeError> {
    state
        .core
        .download_chunk(&meta, chunk_size, chunk_index, &access_token)
        .await
}

#[tauri::command]
pub async fn audio_editor_open_source(
    state: State<'_, AudioEditorState>,
    source_id: String,
) -> Result<OpenSourceResult, AeError> {
    state.core.open_source(&source_id)
}

#[tauri::command]
pub async fn audio_editor_decode_chunk(
    state: State<'_, AudioEditorState>,
    source_id: String,
    chunk_index: u64,
) -> Result<bool, AeError> {
    Ok(state.core.decode_chunk(&source_id, chunk_index).is_some())
}

#[tauri::command]
pub async fn audio_editor_peaks_range(
    state: State<'_, AudioEditorState>,
    source_id: String,
    level_frames: u32,
    start_frame: u64,
    end_frame: u64,
) -> Result<PeaksRangeResult, AeError> {
    state
        .core
        .peaks_range(&source_id, level_frames, start_frame, end_frame)
}

#[tauri::command]
pub async fn audio_editor_build_peaks_step(
    state: State<'_, AudioEditorState>,
    source_id: String,
    chunk_indices: Vec<u64>,
) -> Result<PeaksProgress, AeError> {
    state.core.build_peaks_step(&source_id, &chunk_indices)
}

#[tauri::command]
pub async fn audio_editor_pcm_window(
    state: State<'_, AudioEditorState>,
    source_id: String,
    start_frame: u64,
    end_frame: u64,
) -> Result<PcmWindowResult, AeError> {
    state.core.pcm_window(&source_id, start_frame, end_frame)
}

#[tauri::command]
pub async fn audio_editor_set_view_pins(
    state: State<'_, AudioEditorState>,
    source_id: String,
    chunk_indices: Vec<u64>,
) -> Result<(), AeError> {
    state.core.set_view_pins(&source_id, &chunk_indices)
}

#[tauri::command]
pub async fn audio_editor_release_owner(
    state: State<'_, AudioEditorState>,
    owner: String,
) -> Result<(), AeError> {
    state.core.release_owner(&owner);
    Ok(())
}

#[tauri::command]
pub async fn audio_editor_release_source(
    state: State<'_, AudioEditorState>,
    source_id: String,
) -> Result<(), AeError> {
    state.core.release_source(&source_id);
    Ok(())
}

#[tauri::command]
pub async fn audio_editor_sync_source_refs(
    state: State<'_, AudioEditorState>,
    refs: Vec<SourceRefCount>,
) -> Result<SyncSourceRefsResult, AeError> {
    state.core.sync_source_refs(&refs)
}

#[tauri::command]
pub async fn audio_editor_chunk_for_frame(
    state: State<'_, AudioEditorState>,
    source_id: String,
    frame: u64,
) -> Result<u32, AeError> {
    state.core.chunk_for_frame(&source_id, frame)
}

#[tauri::command]
pub async fn audio_editor_engine_device_info() -> Result<DeviceInfo, AeError> {
    let info = default_device_info()?;
    Ok(DeviceInfo {
        sample_rate: info.sample_rate,
        channels: info.channels,
    })
}

#[tauri::command]
pub async fn audio_editor_engine_configure(
    state: State<'_, AudioEditorState>,
    config: EngineConfig,
) -> Result<EngineState, AeError> {
    let handle = state.ensure_engine()?;
    handle.send(engine::EngineCommand::Configure(config));
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_update_tracks(
    state: State<'_, AudioEditorState>,
    tracks: Vec<EngineTrack>,
) -> Result<EngineState, AeError> {
    let handle = state
        .engine_handle()?
        .ok_or_else(|| AeError::new("engine_not_started", "audio engine is not started"))?;
    handle.send(engine::EngineCommand::UpdateTracks(tracks));
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_play(
    state: State<'_, AudioEditorState>,
    start_frame: u64,
    end_frame: Option<u64>,
) -> Result<EngineState, AeError> {
    let handle = state.ensure_engine()?;
    handle.send(engine::EngineCommand::Play {
        start_frame,
        end_frame,
    });
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_pause(
    state: State<'_, AudioEditorState>,
) -> Result<EngineState, AeError> {
    let Some(handle) = state.engine_handle()? else {
        return Err(AeError::new("engine_not_started", "audio engine is not started"));
    };
    handle.send(engine::EngineCommand::Pause);
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_seek(
    state: State<'_, AudioEditorState>,
    frame: u64,
) -> Result<EngineState, AeError> {
    let Some(handle) = state.engine_handle()? else {
        return Err(AeError::new("engine_not_started", "audio engine is not started"));
    };
    handle.send(engine::EngineCommand::Seek(frame));
    Ok(handle.state())
}

#[tauri::command]
pub async fn audio_editor_engine_state(
    state: State<'_, AudioEditorState>,
) -> Result<Option<EngineState>, AeError> {
    Ok(state.engine_handle()?.map(|h| h.state()))
}

#[tauri::command]
pub async fn audio_editor_enter_workspace(
    state: State<'_, AudioEditorState>,
    workspace_id: String,
    retention_seconds: Option<u64>,
) -> Result<WorkspaceLifecycleResult, AeError> {
    state.core.enter_workspace(&workspace_id, retention_seconds)
}

#[tauri::command]
pub async fn audio_editor_leave_workspace(
    state: State<'_, AudioEditorState>,
    retention_seconds: Option<u64>,
) -> Result<WorkspaceLifecycleResult, AeError> {
    state.core.leave_workspace(retention_seconds)
}

#[tauri::command]
pub async fn audio_editor_set_workspace_retention(
    state: State<'_, AudioEditorState>,
    retention_seconds: Option<u64>,
) -> Result<WorkspaceRetentionResult, AeError> {
    state.core.set_workspace_retention(retention_seconds)
}

#[tauri::command]
pub async fn audio_editor_sweep_workspaces(
    state: State<'_, AudioEditorState>,
) -> Result<WorkspaceSweepResult, AeError> {
    state.core.sweep_expired_workspaces()
}

#[tauri::command]
pub async fn audio_editor_dispose(state: State<'_, AudioEditorState>) -> Result<(), AeError> {
    state.dispose_engine()
}

#[tauri::command]
pub async fn audio_editor_render_export(
    state: State<'_, AudioEditorState>,
    request: crate::audio_editor::export::ExportRenderRequest,
) -> Result<crate::audio_editor::export::ExportArtifact, AeError> {
    let format = request.options.format.trim().to_ascii_lowercase();
    if !matches!(format.as_str(), "wav" | "flac" | "mp3" | "m4a") {
        return Err(AeError::new(
            "invalid_options",
            format!("unsupported export format {}", request.options.format),
        ));
    }
    let core = state.core.clone();
    let export_dir = state.export_dir.clone();
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&export_dir)
            .map_err(|e| AeError::new("io", format!("create export directory: {e}")))?;
        let seq = EXPORT_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = export_dir.join(format!(
            "export-{}-{seq}.{format}",
            std::process::id()
        ));
        let provider = CoreProvider { core };
        let result = crate::audio_editor::export::render_export(&provider, &request, &path);
        if result.is_err() {
            // Partial render output is useless and must not accumulate.
            let _ = std::fs::remove_file(&path);
        }
        result
    })
    .await
    .map_err(|e| AeError::new("join", format!("export task failed: {e}")))?
}

#[tauri::command]
pub async fn audio_editor_save_project(
    state: State<'_, AudioEditorState>,
    project_json: String,
) -> Result<(), AeError> {
    let root = state.project_root.clone();
    tokio::task::spawn_blocking(move || project_store::save_project(&root, &project_json))
        .await
        .map_err(|e| AeError::new("join", format!("save project task failed: {e}")))?
}

#[tauri::command]
pub async fn audio_editor_load_project(
    state: State<'_, AudioEditorState>,
) -> Result<project_store::ProjectLoadResult, AeError> {
    let root = state.project_root.clone();
    tokio::task::spawn_blocking(move || project_store::load_project(&root))
        .await
        .map_err(|e| AeError::new("join", format!("load project task failed: {e}")))?
}

#[tauri::command]
pub async fn audio_editor_discard_export(
    state: State<'_, AudioEditorState>,
    path: String,
) -> Result<(), AeError> {
    let export_dir = state.export_dir.clone();
    tokio::task::spawn_blocking(move || {
        let dir = std::fs::canonicalize(&export_dir)
            .map_err(|e| AeError::new("io", format!("export directory missing: {e}")))?;
        let target = std::fs::canonicalize(&path)
            .map_err(|e| AeError::new("io", format!("export file missing: {e}")))?;
        if target.parent() != Some(dir.as_path()) {
            return Err(AeError::new(
                "invalid_path",
                "refusing to discard a file outside the export cache",
            ));
        }
        std::fs::remove_file(&target)
            .map_err(|e| AeError::new("io", format!("discard export: {e}")))
    })
    .await
    .map_err(|e| AeError::new("join", format!("discard export task failed: {e}")))?
}
