//! Localhost stream proxy for mpv: mpv opens
//! `http://127.0.0.1:{port}/stream/{capability}/{fileId}` and this proxy
//! forwards the request to Google Drive `files/{id}?alt=media`, attaching the
//! Bearer access token, forwarding the client `Range` header and passing the
//! upstream status (206/Content-Range) back untouched.
//!
//! The proxy binds 127.0.0.1 on an ephemeral port, so it is reachable only
//! from the local machine, but the port is not a secret (it is logged). The
//! random per-process `capability` path segment is what authorizes a request:
//! without it the proxy answers 404. Tokens and the capability are never
//! logged (AGENTS.md Luật 4).
//!
//! Upstream redirects are NOT followed by reqwest (Policy::none): Google may
//! 302 to a different origin and clients strip `Authorization` on cross-origin
//! redirects, so each hop is followed manually with the header re-applied.

// `pub(crate)` so the mpv module's real-sidecar measurement harness
// (src/mpv/video_lifecycle.rs) can start the REAL proxy and drive a real mpv
// against it, instead of a second re-implementation of the same server.
mod hhpanda;
mod response;
pub(crate) mod server;
mod sieutamphim;
mod source3;
mod sports;
mod telegram;
mod timing;
mod types;
mod upstream;
mod virtual_file;

pub use hhpanda::HhpandaStreamHandle;
pub(crate) use hhpanda::HhpandaStreamHub;
pub(crate) use sieutamphim::SieutamphimStreamHub;
pub use sieutamphim::StpStreamHandle;
pub use source3::Source3StreamHandle;
pub(crate) use source3::Source3StreamHub;
pub use sports::SportsStreamHandle;
pub use sports::SportsStreamHealth;
pub(crate) use sports::{select_variant_uri, SportsStreamHub};

// The credential policy for one upstream hop is shared with the download
// transport (src/file_download.rs): both follow redirects manually, and both
// must send the Bearer token only to the origin the URL was configured with.
pub(crate) use types::TelegramStreamSource;
pub(crate) use upstream::{plan_redirect_hop, HopPlan};

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::json;
use tauri::Manager;
use tokio::sync::Mutex as AsyncMutex;

use crate::auth;

/// Production Drive API origin; tests inject a fixture server URL instead.
const DRIVE_BASE_URL: &str = "https://www.googleapis.com";
/// Deadline for the upstream to deliver response HEADERS. The body stream
/// itself is intentionally not time-limited: media streams run for minutes.
const UPSTREAM_HEADERS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// Deadline for a GAP between upstream body reads once headers have arrived
/// (including waiting for the first chunk). A media stream is expected to run
/// for minutes, but silence for this long means the network died mid-stream:
/// without this deadline the body feeder parks on `chunk()` forever, the
/// worker never returns to `recv()` and mpv never gets a read error to end
/// the file (incident 2026-09-13).
///
/// This is an idle-gap deadline, NOT a cache-window measurement, and the two
/// are related only indirectly. When upstream goes silent the abort should
/// land while the player's buffer is still playing, so mpv's reconnect with
/// `Range` barely misses audio; a hard network death also gets its verdict at
/// ~20s + headers timeout. It must also stay above Drive's normal short chunk
/// stalls, or healthy streams get cut. That used to be phrased as "20s sits
/// below the player's `--cache-secs=30` window", which was always the wrong
/// comparison and is now wrong numerically too (the window is 60s): at high
/// bitrates the real ceiling is `--demuxer-max-bytes` / bitrate, not
/// `--cache-secs`. A 40Mbps stream buffering ~256MiB holds ~53s and a 4K
/// ~100Mbps one ~21s, while a low-bitrate 1080p one is capped by cache-secs at
/// 60s, so the buffer behind the abort point ranges from ~21s to ~60s
/// depending on the file. That is precisely why this timeout is bounded on its
/// own merits rather than as a fraction of any cache setting.
const UPSTREAM_BODY_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
/// Deadline for one OS-vault call (reading the persisted refresh token, or
/// persisting a rotated one). The vault is local (Windows Credential Manager)
/// and answers in milliseconds, so a call still blocked after this means it
/// is wedged. Without this deadline a hung vault keeps `refresh_lock` held:
/// every proxy request then starves with no headers, no error, and no log —
/// mpv can only be recovered by restarting the app. Bounded here so `refresh`
/// fails fast and the proxy answers mpv with a proper 502.
const VAULT_CALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Source of Drive access tokens, injected so tests can run without real
/// credentials while production reuses the exact auth.rs/token_store.rs logic.
pub(crate) trait TokenSource: Send + Sync + 'static {
    /// Access token currently cached (may be stale); `None` means "never minted here".
    fn current(&self) -> Option<String>;
    /// Mint an access token. `force=true` skips the cached value (used after a
    /// 401 so a just-rejected token is never reused without a refresh).
    fn refresh(
        self: Arc<Self>,
        force: bool,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>>;
}

