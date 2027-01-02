//! Tauri commands for HHPanda / SieuTamPhim episode downloads.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::ipc::Channel;

use super::engine::{
    download_hls_with_recovery, download_hx, download_parts, download_subtitle_vtt,
    media_http_client, DownloadCtx, DownloadOutcome, HlsRecovery,
};
use super::source3::{default_source3_file_base, source3_recovery_retryable};
use super::throttle::{tokio_sleep_fn, MediaThrottle};
use super::types::{
    DownloadSpeed, HhpandaDownloadCandidate, HhpandaDownloadRequest, MediaDownloadError,
    MediaDownloadProgress, MediaDownloadResult, Source3DownloadRequest, StpDownloadRequest,
};
use crate::file_download;

const KNOWN_MEDIA_EXTENSIONS: [&str; 5] = ["mp4", "ts", "mkv", "m4v", "webm"];

static MEDIA_ACTIVE: AtomicBool = AtomicBool::new(false);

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
    Source3 {
        episode_id: String,
        show_title: Option<String>,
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
    Source3 {
        url: String,
        subtitle_url: Option<String>,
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

async fn open_source3_episode_session(
    app: &tauri::AppHandle,
    episode_id: &str,
) -> Result<OpenSession, MediaDownloadError> {
    let record = crate::stream_proxy::lookup_source3_episode_for_open_stream(episode_id)
        .map_err(MediaDownloadError::media_unavailable)?;
    let handle = crate::stream_proxy::open_source3_resolved_stream(app, &record)
        .await
        .map_err(MediaDownloadError::media_unavailable)?;
    Ok(OpenSession::Source3 {
        url: handle.url,
        subtitle_url: handle.subtitle_url,
    })
}

fn close_source3_session(app: &tauri::AppHandle, url: &str) {
    if let Err(error) =
        crate::stream_proxy::video_source_3_close_stream(app.clone(), url.to_string())
    {
        let clean = crate::log_redaction::redact_text(&error);
        log::warn!("[media_download] close source3 relay session failed: {clean}");
    }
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
        MediaSource::Source3 { episode_id, .. } => {
            open_source3_episode_session(app, episode_id).await
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionKind {
    Hhpanda,
    Stp,
    Source3,
}

fn close_session_by_kind(app: &tauri::AppHandle, kind: SessionKind, url: &str) {
    let result = match kind {
        SessionKind::Hhpanda => {
            crate::stream_proxy::video_source_1_close_stream(app.clone(), url.to_string())
        }
        SessionKind::Stp => {
            crate::stream_proxy::video_source_2_close_stream(app.clone(), url.to_string())
        }
        SessionKind::Source3 => {
            close_source3_session(app, url);
            return;
        }
    };
    if let Err(error) = result {
        let clean = crate::log_redaction::redact_text(&error);
        log::warn!("[media_download] close relay session failed: {clean}");
    }
}

fn session_kind(session: &OpenSession) -> SessionKind {
    match session {
        OpenSession::Hhpanda { .. } => SessionKind::Hhpanda,
        OpenSession::Stp { .. } => SessionKind::Stp,
        OpenSession::Source3 { .. } => SessionKind::Source3,
    }
}

fn session_url(session: &OpenSession) -> &str {
    match session {
        OpenSession::Hhpanda { url, .. }
        | OpenSession::Stp { url, .. }
        | OpenSession::Source3 { url, .. } => url,
    }
}

/// Opens/closes relay sessions; production wraps Tauri commands, tests can
/// inject a fake to verify the exact open/recover/close lifecycle.
trait SessionOps: Send + Sync {
    fn open<'a>(
        &'a self,
        source: &'a MediaSource,
    ) -> Pin<Box<dyn Future<Output = Result<OpenSession, MediaDownloadError>> + Send + 'a>>;
    fn close(&self, kind: SessionKind, url: &str);
}

struct TauriSessionOps<'a> {
    app: &'a tauri::AppHandle,
}

impl SessionOps for TauriSessionOps<'_> {
    fn open<'a>(
        &'a self,
        source: &'a MediaSource,
    ) -> Pin<Box<dyn Future<Output = Result<OpenSession, MediaDownloadError>> + Send + 'a>> {
        Box::pin(async move { open_session(self.app, source).await })
    }

    fn close(&self, kind: SessionKind, url: &str) {
        close_session_by_kind(self.app, kind, url);
    }
}

