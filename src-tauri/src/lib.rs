use std::sync::atomic::Ordering;
use std::sync::OnceLock;
use tauri::Manager;

#[cfg(test)]
use std::path::{Path, PathBuf};

mod auth;
pub mod log_redaction;
mod memory;
#[cfg(windows)]
mod mpv;
pub mod protocol;
mod thumbnail;
mod token_store;
mod tray;
// In-process libmpv engine (S1 migration slice): the default engine; the
// legacy sidecar is opt-in (DRPLAY_PLAYER_ENGINE=legacy) or the silent
// fallback when libmpv cannot start.
#[cfg(windows)]
mod composition_host;
#[cfg(windows)]
mod context_menu;
mod cover_resize;
mod drive_resource_key;
mod file_download;
#[cfg(windows)]
mod media_controls;
mod media_download;
mod path_scope;
mod pip_window;
mod pip_window_aspect;
#[cfg(windows)]
mod player;
mod stream_proxy;
mod telegram;
#[cfg(windows)]
mod video_host;
#[cfg(windows)]
mod webview_keys;
#[cfg(windows)]
mod webview_process;
mod window_backdrop;
// Resumable upload engine (P1) + its Tauri commands (P2). The module stays
// `pub` (like `protocol`): the commands are reached through it by path, and the
// engine's `pub` API (chunk-size range, error slugs) is its own contract.
pub mod file_upload;
// Embedded chapter metadata reader (Matroska `Chapters`, MP4 `chpl`): reads a
// few KB of the streaming file through the localhost proxy. Cross-platform on
// purpose — it parses bytes, so it has nothing to say about the OS.
mod chapters;
mod hhpanda_gate;
pub mod source_registry;
// HHPanda (hhpanda.st) pure-HTTP resolver (Slice 1: search/show/resolve).
pub mod hhpanda;
// sieutamphim pure-HTTP resolver (Slice S1: base_url/show/list/resolve hx+kp).
pub mod sieutamphim;
// source3 / video-source-3 metadata resolver (Slice M1).
pub mod source3;
// Sports fixtures data layer (Slice Sports-A: multi-provider list + health probe).
pub mod sports;
// Audio editor backend (chunked Drive transfer, Symphonia decode/peaks,
// three-thread cpal engine). Commands are reached through the module path.
pub mod audio_editor;
// Optional downloadable mpv.exe fallback (S1 slice): the self-contained
// download/verify/extract/install service plus its two IPC commands. Engine
// SELECTION is not here -- `player::engine_state()` is only read.
#[cfg(windows)]
mod playback_runtime;

use auth::{login_google_native, refresh_google_token};
use memory::{apply_window_activity, WindowActivityEvent};
#[cfg(windows)]
use mpv::{
    mpv_command, mpv_engine_status, mpv_get_property, mpv_kill_sync_best_effort, mpv_shutdown,
    mpv_spawn,
};
#[cfg(test)]
use path_scope::path_starts_with_ci;
use path_scope::validate_download_path;
use protocol::cover::{clear_local_cache, clear_thumbnail_dir, get_cache_info};
use tray::{
    restore_main_window, set_tray_labels, setup_tray, update_minimize_to_tray, IS_QUITTING,
    MINIMIZE_TO_TRAY,
};
#[cfg(windows)]
use video_host::{
    video_host_acquire, video_host_first_frame_presented, video_host_set_rect,
    video_host_set_visible,
};

#[cfg(windows)]
use context_menu::show_context_menu;
#[cfg(windows)]
use pip_window::{close_pip_window, pip_window_hwnd};

pub static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

#[cfg(windows)]
#[tauri::command]
fn pip_window_hwnd_cmd(app: tauri::AppHandle) -> i64 {
    pip_window_hwnd(&app).map(|h| h as i64).unwrap_or(0)
}

#[cfg(windows)]
#[tauri::command]
fn pip_window_close_cmd(app: tauri::AppHandle) {
    close_pip_window(&app);
}