/// Production token source: reads the refresh token from the OS credential
/// vault via `token_store`, mints access tokens through the existing
/// `auth::refresh_google_token`, and caches the latest access token in memory
/// (the frontend keeps its own copy in localStorage; the proxy never sees it).
///
/// `refresh` is single-flight and stampede-proof: concurrent workers hitting
/// an expired token at the same moment serialize on `refresh_lock`, and a
/// `force=true` caller whose 401 predates a concurrent mint reuses that
/// freshly minted token instead of calling the token endpoint again.
struct DriveTokenSource {
    cached: Mutex<Option<String>>,
    refresh_lock: AsyncMutex<()>,
    /// Bumped after every successful mint (R04-6); a `force=true` caller
    /// compares it against the value observed at its 401 to reuse a token a
    /// concurrent worker minted while it waited for the lock.
    generation: AtomicU64,
    /// Deadline for one token-endpoint call; defaults to
    /// `UPSTREAM_HEADERS_TIMEOUT` and is shrunk by tests.
    refresh_timeout: std::time::Duration,
    /// Deadline for one OS-vault call; defaults to `VAULT_CALL_TIMEOUT` and
    /// is shrunk by tests.
    vault_read_timeout: std::time::Duration,
    /// Test seams (production: `None`): replace the OS-vault read and the
    /// token-endpoint call so tests run without the keyring or the network.
    vault_read: Option<VaultRead>,
    mint: Option<MintFn>,
}

/// One token-endpoint call, as the JSON payload `auth.rs` returns it.
type MintFuture = Pin<Box<dyn Future<Output = Result<serde_json::Value, String>> + Send>>;
/// Test seam for the token-endpoint call.
type MintFn = Arc<dyn Fn(String) -> MintFuture + Send + Sync>;
/// Test seam for the OS-vault read.
type VaultRead = Arc<dyn Fn() -> Result<Option<String>, String> + Send + Sync>;

impl Default for DriveTokenSource {
    fn default() -> Self {
        Self {
            cached: Mutex::new(None),
            refresh_lock: AsyncMutex::new(()),
            generation: AtomicU64::new(0),
            refresh_timeout: UPSTREAM_HEADERS_TIMEOUT,
            vault_read_timeout: VAULT_CALL_TIMEOUT,
            vault_read: None,
            mint: None,
        }
    }
}

impl DriveTokenSource {
    /// Drops the cached access token so the next request must mint a fresh one.
    /// Best-effort on a poisoned lock (never panic in a teardown path); the
    /// generation bump invalidates a `force=true` dedupe that observed the old state.
    pub(crate) fn clear_cached(&self) {
        if let Ok(mut guard) = self.cached.lock() {
            *guard = None;
        }
        // Bump AFTER dropping the token: a `force=true` caller that observed the
        // old generation and then finds a newer one aborts its dedupe, sees
        // `current() == None` and mints a fresh token instead of reusing the
        // pre-logout one.
        self.generation.fetch_add(1, Ordering::SeqCst);
    }
}