/// Re-opens the relay session when a segment/token failure says the current
/// session is dead, closing the old session first. Source 3 refreshes on
/// session/token failures; existing HLS sources only re-resolve once on 403.
struct SessionRecovery<'a> {
    ops: &'a dyn SessionOps,
    source: &'a MediaSource,
    kind: SessionKind,
    url: String,
    subtitle_url: Option<String>,
}

impl SessionRecovery<'_> {
    fn session_url(&self) -> &str {
        &self.url
    }

    fn subtitle_url(&self) -> Option<&str> {
        self.subtitle_url.as_deref()
    }
}

impl HlsRecovery for SessionRecovery<'_> {
    fn should_retry(&self, error: &MediaDownloadError) -> bool {
        match self.kind {
            SessionKind::Source3 => source3_recovery_retryable(error),
            SessionKind::Hhpanda | SessionKind::Stp => error.status == Some(403),
        }
    }

    fn recover<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<String, MediaDownloadError>> + Send + 'a>> {
        Box::pin(async move {
            self.ops.close(self.kind, &self.url);
            let refreshed = self.ops.open(self.source).await?;
            let (kind, url, subtitle_url) = match refreshed {
                OpenSession::Hhpanda { url, .. } => (SessionKind::Hhpanda, url, None),
                OpenSession::Stp { url, .. } => (SessionKind::Stp, url, None),
                OpenSession::Source3 { url, subtitle_url } => {
                    (SessionKind::Source3, url, subtitle_url)
                }
            };
            self.kind = kind;
            self.url = url.clone();
            self.subtitle_url = subtitle_url;
            log::info!("[media_download] relay session refreshed");
            Ok(url)
        })
    }
}

fn recovery_for_session<'a>(
    ops: &'a dyn SessionOps,
    source: &'a MediaSource,
    session: &OpenSession,
) -> Option<SessionRecovery<'a>> {
    match session {
        OpenSession::Hhpanda { url, resolved } if resolved.engine != "parts" => {
            Some(SessionRecovery {
                ops,
                source,
                kind: SessionKind::Hhpanda,
                url: url.clone(),
                subtitle_url: None,
            })
        }
        OpenSession::Stp { url, resolved } if resolved.engine == "kp" => Some(SessionRecovery {
            ops,
            source,
            kind: SessionKind::Stp,
            url: url.clone(),
            subtitle_url: None,
        }),
        OpenSession::Source3 { url, subtitle_url } => Some(SessionRecovery {
            ops,
            source,
            kind: SessionKind::Source3,
            url: url.clone(),
            subtitle_url: subtitle_url.clone(),
        }),
        _ => None,
    }
}

/// Opens the session, runs the engine with recovery, downloads the optional
/// Source 3 subtitle after the video, and always closes the latest session.
async fn run_download_flow(
    ops: &dyn SessionOps,
    source: &MediaSource,
    ctx: &mut DownloadCtx,
) -> Result<DownloadOutcome, MediaDownloadError> {
    let session = ops.open(source).await?;
    let mut recovery = recovery_for_session(ops, source, &session);
    let result = run_engine(
        ctx,
        &session,
        recovery
            .as_mut()
            .map(|hook| hook as &mut dyn HlsRecovery),
    )
    .await;
    let result = match result {
        Ok(outcome) => {
            let subtitle_url = recovery
                .as_ref()
                .and_then(|hook| hook.subtitle_url())
                .map(str::to_string);
            if let Some(subtitle_url) = subtitle_url {
                match download_subtitle_vtt(ctx, &subtitle_url, &outcome.path).await {
                    Ok(Some(_)) => log::info!("[media_download] source3 subtitle saved"),
                    Ok(None) => {}
                    Err(error) => {
                        log::warn!("[media_download] source3 subtitle skipped: {error}")
                    }
                }
            }
            Ok(outcome)
        }
        Err(error) => Err(error),
    };
    if let Some(hook) = recovery.as_ref() {
        ops.close(hook.kind, hook.session_url());
    } else {
        ops.close(session_kind(&session), session_url(&session));
    }
    result
}