/// Install the native keyboard policy (browser-accelerator off + per-key
/// lever) on the PiP webview. Called once by `PipWindowView` when it mounts,
/// because that window is created from JS and never passes through `setup`.
///
/// Without it the PiP webview keeps WebView2's default accelerator set: Ctrl+P
/// there opens the PRINT DIALOG before the page ever sees the key.
#[cfg(windows)]
#[tauri::command]
fn pip_install_keys_cmd(app: tauri::AppHandle) {
    pip_window::install_pip_keys(&app);
}

/// Lock the PiP client area to a video aspect ratio (`width / height`).
///
/// There is no `setAspectRatio` in Tauri 2.12.4 nor in `@tauri-apps/api`, so the
/// constraint lives in a `WM_SIZING` subclass on the top-level PiP HWND (see
/// `pip_window_aspect`). Called by the PiP view whenever the loaded video's
/// dimensions are known, and again when the video changes — repeating the call
/// only updates the ratio, it never chains a second WndProc.
#[cfg(windows)]
#[tauri::command]
fn pip_set_aspect_cmd(app: tauri::AppHandle, aspect: f64) -> Result<(), String> {
    pip_window_aspect::install(&app, aspect)
}

#[cfg(not(windows))]
#[tauri::command]
#[allow(dead_code)]
fn pip_set_aspect_cmd(app: tauri::AppHandle, aspect: f64) -> Result<(), String> {
    pip_window_aspect::install(&app, aspect)
}

#[cfg(windows)]
#[tauri::command]
async fn video_surface_retarget_to_pip_cmd(
    app: tauri::AppHandle,
) -> Result<crate::player::RetargetOutcome, String> {
    // The HWND can only come from the Tauri-managed webview window with the
    // "pip" label — never from a frontend-supplied value.
    let hwnd = pip_window_hwnd(&app)?;
    // The retarget waits for an acknowledged switch on the render thread;
    // keep that blocking work off the Tauri UI/main thread.
    tauri::async_runtime::spawn_blocking(move || crate::player::video_surface_retarget(hwnd, "pip"))
        .await
        .map_err(|join_error| format!("pip retarget task failed: {join_error}"))?
}

#[cfg(windows)]
#[tauri::command]
async fn video_surface_retarget_to_main_cmd(
    app: tauri::AppHandle,
) -> Result<crate::player::RetargetOutcome, String> {
    // Only the Tauri-managed webview window with the "main" label can be a
    // retarget destination.
    let hwnd = crate::video_host::main_window_hwnd(&app)
        .map_err(|window_error| window_error.to_string())?;
    let hwnd = hwnd as usize;
    // Same as to-pip: the acknowledged switch blocks, so run it on the
    // blocking pool instead of the UI/main thread.
    tauri::async_runtime::spawn_blocking(move || {
        crate::player::video_surface_retarget(hwnd, "main")
    })
    .await
    .map_err(|join_error| format!("main retarget task failed: {join_error}"))?
}

#[tauri::command(async)]
fn register_download_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_fs::FsExt;
    let canonical = validate_download_path(&path)?;
    if !canonical.is_dir() {
        return Err(format!(
            "cannot extend fs scope: download path must be a directory: \"{path}\""
        ));
    }
    // The fs scope only steers the fs plugin; the Rust download commands write
    // through std/tokio fs, so they need the root itself. Keeping the canonical
    // form here means a later symlink swap cannot move the comparison target.
    // A filesystem root (D:\, a UNC share root) is a valid download folder but
    // must never hand the webview fs scope the whole drive.
    if canonical.parent().is_some() {
        let scope = app.fs_scope();
        scope
            .allow_directory(path, true)
            .map_err(|e| format!("failed to extend fs scope for download dir: {e}"))?;
    }
    crate::file_download::set_download_root(canonical);
    Ok(())
}

fn apply_window_activity_for_window(window: &tauri::Window, event: WindowActivityEvent) {
    // Only the main window owns the WebView2 activity state. PiP focus,
    // resize or minimize events must never pause/trim the main player.
    if window.label() != "main" {
        return;
    }
    if let Some(webview_window) = window.get_webview_window("main") {
        apply_window_activity(&webview_window, event);
    }
}