impl TokenSource for DriveTokenSource {
    fn current(&self) -> Option<String> {
        self.cached.lock().ok().and_then(|guard| guard.clone())
    }

    fn refresh(
        self: Arc<Self>,
        force: bool,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        Box::pin(async move {
            // Observation point for the 401 stampede: callers invoke
            // `refresh(true)` the moment they see a 401, so a generation read
            // here predates any mint this caller could be racing with.
            let observed = self.generation.load(Ordering::SeqCst);
            if !force {
                if let Some(token) = self.current() {
                    return Ok(token);
                }
            }
            let _guard = self.refresh_lock.lock().await;
            if !force {
                if let Some(token) = self.current() {
                    // Another worker refreshed while we waited for the lock.
                    return Ok(token);
                }
            } else if self.generation.load(Ordering::SeqCst) > observed {
                // Another worker minted and cached a token after this caller
                // observed its 401, so that 401 cannot have been caused by the
                // new token: reuse it instead of minting again. A token that
                // really was rejected still ends the request at the retry-once
                // 502 cap, so no rejection can loop here.
                if let Some(token) = self.current() {
                    return Ok(token);
                }
            }
            // The OS credential vault is blocking (Windows Credential
            // Manager), so it runs on a blocking thread like auth.rs does: a
            // stalled vault must not occupy an executor thread. It also runs
            // under `vault_read_timeout`: this task awaits the vault while
            // holding `refresh_lock`, so an unbounded read would serialize
            // every later refresh caller behind a wedged vault — no headers,
            // no error, no log reaches mpv (incident hardening).
            let stored = tokio::time::timeout(self.vault_read_timeout, async {
                match &self.vault_read {
                    Some(read) => {
                        let read = Arc::clone(read);
                        tauri::async_runtime::spawn_blocking(move || read()).await
                    }
                    None => {
                        tauri::async_runtime::spawn_blocking(crate::token_store::get_refresh_token)
                            .await
                    }
                }
            })
            .await
            .map_err(|_elapsed| {
                format!(
                    "token vault read timed out after {:?}",
                    self.vault_read_timeout
                )
            })?;
            let refresh_token = match stored {
                Ok(Ok(Some(token))) => token,
                Ok(Ok(None)) => return Err("not signed in: no refresh token stored".to_string()),
                Ok(Err(vault_error)) => return Err(vault_error),
                Err(join_error) => {
                    return Err(format!(
                        "reading the refresh token from the OS vault failed: {join_error}"
                    ))
                }
            };
            let minted: MintFuture = match &self.mint {
                Some(mint) => mint(refresh_token),
                None => Box::pin(auth::refresh_google_token(refresh_token)),
            };
            // Defense in depth: auth.rs already builds the refresh client with
            // a 12s timeout, so `minted` normally settles first; this outer
            // deadline bounds the `refresh_lock` hold even if that inner
            // timeout is ever removed or misconfigured.
            let payload = tokio::time::timeout(self.refresh_timeout, minted)
                .await
                .map_err(|_elapsed| {
                    format!("token refresh timed out after {:?}", self.refresh_timeout)
                })??;
            let access_token = payload["access_token"]
                .as_str()
                .ok_or_else(|| "token refresh response is missing access_token".to_string())?
                .to_string();
            // Google may rotate the refresh token; persist the rotation so the
            // next cold start keeps working. Failure is non-fatal (the old
            // token usually remains valid) but is logged. The vault write is
            // blocking too, so it also runs on a blocking thread.
            if let Some(rotated) = payload["refresh_token"].as_str() {
                let rotated = rotated.to_string();
                // Same deadline as the read: this blocking vault write runs
                // while `refresh_lock` is held too, so a wedged vault must not
                // hold the lock past the deadline. Persisting stays
                // best-effort — a timeout is logged and the mint still returns.
                let stored = tokio::time::timeout(
                    self.vault_read_timeout,
                    tauri::async_runtime::spawn_blocking(move || {
                        crate::token_store::set_refresh_token(rotated)
                    }),
                )
                .await;
                match stored {
                    Ok(Ok(Ok(()))) => {}
                    Ok(Ok(Err(store_error))) => {
                        log::warn!(
                            "[stream-proxy] failed to persist rotated refresh token: {store_error}"
                        );
                    }
                    Ok(Err(join_error)) => {
                        log::warn!("[stream-proxy] persisting the rotated refresh token failed: {join_error}");
                    }
                    Err(_elapsed) => {
                        log::warn!(
                            "[stream-proxy] persisting the rotated refresh token timed out after {:?}",
                            self.vault_read_timeout
                        );
                    }
                }
            }
            if let Ok(mut guard) = self.cached.lock() {
                *guard = Some(access_token.clone());
            }
            // Publish the mint before the lock is released, so a deduping
            // caller that reads a newer generation normally finds the token.
            // If the cached write above was skipped (poisoned mutex), such a
            // caller just mints again — same as no dedup, never a wrong token.
            self.generation.fetch_add(1, Ordering::SeqCst);
            Ok(access_token)
        })
    }
}