fn resolve_source3_dest_base(
    show_title: Option<&str>,
    episode_id: &str,
) -> Result<String, MediaDownloadError> {
    let record = match crate::source_registry::source3_episode_lookup(episode_id) {
        Ok(record) => record,
        Err(crate::source_registry::LookupError::InvalidIdFormat) => {
            return Err(MediaDownloadError::media_unavailable(
                "invalid source3 episode id",
            ))
        }
        Err(crate::source_registry::LookupError::UnknownId) => {
            return Err(MediaDownloadError::media_unavailable(
                "source3 episode not in registry",
            ))
        }
        Err(crate::source_registry::LookupError::RegistryUnavailable) => {
            return Err(MediaDownloadError::media_unavailable(
                "source registry unavailable",
            ))
        }
    };
    let name = default_source3_file_base(show_title, &record.episode_key, &record.episode_label);
    let root = file_download::download_root().ok_or_else(|| {
        MediaDownloadError::new("invalid_path", "no download folder is registered")
    })?;
    Ok(root.join(name).to_string_lossy().into_owned())
}

async fn run_engine(
    ctx: &mut DownloadCtx,
    session: &OpenSession,
    recovery: Option<&mut dyn HlsRecovery>,
) -> Result<DownloadOutcome, MediaDownloadError> {
    let mut recovery = recovery;
    match session {
        OpenSession::Hhpanda { url, resolved } => {
            if resolved.engine == "parts" {
                download_parts(ctx, url, resolved.parts.len()).await
            } else {
                download_hls_with_recovery(ctx, url, recovery.take()).await
            }
        }
        OpenSession::Stp { url, resolved } => match resolved.engine.as_str() {
            "hx" => {
                let size = resolved.size.filter(|size| *size > 0).ok_or_else(|| {
                    MediaDownloadError::media_unavailable("the resolved video has no size")
                })?;
                download_hx(ctx, url, size, resolved.chunk_size).await
            }
            "kp" => download_hls_with_recovery(ctx, url, recovery.take()).await,
            other => Err(MediaDownloadError::unsupported(format!(
                "unsupported engine {other:?}"
            ))),
        },
        OpenSession::Source3 { url, .. } => {
            download_hls_with_recovery(ctx, url, recovery.take()).await
        }
    }
}

async fn execute_media(
    app: &tauri::AppHandle,
    download_id: String,
    dest_path: String,
    channel: &Channel<MediaDownloadProgress>,
    source: MediaSource,
    speed: DownloadSpeed,
) -> Result<MediaDownloadResult, MediaDownloadError> {
    let _active = try_acquire_active(&MEDIA_ACTIVE)?;
    let control = file_download::try_register(&download_id).ok_or_else(|| {
        MediaDownloadError::new(
            "already_in_progress",
            "a download with this id is already running",
        )
    })?;

    let outcome = async {
        let base_path = match &source {
            MediaSource::Source3 {
                episode_id,
                show_title,
            } if dest_path.trim().is_empty() => {
                let default_dest = resolve_source3_dest_base(show_title.as_deref(), episode_id)?;
                validate_dest_base(&default_dest)?
            }
            _ => validate_dest_base(&dest_path)?,
        };
        let throttle = MediaThrottle::new(speed, tokio_sleep_fn());
        let client = media_http_client()?;
        let channel_for_progress = channel.clone();
        let on_progress: Box<dyn FnMut(MediaDownloadProgress) + Send> =
            Box::new(move |event| {
                let _ = channel_for_progress.send(event);
            });

        let mut ctx = DownloadCtx::new(
            download_id.clone(),
            base_path,
            std::sync::Arc::clone(&control),
            throttle,
            client,
            on_progress,
        );
        let ops = TauriSessionOps { app };
        run_download_flow(&ops, &source, &mut ctx).await
    }
    .await;

    file_download::unregister(&download_id);
    outcome.map(|outcome| MediaDownloadResult {
        path: outcome.path.to_string_lossy().into_owned(),
        size: outcome.size,
        resumed: false,
    })
}

