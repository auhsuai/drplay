//! Tauri commands for HHPanda / SieuTamPhim episode downloads.

use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use tauri::ipc::Channel;

use super::engine::{
    download_hls, download_hx, download_parts, media_http_client, wait_cooldown, DownloadCtx,
    DownloadOutcome,
};
use super::throttle::{
    cooldown_range_ms, tokio_sleep_fn, CooldownTracker, MediaThrottle, ThrottleConfig,
};
use super::types::{
    HhpandaDownloadCandidate, HhpandaDownloadRequest, MediaDownloadCooldown, MediaDownloadError,
    MediaDownloadProgress, MediaDownloadResult, StpDownloadRequest,
};
use crate::file_download;

const KNOWN_MEDIA_EXTENSIONS: [&str; 5] = ["mp4", "ts", "mkv", "m4v", "webm"];

static COOLDOWN: OnceLock<CooldownTracker> = OnceLock::new();
static MEDIA_ACTIVE: AtomicBool = AtomicBool::new(false);

fn cooldown() -> &'static CooldownTracker {
    COOLDOWN.get_or_init(CooldownTracker::new)
}

/// Drops the global single-download flag when the command ends.
#[derive(Debug)]
pub(crate) struct ActiveMediaGuard(&'static AtomicBool);

impl Drop for ActiveMediaGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Acquires the process-wide "one media download at a time" slot. A second
/// HHPanda/STP download (from any window/hook) fails fast instead of running
/// in parallel and doubling the request rate.
pub(crate) fn try_acquire_active(
    flag: &'static AtomicBool,
) -> Result<ActiveMediaGuard, MediaDownloadError> {
    flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .map(|_| ActiveMediaGuard(flag))
        .map_err(|_| {
            MediaDownloadError::new(
                "already_in_progress",
                "another media download is already running",
            )
        })
}

/// Strips a user-typed media extension so the downloader can append the real
/// one (`.ts` for HLS/MPEG-TS, `.mp4` for hx/fMP4, `.partNN.mp4` for parts).
pub(crate) fn resolve_output_base(dest_path: &str) -> PathBuf {
    let path = PathBuf::from(dest_path);
    let Some(extension) = path.extension().and_then(|ext| ext.to_str()) else {
        return path;
    };
    if !KNOWN_MEDIA_EXTENSIONS
        .iter()
        .any(|known| extension.eq_ignore_ascii_case(known))
    {
        return path;
    }
    match (path.parent(), path.file_stem()) {
        (Some(parent), Some(stem)) => parent.join(stem),
        _ => path,
    }
}

/// Resolves the first HHPanda candidate that succeeds (preference/fallback
/// order comes from the frontend's playback candidate builder).
pub(crate) async fn resolve_hhpanda_first<F, Fut>(
    candidates: &[HhpandaDownloadCandidate],
    mut resolve: F,
) -> Result<crate::hhpanda::HhpandaResolveResult, MediaDownloadError>
where
    F: FnMut(String, String, u8, String) -> Fut,
    Fut: Future<Output = Result<crate::hhpanda::HhpandaResolveResult, String>>,
{
    if candidates.is_empty() {
        return Err(MediaDownloadError::media_unavailable(
            "no playable source is available for this episode",
        ));
    }
    let mut last_detail = String::new();
    for candidate in candidates {
        let Some(episode) = crate::source_registry::hhpanda_episode(&candidate.episode_id) else {
            last_detail = "unknown episode id".to_string();
            continue;
        };
        match resolve(
            episode.post_id,
            episode.ep,
            episode.sv,
            candidate.quality.clone(),
        )
        .await
        {
            Ok(resolved) => return Ok(resolved),
            Err(detail) => {
                let detail = crate::log_redaction::redact_text(&detail);
                log::warn!("[media_download] candidate resolve failed: {detail}");
                last_detail = detail;
            }
        }
    }
    Err(MediaDownloadError::media_unavailable(
        if last_detail.trim().is_empty() {
            "all sources failed to resolve".to_string()
        } else {
            last_detail
        },
    ))
}

/// Marks the shared cooldown when a download actually started (armed after the
/// pre-download cooldown finished, so cancelling during the rest does not
/// extend the rest).
struct CooldownFinishGuard {
    active: bool,
}

impl CooldownFinishGuard {
    fn new() -> Self {
        Self { active: false }
    }

    fn arm(&mut self) {
        self.active = true;
    }
}

impl Drop for CooldownFinishGuard {
    fn drop(&mut self) {
        if self.active {
            cooldown().mark_finished();
        }
    }
}

enum MediaSource {
    Hhpanda {
        candidates: Vec<HhpandaDownloadCandidate>,
    },
    Stp {
        show_id: String,
        ep: String,
        server: Option<String>,
        quality: Option<String>,
    },
}

enum OpenSession {
    Hhpanda {
        url: String,
        resolved: crate::hhpanda::HhpandaResolveResult,
    },
    Stp {
        url: String,
        resolved: crate::sieutamphim::StpResolveResult,
    },
}

fn validate_dest_base(dest_path: &str) -> Result<PathBuf, MediaDownloadError> {
    let base = resolve_output_base(dest_path);
    let raw = base.to_string_lossy();
    let root = file_download::download_root();
    file_download::validate_download_destination(&raw, root.as_deref())
        .map_err(map_file_download_error)
}

fn map_file_download_error(error: file_download::FileDownloadError) -> MediaDownloadError {
    let code = error.code();
    let full = file_download::download_error_message(&error);
    let prefix = format!("{code}: ");
    let detail = full.strip_prefix(&prefix).unwrap_or(&full).to_string();
    MediaDownloadError::new(code, detail)
}

async fn open_session(
    app: &tauri::AppHandle,
    source: &MediaSource,
) -> Result<OpenSession, MediaDownloadError> {
    match source {
        MediaSource::Hhpanda { candidates } => {
            let resolved =
                resolve_hhpanda_first(candidates, |post_id, ep, sv, quality| async move {
                    crate::hhpanda::resolve_stream(&post_id, &ep, sv, &quality)
                        .await
                        .map_err(|error| crate::log_redaction::redact_text(&error.to_string()))
                })
                .await?;
            let handle = crate::stream_proxy::open_hhpanda_resolved_stream(app, &resolved)
                .await
                .map_err(MediaDownloadError::media_unavailable)?;
            Ok(OpenSession::Hhpanda {
                url: handle.url,
                resolved,
            })
        }
        MediaSource::Stp {
            show_id,
            ep,
            server,
            quality,
        } => {
            if show_id.trim().is_empty() || ep.trim().is_empty() {
                return Err(MediaDownloadError::media_unavailable(
                    "missing episode metadata",
                ));
            }
            let Some(show) = crate::source_registry::stp_show(show_id) else {
                return Err(MediaDownloadError::media_unavailable("unknown show id"));
            };
            let resolved = crate::sieutamphim::resolve_stream(
                &show.slug,
                ep,
                server.as_deref(),
                quality.as_deref(),
                None,
            )
            .await
            .map_err(MediaDownloadError::media_unavailable)?;
            let handle = crate::stream_proxy::open_sieutamphim_resolved_stream(app, &resolved)
                .await
                .map_err(MediaDownloadError::media_unavailable)?;
            Ok(OpenSession::Stp {
                url: handle.url,
                resolved,
            })
        }
    }
}

fn close_session(app: &tauri::AppHandle, session: &OpenSession) {
    let result = match session {
        OpenSession::Hhpanda { url, .. } => {
            crate::stream_proxy::video_source_1_close_stream(app.clone(), url.clone())
        }
        OpenSession::Stp { url, .. } => {
            crate::stream_proxy::video_source_2_close_stream(app.clone(), url.clone())
        }
    };
    if let Err(error) = result {
        let clean = crate::log_redaction::redact_text(&error);
        log::warn!("[media_download] close relay session failed: {clean}");
    }
}

async fn run_engine(
    ctx: &mut DownloadCtx,
    session: &OpenSession,
) -> Result<DownloadOutcome, MediaDownloadError> {
    match session {
        OpenSession::Hhpanda { url, resolved } => {
            if resolved.engine == "parts" {
                download_parts(ctx, url, resolved.parts.len()).await
            } else {
                download_hls(ctx, url).await
            }
        }
        OpenSession::Stp { url, resolved } => match resolved.engine.as_str() {
            "hx" => {
                let size = resolved.size.filter(|size| *size > 0).ok_or_else(|| {
                    MediaDownloadError::media_unavailable("the resolved video has no size")
                })?;
                download_hx(ctx, url, size, resolved.chunk_size).await
            }
            "kp" => download_hls(ctx, url).await,
            other => Err(MediaDownloadError::unsupported(format!(
                "unsupported engine {other:?}"
            ))),
        },
    }
}

async fn execute_media(
    app: &tauri::AppHandle,
    download_id: String,
    dest_path: String,
    channel: &Channel<MediaDownloadProgress>,
    source: MediaSource,
    cooldown_config: Option<MediaDownloadCooldown>,
) -> Result<MediaDownloadResult, MediaDownloadError> {
    let _active = try_acquire_active(&MEDIA_ACTIVE)?;
    let control = file_download::try_register(&download_id).ok_or_else(|| {
        MediaDownloadError::new(
            "already_in_progress",
            "a download with this id is already running",
        )
    })?;

    let outcome = async {
        let base_path = validate_dest_base(&dest_path)?;
        // Only the inter-episode cooldown is configurable: the linear
        // single-request download, per-request delay and rate cap stay on.
        let (cooldown_min_ms, cooldown_max_ms) = cooldown_range_ms(cooldown_config);
        let throttle = MediaThrottle::new(
            ThrottleConfig {
                cooldown_min_ms,
                cooldown_max_ms,
                ..ThrottleConfig::production()
            },
            tokio_sleep_fn(),
        );
        let client = media_http_client()?;
        let channel_for_progress = channel.clone();
        let mut on_progress: Box<dyn FnMut(MediaDownloadProgress) + Send> =
            Box::new(move |event| {
                let _ = channel_for_progress.send(event);
            });

        // Cooldown before any upstream request (resolve included); cancelable
        // through the shared `cancel_file_download` command.
        wait_cooldown(
            &download_id,
            &control,
            &throttle,
            cooldown(),
            &mut *on_progress,
        )
        .await?;

        let mut cooldown_guard = CooldownFinishGuard::new();
        cooldown_guard.arm();

        let session = open_session(app, &source).await?;
        let mut ctx = DownloadCtx::new(
            download_id.clone(),
            base_path,
            std::sync::Arc::clone(&control),
            throttle,
            client,
            on_progress,
        );
        let result = run_engine(&mut ctx, &session).await;
        close_session(app, &session);
        result
    }
    .await;

    file_download::unregister(&download_id);
    outcome.map(|outcome| MediaDownloadResult {
        path: outcome.path.to_string_lossy().into_owned(),
        size: outcome.size,
        resumed: false,
    })
}

#[tauri::command]
pub async fn video_source_1_download_media(
    app: tauri::AppHandle,
    request: HhpandaDownloadRequest,
    on_progress: Channel<MediaDownloadProgress>,
) -> Result<MediaDownloadResult, String> {
    let result = execute_media(
        &app,
        request.download_id,
        request.dest_path,
        &on_progress,
        MediaSource::Hhpanda {
            candidates: request.candidates,
        },
        request.cooldown,
    )
    .await;
    result.map_err(|error| {
        log::warn!("[media_download] hhpanda download failed: {error}");
        error.to_wire()
    })
}

#[tauri::command]
pub async fn video_source_2_download_media(
    app: tauri::AppHandle,
    request: StpDownloadRequest,
    on_progress: Channel<MediaDownloadProgress>,
) -> Result<MediaDownloadResult, String> {
    let result = execute_media(
        &app,
        request.download_id,
        request.dest_path,
        &on_progress,
        MediaSource::Stp {
            show_id: request.show_id,
            ep: request.ep,
            server: request.server,
            quality: request.quality,
        },
        request.cooldown,
    )
    .await;
    result.map_err(|error| {
        log::warn!("[media_download] video-source-2 download failed: {error}");
        error.to_wire()
    })
}