/// Lazily created / fetched state of the started proxy: its port plus the
/// random path capability every stream URL must carry. Both are minted once
/// per process and returned unchanged on every later call, so the player and
/// the chapter reader always agree on the same proxy.
struct StartedProxy {
    port: u16,
    capability: String,
    /// The exact token source the running server holds (as `Arc<dyn TokenSource>`),
    /// kept concrete so logout can drop its cached access token.
    tokens: Arc<DriveTokenSource>,
    /// HHPanda relay session hub shared with the running server.
    hhpanda: Arc<HhpandaStreamHub>,
    /// sieutamphim relay session hub shared with the running server.
    sieutamphim: Arc<SieutamphimStreamHub>,
    /// Video source 3 relay session hub shared with the running server.
    source3: Arc<Source3StreamHub>,
    /// Live sports relay session hub shared with the running server.
    sports: Arc<SportsStreamHub>,
}

/// Serialized shape of `stream_proxy_start`: the frontend needs the capability
/// to build stream URLs; the port alone is not enough.
#[derive(serde::Serialize)]
pub struct StreamProxyInfo {
    pub port: u16,
    pub capability: String,
}

type SharedProxy = Arc<Mutex<Option<StartedProxy>>>;

fn proxy_state(app: &tauri::AppHandle) -> SharedProxy {
    if let Some(existing) = app.try_state::<SharedProxy>() {
        return existing.inner().clone();
    }
    app.manage(Arc::new(Mutex::new(None::<StartedProxy>)));
    app.state::<SharedProxy>().inner().clone()
}

fn lock_state(
    state: &SharedProxy,
) -> Result<std::sync::MutexGuard<'_, Option<StartedProxy>>, String> {
    state
        .lock()
        .map_err(|_| "stream proxy state poisoned".to_string())
}