fn log_command_failure(label: &str, speed: DownloadSpeed, error: &MediaDownloadError) {
    let detail = crate::log_redaction::redact_text(&error.detail);
    log::warn!(
        "[media_download] {label} download failed: code={} speed={} detail={detail}",
        error.code,
        speed.as_str()
    );
}

#[tauri::command]
pub async fn video_source_1_download_media(
    app: tauri::AppHandle,
    request: HhpandaDownloadRequest,
    on_progress: Channel<MediaDownloadProgress>,
) -> Result<MediaDownloadResult, String> {
    let speed = request.speed;
    let result = execute_media(
        &app,
        request.download_id,
        request.dest_path,
        &on_progress,
        MediaSource::Hhpanda {
            candidates: request.candidates,
        },
        speed,
    )
    .await;
    result.map_err(|error| {
        log_command_failure("hhpanda", speed, &error);
        error.to_wire()
    })
}

#[tauri::command]
pub async fn video_source_2_download_media(
    app: tauri::AppHandle,
    request: StpDownloadRequest,
    on_progress: Channel<MediaDownloadProgress>,
) -> Result<MediaDownloadResult, String> {
    let speed = request.speed;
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
        speed,
    )
    .await;
    result.map_err(|error| {
        log_command_failure("video-source-2", speed, &error);
        error.to_wire()
    })
}