/// Log file size cap before the plugin rotates (KeepOne: only the newest file
/// survives) — bounded log dir by design.
const LOG_MAX_FILE_SIZE_BYTES: u128 = 5 * 1024 * 1024;

/// Default log level; overridable at runtime via `DRPLAY_LOG_LEVEL` (an
/// invalid value falls back to Warn). INFO records (engine startup, surface
/// changes, stream-proxy binds, ...) are hidden by default so the log file
/// and terminal only show warnings and errors; set `DRPLAY_LOG_LEVEL=info`
/// (or `debug`/`trace`) to bring them back when debugging. Before R05-6 the
/// app had no logger at all, so every `log::*` call site was silently dropped.
fn log_level_from_env() -> log::LevelFilter {
    std::env::var("DRPLAY_LOG_LEVEL")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(log::LevelFilter::Warn)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Panic payloads may carry URLs/domains/source names; keep stderr clean.
    std::panic::set_hook(Box::new(|info| {
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .map(|value| (*value).to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-string panic payload".to_string());
        let location = info
            .location()
            .map(|location| location.to_string())
            .unwrap_or_else(|| "<unknown>".to_string());
        redacted_eprintln!("[drplay] panic at {location}: {payload}");
    }));
    // Phase 3 S1: must run before the builder creates config windows so the
    // main webview is hosted on DirectComposition (unless env/PiP opts out).
    #[cfg(windows)]
    composition_host::register_provider();
    // Single-instance guard MUST be registered before anything else so a second
    // launch never spins up its own session/player/tray. It restores the main
    // window of the already-running instance and exits the second one.
    let builder =
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            restore_main_window(app);
        }));
    let app_result = protocol::register(builder)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_keepawake::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                // Central formatter: applies to every target (Stdout + LogDir)
                // and always aliases source targets + redacts message text.
                .format(|out, message, record| {
                    let timestamp = crate::log_redaction::utc_timestamp_brackets();
                    let line = crate::log_redaction::format_log_line(
                        &timestamp,
                        record.target(),
                        &record.level().to_string(),
                        &message.to_string(),
                    );
                    out.finish(format_args!("{line}"));
                })
                // File target: OS log dir (Windows:
                // %LOCALAPPDATA%/<bundle id>/logs/drplay.log) + stdout so dev
                // runs still see records in the terminal.
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("drplay".to_string()),
                    }),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                ])
                .max_file_size(LOG_MAX_FILE_SIZE_BYTES)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
                .level(log_level_from_env())
                .build(),
        )
        .setup(|app| {
            APP_HANDLE.set(app.handle().clone()).ok();

            // Phase 4 preview (OFF by default): read
            // DRPLAY_EXPERIMENTAL_VRR/HDR once. With both switches off there
            // are zero DXGI/DisplayConfig probe calls and the presentation
            // path is unchanged. Probes need the main window HWND, so this
            // runs before engine initialization / render-surface spawn.
            #[cfg(windows)]
            {
                let hwnd = app
                    .get_webview_window("main")
                    .and_then(|window| window.hwnd().ok())
                    .map(|hwnd| hwnd.0 as usize)
                    .unwrap_or(0);
                crate::player::phase4::initialize(hwnd);
            }

            // One engine decision for the whole session, BEFORE the frontend
            // acquires the video surface: libmpv by default, the installed
            // sidecar when the DLL probe fails (or the env var asks for it),
            // and an explicit "unavailable" when neither can run.
            #[cfg(windows)]
            crate::player::initialize_engine_state(app.handle());

            // A crash during an install leaves a staging directory behind; it
            // is dead weight (and disk) until the next install. Best effort
            // only: startup must never be blocked or failed by housekeeping.
            #[cfg(windows)]
            if let Ok(local_data) = app.path().app_local_data_dir() {
                let removed = crate::playback_runtime::cleanup_stale_staging(&local_data);
                if removed > 0 {
                    log::info!("[playback_runtime] removed {removed} stale staging directorie(s)");
                }
            } else {
                log::warn!(
                    "[playback_runtime] app_local_data_dir unavailable - stale staging not cleaned"
                );
            }

            // WebView2 browser accelerators (Ctrl+P, Ctrl+F, Ctrl+=, F12,
            // Alt+Left/Right, ...) are handled inside WebView2, not reliably
            // stoppable from a JavaScript keydown handler. The native module
            // owns the whole keyboard policy: it turns the browser
            // accelerator set off and keeps F5 for the app's ordered
            // reload flow (session save -> mpv shutdown -> WebView reload).
            #[cfg(windows)]
            webview_keys::install(app.handle());

            // WebView2 renderer crashes (OOM) leave the webview on the browser
            // error page; register ProcessFailed to log the failure and reload
            // the main webview (bounded rolling-window limiter).
            #[cfg(windows)]
            webview_process::install(app.handle());

            // Phase 3 S4: native window background defaults to the light theme
            // token so the window erase brush is never the config's black while
            // the frontend boots; the frontend pushes the stored theme.
            window_backdrop::apply_startup_background(app.handle());

            if let Ok(cache_dir) = app.path().app_cache_dir() {
                // S3: on-disk cover cache root + background GC thread (runs
                // once now, then every GC_INTERVAL_SECS; detached, never
                // blocks setup and dies with the process).
                let covers_root = cache_dir.join("covers");
                crate::protocol::cover::init_covers_root(covers_root.clone());
                crate::protocol::cover::spawn_covers_gc(covers_root);
            } else {
                redacted_eprintln!(
                    "[drplay] app_cache_dir unavailable - cover cache and thumbnail GC will not be initialized"
                );
            }

            // Audio editor state: chunked source files live under app data,
            // PCM/peaks/seek caches under app cache.
            if let (Ok(data_dir), Ok(cache_dir)) =
                (app.path().app_data_dir(), app.path().app_cache_dir())
            {
                let editor_root = data_dir.join("audio_editor");
                let editor_cache = cache_dir.join("audio_editor");
                app.manage(crate::audio_editor::AudioEditorState::new(
                    editor_root,
                    editor_cache,
                ));
            } else {
                log::warn!(
                    "[audio_editor] app data/cache dir unavailable - audio editor state disabled"
                );
            }

            // Telegram MTProto login state (session/profile/avatar under app data).
            match app.path().app_data_dir() {
                Ok(data_dir) => {
                    // HHPanda show covers live permanently under app data and
                    // are never touched by cache cleanup / GC.
                    hhpanda::init_hhpanda_covers_root(data_dir.join("hhpanda-covers"));
                    sieutamphim::init_stp_covers_root(data_dir.join("stp-covers"));
                    source3::init_source3_covers_root(data_dir.join("source3-covers"));
                    sports::init_sports_logos_root(data_dir.join(sports::SPORTS_LOGOS_DIR));
                    source_registry::init(data_dir.join("source-registry.json"));
                    app.manage(telegram::TelegramState::init(
                        app.handle().clone(),
                        data_dir.join("telegram"),
                    ));
                }
                Err(err) => {
                    log::warn!(
                        "[telegram] app data dir unavailable; Telegram login disabled: {err}"
                    );
                    app.manage(telegram::TelegramState::unavailable());
                }
            }

            let recording_manager = sports::create_recording_manager(app.handle());
            app.manage(std::sync::Arc::clone(&recording_manager));
            app.manage(sports::create_schedule_manager(
                app.handle(),
                recording_manager,
            ));

            setup_tray(app)?;

            // Hidden HHPanda gate: Super+Shift+K shows the main window and asks
            // the frontend for the access key. Refused hotkeys are logged and
            // never block startup.
            hhpanda_gate::install(app.handle());

            // Windows media flyout (SMTC): the app-owned session must be
            // registered after the main window exists. A failure only costs
            // the flyout — playback and the tray keep working.
            #[cfg(windows)]
            if let Err(controls_error) = media_controls::init(app.handle()) {
                log::warn!("[media-controls] init failed: {controls_error}");
            }

            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                // Minimize-to-tray applies to the main window only. The PiP
                // window must stay closable: hiding it here would leave a
                // live native surface with no visible window.
                if window.label() == "main"
                    && !IS_QUITTING.load(std::sync::atomic::Ordering::SeqCst)
                    && MINIMIZE_TO_TRAY.load(std::sync::atomic::Ordering::SeqCst)
                {
                    let _ = window.hide();
                    apply_window_activity_for_window(window, WindowActivityEvent::HiddenToTray);
                    api.prevent_close();
                }
            }
            tauri::WindowEvent::Focused(focused) => {
                let event = if *focused { WindowActivityEvent::Focused } else { WindowActivityEvent::Unfocused };
                apply_window_activity_for_window(window, event);
            }
            tauri::WindowEvent::Resized(size) => {
                let event = if size.width == 0 || size.height == 0 {
                    WindowActivityEvent::Minimized
                } else {
                    WindowActivityEvent::ResizedToNormal
                };
                apply_window_activity_for_window(window, event);
                // S4: a main-window resize/DPI change invalidates a closed or
                // mid-slide DComp slide offset; reset it to resting (no-op at 0).
                #[cfg(windows)]
                if window.label() == "main" {
                    composition_host::reset_slide_for_layout_change();
                }
            }
            tauri::WindowEvent::ScaleFactorChanged { .. } => {
                #[cfg(windows)]
                if window.label() == "main" {
                    composition_host::reset_slide_for_layout_change();
                }
            }
            tauri::WindowEvent::Destroyed => {
                // The PiP webview owns its own accelerator handler; its token
                // is useless once the window is gone, and dropping the slot is
                // what lets a RE-CREATED PiP window install cleanly.
                #[cfg(windows)]
                if window.label() == "pip" {
                    crate::webview_keys::uninstall_for(window.app_handle(), "pip");
                    // Same lifecycle for the aspect lock: the ratio is stored per
                    // window, so it must not leak into a re-created PiP window,
                    // and putting the original WndProc back keeps the slot clean
                    // for the next install.
                    crate::pip_window_aspect::restore(window.app_handle());
                }
                // With minimize-to-tray disabled, closing the main window must
                // not leave a lone PiP window as the only video surface: tear
                // it down deterministically. A no-op when no PiP exists.
                if window.label() == "main" {
                    crate::pip_window::close_pip_window(window.app_handle());
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            login_google_native,
            refresh_google_token,
            register_download_path,
            file_download::start_file_download,
            file_download::pause_file_download,
            file_download::resume_file_download,
            file_download::cancel_file_download,
            file_download::file_download_free_space,
            file_download::ensure_download_directory,
            media_download::video_source_1_download_media,
            media_download::video_source_2_download_media,
            media_download::video_source_3_download_media,
            file_upload::commands::start_file_upload,
            file_upload::commands::pause_upload,
            file_upload::commands::resume_upload,
            file_upload::commands::cancel_upload,
            file_upload::commands::register_upload_path,
            file_upload::commands::scan_upload_tree,
            file_upload::commands::hash_upload_file,
            update_minimize_to_tray,
            set_tray_labels,
            clear_local_cache,
            get_cache_info,
            clear_thumbnail_dir,
            token_store::set_refresh_token,
            token_store::get_refresh_token,
            token_store::delete_refresh_token,
            hhpanda_gate::verify_source_gate_key,
            source_registry::source_migrate_legacy,
            hhpanda::video_source_1_search_shows,
            hhpanda::video_source_1_list_shows,
            hhpanda::video_source_1_fetch_updates,
            hhpanda::video_source_1_fetch_show,
            hhpanda::video_source_1_cache_cover,
            sieutamphim::video_source_2_list_shows,
            sieutamphim::video_source_2_fetch_updates,
            sieutamphim::video_source_2_search_shows,
            sieutamphim::video_source_2_cache_cover,
            sieutamphim::video_source_2_fetch_show,
            source3::video_source_3_list_shows,
            source3::video_source_3_search_shows,
            source3::video_source_3_fetch_show,
            source3::video_source_3_cache_cover,
            sports::sports_list_matches,
            sports::sports_probe_health,
            sports::sports_match_sources,
            sports::sports_open_stream,
            sports::sports_recording_start,
            sports::sports_recordings_list,
            sports::sports_recording_stop,
            sports::sports_recording_undo_stop,
            sports::sports_recordings_get_settings,
            sports::sports_recordings_set_directory,
            sports::sports_recordings_saved_list,
            sports::sports_recordings_saved_delete,
            sports::sports_recordings_open_folder,
            sports::sports_recording_schedule_add,
            sports::sports_recording_schedule_cancel,
            sports::sports_recording_schedules_list,
            stream_proxy::video_source_1_open_stream,
            stream_proxy::video_source_1_close_stream,
            stream_proxy::video_source_2_open_stream,
            stream_proxy::video_source_2_close_stream,
            stream_proxy::video_source_3_open_stream,
            stream_proxy::video_source_3_close_stream,
            stream_proxy::sports_close_stream,
            stream_proxy::sports_stream_health,
            stream_proxy::stream_proxy_start,
            stream_proxy::stream_proxy_clear_token,
            // Embedded chapter metadata: reads the chapter list of the track
            // the player is streaming, through the same proxy URL.
            chapters::read_chapters,
            audio_editor::audio_editor_prepare_source,
            audio_editor::audio_editor_download_chunk,
            audio_editor::audio_editor_open_source,
            audio_editor::audio_editor_decode_chunk,
            audio_editor::audio_editor_peaks_range,
            audio_editor::audio_editor_build_peaks_step,
            audio_editor::audio_editor_pcm_window,
            audio_editor::audio_editor_chunk_for_frame,
            audio_editor::audio_editor_set_view_pins,
            audio_editor::audio_editor_release_owner,
            audio_editor::audio_editor_release_source,
            audio_editor::audio_editor_sync_source_refs,
            audio_editor::audio_editor_engine_device_info,
            audio_editor::audio_editor_engine_configure,
            audio_editor::audio_editor_engine_update_tracks,
            audio_editor::audio_editor_engine_play,
            audio_editor::audio_editor_engine_pause,
            audio_editor::audio_editor_engine_seek,
            audio_editor::audio_editor_engine_state,
            audio_editor::audio_editor_enter_workspace,
            audio_editor::audio_editor_leave_workspace,
            audio_editor::audio_editor_set_workspace_retention,
            audio_editor::audio_editor_sweep_workspaces,
            audio_editor::audio_editor_dispose,
            audio_editor::audio_editor_render_export,
            audio_editor::audio_editor_discard_export,
            audio_editor::audio_editor_save_project,
            audio_editor::audio_editor_load_project,
            #[cfg(windows)] mpv_spawn,
            #[cfg(windows)] mpv_engine_status,
            #[cfg(windows)] mpv_command,
            #[cfg(windows)] mpv_get_property,
            #[cfg(windows)] mpv_shutdown,
            #[cfg(windows)] media_controls::media_controls_update,
            #[cfg(windows)] video_host_acquire,
            #[cfg(windows)] video_host_set_rect,
            #[cfg(windows)] video_host_set_visible,
            #[cfg(windows)] video_host_first_frame_presented,
            #[cfg(windows)] composition_host::video_host_slide_start,
            #[cfg(windows)] composition_host::video_host_slide_end,
            window_backdrop::set_video_backdrop_color,
            #[cfg(windows)] show_context_menu,
            #[cfg(windows)] pip_window_hwnd_cmd,
            #[cfg(windows)] pip_window_close_cmd,
            #[cfg(windows)] pip_install_keys_cmd,
            #[cfg(windows)] pip_set_aspect_cmd,
            #[cfg(windows)] video_surface_retarget_to_pip_cmd,
            #[cfg(windows)] video_surface_retarget_to_main_cmd,
            // Optional fallback engine: read-only status, the single install
            // entry point, and the removal entry point. There is deliberately
            // no "switch engine" command.
            #[cfg(windows)] playback_runtime::commands::get_mpv_fallback_status,
            #[cfg(windows)] playback_runtime::commands::install_mpv_fallback,
            #[cfg(windows)] playback_runtime::commands::remove_mpv_fallback,
            telegram::telegram_status,
            telegram::telegram_request_code,
            telegram::telegram_resend_code,
            telegram::telegram_sign_in,
            telegram::telegram_check_password,
            telegram::telegram_cancel_login,
            telegram::telegram_refresh_profile,
            telegram::telegram_logout,
            telegram::telegram_list_joined_chats,
            telegram::telegram_list_forum_topics,
            telegram::telegram_fetch_audio_page,
            telegram::telegram_fetch_manifest_page,
            telegram::telegram_transfer_prepare,
            telegram::telegram_set_premium,
            telegram::telegram_set_playback,
            telegram::telegram_clear_playback,
            telegram::telegram_report_buffer,
            telegram::telegram_prefetch_track,
            telegram::telegram_prepare_manifest,
            telegram::telegram_delete_manifest,
            telegram::telegram_start_download,
            telegram::telegram_pause_download,
            telegram::telegram_resume_download,
            telegram::telegram_cancel_download,
            telegram::copy::telegram_copy_start,
            telegram::copy::telegram_copy_inspect,
            telegram::copy::telegram_copy_pause,
            telegram::copy::telegram_copy_resume,
            telegram::copy::telegram_copy_cancel,
            telegram::copy::telegram_copy_clear_sessions,
            telegram::send::drive_telegram_copy_start,
            telegram::send::drive_telegram_copy_pause,
            telegram::send::drive_telegram_copy_resume,
            telegram::send::drive_telegram_copy_cancel,
            telegram::send::drive_telegram_copy_clear_sessions,
        ])
        .build(tauri::generate_context!());

    let app = match app_result {
        Ok(app) => app,
        Err(e) => {
            redacted_eprintln!("[drplay] failed to build tauri application: {e}");
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
            IS_QUITTING.store(true, Ordering::SeqCst);
            // Belt-and-suspenders next to the Job Object guarantee: signal
            // mpv now (sync; cannot await mpv_shutdown here) so the child
            // is gone within ~ms on graceful quit. Abrupt deaths that skip
            // this handler entirely are still covered by KILL_ON_JOB_CLOSE.
            #[cfg(windows)]
            mpv_kill_sync_best_effort(app_handle);
            // Drop the native keyboard handlers while the WebViews still
            // exist; the controllers release them on teardown anyway, but
            // an explicit unsubscribe keeps one owner of each registration.
            #[cfg(windows)]
            webview_keys::uninstall_all(app_handle);
            // Phase 3 S2 exit order (load-bearing):
            // 1. On the UI thread: stop accepting new video attaches and
            //    remove the render video visual from the UI host's
            //    `slide_parent` + commit. The render thread's pipeline
            //    drop then sees the host closed and does not marshal into
            //    this UI thread while it is blocked joining that thread.
            #[cfg(windows)]
            composition_host::detach_video_for_exit();
            // 2. In-process engine counterpart: ordered destroy (event
            //    thread join + render thread join -> pipeline/detach
            //    drops + mpv_destroy). No-op when no engine was spawned.
            #[cfg(windows)]
            player::teardown_for_exit();
            // The video host is OUR child window, not mpv's, so nothing
            // else reclaims it: destroying it here is what keeps a
            // painting surface from outliving the app. A no-op when no host
            // was ever acquired (audio-only session).
            #[cfg(windows)]
            video_host::destroy();
            // 3. Only after the render thread is gone: detach the
            //    UI-thread DirectComposition host tree (SetRoot null +
            //    commit) and drop the host COM objects, before the
            //    webview/process teardown.
            #[cfg(windows)]
            composition_host::teardown_host();
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests;