/// Bind the proxy on 127.0.0.1:0 and keep it running for the process lifetime.
/// Idempotent: once started, the same port AND capability are returned without
/// rebinding.
#[tauri::command]
pub async fn stream_proxy_start(app: tauri::AppHandle) -> Result<StreamProxyInfo, String> {
    let state = proxy_state(&app);
    let mut guard = lock_state(&state)?;
    if let Some(started) = guard.as_ref() {
        return Ok(StreamProxyInfo {
            port: started.port,
            capability: started.capability.clone(),
        });
    }
    // Path capability: a random, unguessable segment every stream URL carries.
    // Generated once per process (this branch runs once thanks to the guard
    // above) and deliberately NEVER logged — the log only names the port.
    let capability = uuid::Uuid::new_v4().simple().to_string();
    // One token source per started proxy. The concrete handle stays in
    // `StartedProxy`; the server receives a clone of the same Arc.
    let tokens = Arc::new(DriveTokenSource::default());
    use tauri::Emitter;
    let event_app = app.clone();
    let sink: server::ErrorSink = Arc::new(move |file_id, status| {
        let _ = event_app.emit(
            "stream-proxy-error",
            json!({ "fileId": file_id, "status": status }),
        );
    });
    let telegram = app
        .try_state::<crate::telegram::TelegramState>()
        .and_then(|state| state.stream_proxy_source());
    let hhpanda =
        HhpandaStreamHub::new().map_err(|error| crate::log_redaction::redact_text(&error))?;
    let sieutamphim =
        SieutamphimStreamHub::new().map_err(|error| crate::log_redaction::redact_text(&error))?;
    let source3 =
        Source3StreamHub::new().map_err(|error| crate::log_redaction::redact_text(&error))?;
    let sports =
        SportsStreamHub::new().map_err(|error| crate::log_redaction::redact_text(&error))?;
    let port = server::spawn_proxy_with_telegram_and_relays(
        sink,
        DRIVE_BASE_URL.to_string(),
        // Hand the server one clone as the trait object while keeping the
        // concrete Arc here: both point at the SAME instance, so the logout
        // command below clears exactly what the running server serves from.
        Arc::clone(&tokens) as Arc<dyn TokenSource>,
        UPSTREAM_HEADERS_TIMEOUT,
        UPSTREAM_BODY_IDLE_TIMEOUT,
        capability.clone(),
        telegram,
        Arc::clone(&hhpanda),
        Arc::clone(&sieutamphim),
        Arc::clone(&source3),
        Arc::clone(&sports),
    )
    .map_err(|error| crate::log_redaction::redact_text(&error))?;
    *guard = Some(StartedProxy {
        port,
        capability: capability.clone(),
        tokens,
        hhpanda,
        sieutamphim,
        source3,
        sports,
    });
    log::info!("[stream-proxy] started on 127.0.0.1:{port}");
    Ok(StreamProxyInfo { port, capability })
}

/// Drop the proxy's cached Drive access token (logout teardown).
///
/// No-op (Ok) when the proxy was never started: there is no server holding a
/// token, so logout must not fail on a machine that never played a stream.
#[tauri::command]
pub fn stream_proxy_clear_token(app: tauri::AppHandle) -> Result<(), String> {
    let state = proxy_state(&app);
    let guard = lock_state(&state)?;
    if let Some(started) = guard.as_ref() {
        started.tokens.clear_cached();
    }
    Ok(())
}

/// Resolves an HHPanda stream server-side (validated input only: post id,
/// episode, server variant, quality — never a raw URL from JS), registers a
/// relay session in the running proxy and returns the localhost handle for mpv.
#[tauri::command]
pub async fn video_source_1_open_stream(
    app: tauri::AppHandle,
    episode_id: String,
    quality: String,
) -> Result<HhpandaStreamHandle, String> {
    let Some(episode) = crate::source_registry::hhpanda_episode(&episode_id) else {
        return Err("invalid_input [episode_id] unknown episode id".to_string());
    };
    let resolved =
        crate::hhpanda::resolve_stream(&episode.post_id, &episode.ep, episode.sv, &quality)
            .await
            .map_err(|error| {
                log::warn!("[video-source-1] open_stream playback failed: {error}");
                crate::log_redaction::redact_text(&error.to_string())
            })?;
    let state = proxy_state(&app);
    let (port, capability, hub) = {
        let guard = lock_state(&state)?;
        let started = guard
            .as_ref()
            .ok_or_else(|| "stream proxy is not started".to_string())?;
        (
            started.port,
            started.capability.clone(),
            Arc::clone(&started.hhpanda),
        )
    };
    hub.open_stream(&resolved, port, &capability)
        .map_err(|error| crate::log_redaction::redact_text(&error))
}