#[tauri::command]
pub async fn video_source_3_download_media(
    app: tauri::AppHandle,
    request: Source3DownloadRequest,
    on_progress: Channel<MediaDownloadProgress>,
) -> Result<MediaDownloadResult, String> {
    let speed = request.speed;
    let result = execute_media(
        &app,
        request.download_id,
        request.dest_path,
        &on_progress,
        MediaSource::Source3 {
            episode_id: request.episode_id,
            show_title: request.show_title,
        },
        speed,
    )
    .await;
    result.map_err(|error| {
        log_command_failure("video-source-3", speed, &error);
        error.to_wire()
    })
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    static TEMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn new() -> Self {
            let n = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "drplay-lifecycle-test-{}-{}",
                std::process::id(),
                n
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn spawn_http_mock<F>(handler: F) -> (u16, Arc<Mutex<Vec<String>>>)
    where
        F: Fn(&str) -> (u16, Vec<u8>) + Send + Sync + 'static,
    {
        let server = tiny_http::Server::http("127.0.0.1:0").expect("mock bind");
        let port = server
            .server_addr()
            .to_ip()
            .expect("mock addr")
            .port();
        let hits = Arc::new(Mutex::new(Vec::new()));
        let thread_hits = Arc::clone(&hits);
        let handler = Arc::new(handler);
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                let path = request.url().to_string();
                thread_hits.lock().unwrap().push(path.clone());
                let (status, body) = handler(&path);
                let response =
                    tiny_http::Response::from_data(body).with_status_code(status);
                let _ = request.respond(response);
            }
        });
        (port, hits)
    }

    struct FakeOps {
        sessions: Mutex<VecDeque<OpenSession>>,
        events: Arc<Mutex<Vec<String>>>,
        hits: Arc<Mutex<Vec<String>>>,
    }

    impl SessionOps for FakeOps {
        fn open<'a>(
            &'a self,
            _source: &'a MediaSource,
        ) -> Pin<Box<dyn Future<Output = Result<OpenSession, MediaDownloadError>> + Send + 'a>>
        {
            Box::pin(async move {
                let next = self
                    .sessions
                    .lock()
                    .unwrap()
                    .pop_front()
                    .ok_or_else(|| MediaDownloadError::media_unavailable("no fake session"))?;
                self.events
                    .lock()
                    .unwrap()
                    .push(format!("open:{}", session_url(&next)));
                Ok(next)
            })
        }

        fn close(&self, kind: SessionKind, url: &str) {
            let hits = self.hits.lock().unwrap().len();
            self.events
                .lock()
                .unwrap()
                .push(format!("close:{kind:?}:{url}:hits={hits}"));
        }
    }

    #[tokio::test]
    async fn source3_flow_recovers_closes_each_session_and_fetches_subtitle_after_video() {
        let playlist = "#EXTM3U\n#EXTINF:2.0,\nseg/0\n#EXTINF:2.0,\nseg/1\n#EXT-X-ENDLIST\n";
        let vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n".as_bytes().to_vec();
        let vtt_handler = vtt.clone();
        let (port, hits) = spawn_http_mock(move |path| match path {
            "/old/entry.m3u8" | "/new/entry.m3u8" => {
                (200, playlist.as_bytes().to_vec())
            }
            "/old/seg/0" => (200, b"AAA".to_vec()),
            "/old/seg/1" => (404, b"expired".to_vec()),
            "/new/seg/0" => (200, b"SHOULD-NOT-REFETCH".to_vec()),
            "/new/seg/1" => (200, b"BBB".to_vec()),
            "/subtitle.vtt" => (200, vtt_handler.clone()),
            _ => (404, b"missing".to_vec()),
        });

        let dir = TempDir::new();
        let download_id = format!("lifecycle-{}", std::process::id());
        let control = crate::file_download::try_register(&download_id).expect("register");
        let events = Arc::new(Mutex::new(Vec::new()));
        let base = format!("http://127.0.0.1:{port}");
        let ops = FakeOps {
            sessions: Mutex::new(VecDeque::from([
                OpenSession::Source3 {
                    url: format!("{base}/old/entry.m3u8"),
                    subtitle_url: Some(format!("{base}/subtitle.vtt")),
                },
                OpenSession::Source3 {
                    url: format!("{base}/new/entry.m3u8"),
                    subtitle_url: Some(format!("{base}/subtitle.vtt")),
                },
            ])),
            events: Arc::clone(&events),
            hits: Arc::clone(&hits),
        };
        let source = MediaSource::Source3 {
            episode_id: "ve3_1234567890abcdef12345678".to_string(),
            show_title: None,
        };
        let throttle =
            super::super::throttle::MediaThrottle::new(
                DownloadSpeed::Fast,
                super::super::throttle::tokio_sleep_fn(),
            );
        let client = super::super::engine::media_http_client().expect("client");
        let mut ctx = DownloadCtx::new(
            download_id.clone(),
            dir.0.join("Episode"),
            control,
            throttle,
            client,
            Box::new(|_| {}),
        );

        let outcome = run_download_flow(&ops, &source, &mut ctx)
            .await
            .expect("flow succeeds after recovery");

        assert_eq!(outcome.path, dir.0.join("Episode.ts"));
        assert_eq!(std::fs::read(&outcome.path).unwrap(), b"AAABBB");
        assert_eq!(std::fs::read(dir.0.join("Episode.vtt")).unwrap(), vtt);

        let events = events.lock().unwrap().clone();
        assert_eq!(events.len(), 4, "open, close old, open new, close new: {events:?}");
        assert!(events[0].starts_with("open:") && events[0].ends_with("/old/entry.m3u8"));
        assert!(events[1].starts_with("close:Source3:") && events[1].contains("/old/entry.m3u8"));
        assert!(events[2].starts_with("open:") && events[2].ends_with("/new/entry.m3u8"));
        assert!(events[3].starts_with("close:Source3:") && events[3].contains("/new/entry.m3u8"));

        let hits = hits.lock().unwrap().clone();
        let final_hits: usize = events[3]
            .rsplit("hits=")
            .next()
            .and_then(|value| value.parse().ok())
            .expect("final close hit count");
        assert_eq!(
            final_hits,
            hits.len(),
            "final close must happen after the subtitle fetch: {hits:?}"
        );
        let subtitle_pos = hits
            .iter()
            .position(|path| path == "/subtitle.vtt")
            .expect("subtitle fetched");
        assert!(
            hits[..subtitle_pos]
                .iter()
                .any(|path| path == "/new/seg/1"),
            "video segment must finish before subtitle fetch: {hits:?}"
        );
        assert_eq!(
            hits.iter().filter(|path| path.as_str() == "/new/seg/0").count(),
            0,
            "recovery must resume at the failed segment, not restart: {hits:?}"
        );
        assert_eq!(
            hits.iter().filter(|path| path.as_str() == "/old/seg/1").count(),
            1
        );
        assert_eq!(
            hits.iter().filter(|path| path.as_str() == "/new/seg/1").count(),
            1
        );

        crate::file_download::unregister(&download_id);
    }
}