/// Releases the relay session identified by a handle URL returned from
/// `video_source_1_open_stream`. Returns `true` when a session was removed.
#[tauri::command]
pub fn video_source_1_close_stream(app: tauri::AppHandle, url: String) -> Result<bool, String> {
    let Some(sid) = hhpanda_session_id_from_url(&url) else {
        return Ok(false);
    };
    let state = proxy_state(&app);
    let guard = lock_state(&state)?;
    let Some(started) = guard.as_ref() else {
        return Ok(false);
    };
    Ok(started.hhpanda.close_session(sid))
}

/// Opens a relay session for an already-resolved HHPanda payload, starting the
/// localhost proxy first when needed (idempotent). Used by the media
/// downloader, which resolves server-side without touching playback state.
pub(crate) async fn open_hhpanda_resolved_stream(
    app: &tauri::AppHandle,
    resolved: &crate::hhpanda::HhpandaResolveResult,
) -> Result<HhpandaStreamHandle, String> {
    stream_proxy_start(app.clone()).await?;
    let state = proxy_state(app);
    let (port, capability, hub) = {
        let guard = lock_state(&state)?;
        let started = guard
            .as_ref()
            .ok_or_else(|| "stream proxy is not started".to_string())?;
        (
            started.port,
            started.capability.clone(),
            Arc::clone(&started.hhpanda),
        )
    };
    hub.open_stream(resolved, port, &capability)
        .map_err(|error| crate::log_redaction::redact_text(&error))
}

/// Opens a relay session for an already-resolved sieutamphim payload, starting
/// the localhost proxy first when needed (idempotent).
pub(crate) async fn open_sieutamphim_resolved_stream(
    app: &tauri::AppHandle,
    resolved: &crate::sieutamphim::StpResolveResult,
) -> Result<StpStreamHandle, String> {
    stream_proxy_start(app.clone()).await?;
    let state = proxy_state(app);
    let (port, capability, hub) = {
        let guard = lock_state(&state)?;
        let started = guard
            .as_ref()
            .ok_or_else(|| "stream proxy is not started".to_string())?;
        (
            started.port,
            started.capability.clone(),
            Arc::clone(&started.sieutamphim),
        )
    };
    hub.open_stream(resolved, port, &capability)
        .await
        .map_err(|error| crate::log_redaction::redact_text(&error))
}

/// Opens a Video source 3 relay session for an already-resolved registry
/// record, starting the localhost proxy first when needed (idempotent). Used
/// by the media downloader, which resolves server-side without touching
/// playback state.
pub(crate) async fn open_source3_resolved_stream(
    app: &tauri::AppHandle,
    record: &crate::source_registry::Source3EpisodeRecord,
) -> Result<Source3StreamHandle, String> {
    stream_proxy_start(app.clone()).await?;
    let state = proxy_state(app);
    let (port, capability, hub) = {
        let guard = lock_state(&state)?;
        let started = guard
            .as_ref()
            .ok_or_else(|| "stream proxy is not started".to_string())?;
        (
            started.port,
            started.capability.clone(),
            Arc::clone(&started.source3),
        )
    };
    hub.open_stream(record, port, &capability)
        .await
        .map_err(|error| crate::log_redaction::redact_text(&error))
}

/// Extracts `{sid}` from `http://127.0.0.1:{port}/stream/{capability}/v1/{sid}/...`.
fn hhpanda_session_id_from_url(url: &str) -> Option<&str> {
    let (_, tail) = url.split_once("/v1/")?;
    let sid = tail.split('/').next()?;
    if sid.is_empty() {
        None
    } else {
        Some(sid)
    }
}

pub(crate) fn lookup_stp_show_for_open_stream(
    show_id: &str,
    ep: &str,
) -> Result<crate::source_registry::ShowRecord, String> {
    let show = match crate::sieutamphim::lookup_stp_show(show_id) {
        Ok(show) => show,
        Err(error) => {
            log::warn!("[video-source-2] open_stream rejected: {error}");
            return Err(error.to_string());
        }
    };
    if ep.trim().is_empty() {
        let error = "invalid_input [ep]: missing episode".to_string();
        log::warn!("[video-source-2] open_stream rejected: {error}");
        return Err(error);
    }
    Ok(show)
}

/// Resolves a sieutamphim stream server-side (validated input: slug, episode,
/// optional server/quality/base override — never a raw URL from JS), registers
/// a relay session in the running proxy and returns the localhost handle for
/// mpv. Works for both `hx` (virtual MP4) and `kp` (rewritten HLS).
#[tauri::command]
pub async fn video_source_2_open_stream(
    app: tauri::AppHandle,
    show_id: String,
    ep: String,
    server: Option<String>,
    quality: Option<String>,
) -> Result<StpStreamHandle, String> {
    let show = lookup_stp_show_for_open_stream(&show_id, &ep)?;
    let resolved = crate::sieutamphim::resolve_stream(
        &show.slug,
        &ep,
        server.as_deref(),
        quality.as_deref(),
        None,
    )
    .await
    .map_err(|error| {
        log::warn!("[video-source-2] open_stream playback failed: {error}");
        crate::log_redaction::redact_text(&error)
    })?;
    let state = proxy_state(&app);
    let (port, capability, hub) = {
        let guard = lock_state(&state)?;
        let started = guard
            .as_ref()
            .ok_or_else(|| "stream proxy is not started".to_string())?;
        (
            started.port,
            started.capability.clone(),
            Arc::clone(&started.sieutamphim),
        )
    };
    hub.open_stream(&resolved, port, &capability)
        .await
        .map_err(|error| {
            let clean = crate::log_redaction::redact_text(&error);
            log::warn!("[video-source-2] open_stream playback failed: {clean}");
            clean
        })
}

/// Releases the relay session identified by a handle URL returned from
/// `video_source_2_open_stream`. Idempotent: `true` when a session was removed.
#[tauri::command]
pub fn video_source_2_close_stream(app: tauri::AppHandle, url: String) -> Result<bool, String> {
    let Some(sid) = sieutamphim_session_id_from_url(&url) else {
        return Ok(false);
    };
    let state = proxy_state(&app);
    let guard = lock_state(&state)?;
    let Some(started) = guard.as_ref() else {
        return Ok(false);
    };
    Ok(started.sieutamphim.close_session(sid))
}

/// Extracts `{sid}` from `http://127.0.0.1:{port}/stream/{capability}/v2/{sid}/...`.
fn sieutamphim_session_id_from_url(url: &str) -> Option<&str> {
    let (_, tail) = url.split_once("/v2/")?;
    let sid = tail.split('/').next()?;
    if sid.is_empty() {
        None
    } else {
        Some(sid)
    }
}

pub(crate) fn lookup_source3_episode_for_open_stream(
    episode_id: &str,
) -> Result<crate::source_registry::Source3EpisodeRecord, String> {
    match crate::source_registry::source3_episode_lookup(episode_id) {
        Ok(record) => Ok(record),
        Err(crate::source_registry::LookupError::InvalidIdFormat) => {
            Err("invalid_id_format [episode_id] legacy or malformed episode id".to_string())
        }
        Err(crate::source_registry::LookupError::UnknownId) => {
            Err("unknown_episode_id [episode_id] episode not in registry".to_string())
        }
        Err(crate::source_registry::LookupError::RegistryUnavailable) => {
            Err("registry_unavailable [registry] registry unavailable".to_string())
        }
    }
}

/// Opens a Video source 3 relay session from a validated opaque `ve3_` id.
#[tauri::command]
pub async fn video_source_3_open_stream(
    app: tauri::AppHandle,
    episode_id: String,
) -> Result<Source3StreamHandle, String> {
    let record = lookup_source3_episode_for_open_stream(&episode_id)?;
    let state = proxy_state(&app);
    let (port, capability, hub) = {
        let guard = lock_state(&state)?;
        let started = guard
            .as_ref()
            .ok_or_else(|| "stream proxy is not started".to_string())?;
        (
            started.port,
            started.capability.clone(),
            Arc::clone(&started.source3),
        )
    };
    hub.open_stream(&record, port, &capability)
        .await
        .map_err(|error| {
            let clean = crate::log_redaction::redact_text(&error);
            log::warn!("[video-source-3] open_stream failed: {clean}");
            clean
        })
}

/// Releases a Video source 3 relay session identified by the handle URL.
#[tauri::command]
pub fn video_source_3_close_stream(app: tauri::AppHandle, url: String) -> Result<bool, String> {
    let Some(sid) = source3_session_id_from_url(&url) else {
        return Ok(false);
    };
    let state = proxy_state(&app);
    let guard = lock_state(&state)?;
    let Some(started) = guard.as_ref() else {
        return Ok(false);
    };
    Ok(started.source3.close_session(sid))
}

/// Opens a live sports relay session from a freshly resolved HLS target,
/// starting the localhost proxy first when needed (idempotent).
pub(crate) async fn open_sports_resolved_stream(
    app: &tauri::AppHandle,
    resolved: &crate::sports::ResolvedSportsPlan,
    match_id: &str,
    source_id: &str,
) -> Result<SportsStreamHandle, String> {
    stream_proxy_start(app.clone()).await?;
    let state = proxy_state(app);
    let (port, capability, hub) = {
        let guard = lock_state(&state)?;
        let started = guard
            .as_ref()
            .ok_or_else(|| "stream proxy is not started".to_string())?;
        (
            started.port,
            started.capability.clone(),
            Arc::clone(&started.sports),
        )
    };
    hub.open_stream(
        &resolved.url,
        resolved.referer.as_deref(),
        match_id,
        source_id,
        port,
        &capability,
    )
    .await
    .map_err(|error| {
        let clean = crate::log_redaction::redact_text(&error);
        log::warn!("[sports] open_stream relay failed: {clean}");
        clean
    })
}

/// Grace-closes a live sports relay session from its localhost handle URL.
/// Idempotent: false when the proxy is not started or the URL is not a sports
/// handle.
#[tauri::command]
pub fn sports_close_stream(app: tauri::AppHandle, url: String) -> Result<bool, String> {
    let Some(sid) = sports::session_id_from_url(&url) else {
        return Ok(false);
    };
    let state = proxy_state(&app);
    let guard = lock_state(&state)?;
    let Some(started) = guard.as_ref() else {
        return Ok(false);
    };
    Ok(started.sports.close_session(sid))
}

/// Relay health for a live sports session: active plus consecutive upstream
/// segment failures since the last successful segment. Never exposes upstream
/// URLs/referers.
#[tauri::command]
pub fn sports_stream_health(
    app: tauri::AppHandle,
    url: String,
) -> Result<SportsStreamHealth, String> {
    let Some(sid) = sports::session_id_from_url(&url) else {
        return Err("invalid_input [url] malformed sports stream url".to_string());
    };
    let state = proxy_state(&app);
    let guard = lock_state(&state)?;
    let Some(started) = guard.as_ref() else {
        return Ok(SportsStreamHealth {
            active: false,
            consecutive_failures: 0,
            live_latency_ms: None,
        });
    };
    Ok(started.sports.stream_health(sid, std::time::Instant::now()))
}

/// Extracts `{sid}` from `http://127.0.0.1:{port}/stream/{capability}/v3/{sid}/...`.
pub(crate) fn source3_session_id_from_url(url: &str) -> Option<&str> {
    let (_, tail) = url.split_once("/v3/")?;
    let sid = tail.split('/').next()?;
    if sid.is_empty() {
        None
    } else {
        Some(sid)
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod telegram_tests;

#[cfg(test)]
mod virtual_file_tests;

#[cfg(test)]
mod hhpanda_tests;

#[cfg(test)]
mod sieutamphim_tests;
#[cfg(test)]
mod source3_integration_tests;
#[cfg(test)]
mod source3_tests;
#[cfg(test)]
mod sports_tests;
