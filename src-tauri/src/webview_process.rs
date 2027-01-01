//! WebView2 `ProcessFailed` recovery for the `main` webview (Windows only).
//!
//! The WebView2 renderer can die (e.g. OOM during long playback). WebView2
//! then shows its error page ("This page is having a problem") and stays
//! there unless the host reloads. The handler logs the failure details (no
//! URL/token/PII) and reloads the main webview after a renderer process exit,
//! bounded by a rolling-window limiter so a repeating crash cannot become an
//! endless reload loop.

use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tauri::Manager;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
    COREWEBVIEW2_PROCESS_FAILED_REASON, COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED,
    COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED,
    COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY,
    COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED,
    COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED,
    COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED,
    COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE, ICoreWebView2,
    ICoreWebView2ProcessFailedEventArgs, ICoreWebView2ProcessFailedEventArgs2,
};
use webview2_com::ProcessFailedEventHandler;
use windows::Win32::System::Com::CoTaskMemFree;
use windows_core::{Interface, PWSTR};

/// At most this many automatic reloads per rolling [`RELOAD_WINDOW`]; after
/// that the handler only logs (a repeating crash means reload does not help).
const RELOAD_LIMIT: usize = 3;
/// Ten minutes: a transient crash is recovered within seconds, while a
/// persistent one exhausts the budget and stops hammering the webview.
const RELOAD_WINDOW: Duration = Duration::from_secs(10 * 60);

/// Process failure kind as the recovery policy sees it (no COM types, so the
/// decision is unit-testable).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FailureKind {
    BrowserProcessExited,
    RenderProcessExited,
    RenderProcessUnresponsive,
    Other,
}

/// What the handler should do for one failure event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RecoveryAction {
    Reload,
    LogOnly,
}

/// Rolling-window limiter for automatic reloads.
pub(crate) struct ReloadGuard {
    limit: usize,
    window: Duration,
    reloads: Vec<Instant>,
}

impl ReloadGuard {
    pub(crate) fn new(limit: usize, window: Duration) -> Self {
        Self {
            limit,
            window,
            reloads: Vec::new(),
        }
    }

    /// Decides whether a failure at `now` should reload the webview.
    ///
    /// Only a renderer-process exit is recoverable by `Reload`; every other
    /// kind is log-only (the browser process exiting kills the webview, and
    /// an unresponsive renderer can be transient). A reload counts against
    /// the rolling window until it expires.
    pub(crate) fn decide(&mut self, kind: FailureKind, now: Instant) -> RecoveryAction {
        self.reloads
            .retain(|earlier| now.saturating_duration_since(*earlier) < self.window);
        if kind != FailureKind::RenderProcessExited {
            return RecoveryAction::LogOnly;
        }
        if self.reloads.len() >= self.limit {
            return RecoveryAction::LogOnly;
        }
        self.reloads.push(now);
        RecoveryAction::Reload
    }
}

const MAIN_WINDOW_LABEL: &str = "main";

/// Shared rolling-window guard for the single `main` webview.
static RELOAD_GUARD: LazyLock<Mutex<ReloadGuard>> =
    LazyLock::new(|| Mutex::new(ReloadGuard::new(RELOAD_LIMIT, RELOAD_WINDOW)));

/// Registration state for the `main` webview; a second `install` call is a
/// no-op (in flight or already installed).
#[derive(Clone, Copy)]
enum InstallState {
    Missing,
    Installing,
    Installed(i64),
}

static INSTALL_STATE: Mutex<InstallState> = Mutex::new(InstallState::Missing);

fn install_state() -> MutexGuard<'static, InstallState> {
    INSTALL_STATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn reload_guard() -> MutexGuard<'static, ReloadGuard> {
    RELOAD_GUARD
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn reset_install() {
    *install_state() = InstallState::Missing;
}

/// Register the `ProcessFailed` handler on the `main` WebView2.
///
/// Called once from `setup` on the UI thread, after the main window exists.
/// Any failure (webview missing, COM error, cast error, add failed) is logged
/// and leaves the app running unchanged, without the recovery handler.
pub(crate) fn install(app: &tauri::AppHandle) {
    {
        let mut state = install_state();
        match *state {
            InstallState::Installing => return,
            InstallState::Installed(token) => {
                log::debug!("[process] ProcessFailed handler already installed (token={token})");
                return;
            }
            InstallState::Missing => *state = InstallState::Installing,
        }
    }
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        reset_install();
        log::warn!("[process] main WebView not found; ProcessFailed recovery disabled");
        return;
    };
    let dispatched = window.as_ref().with_webview(move |platform| {
        let controller = platform.controller();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(core) => core,
            Err(core_error) => {
                reset_install();
                log::warn!(
                    "[process] CoreWebView2() failed: {core_error}; ProcessFailed recovery disabled"
                );
                return;
            }
        };
        let handler = ProcessFailedEventHandler::create(Box::new(
            |sender: Option<ICoreWebView2>,
             args: Option<ICoreWebView2ProcessFailedEventArgs>| {
                if let Some(args) = args {
                    handle_process_failed(sender.as_ref(), &args);
                }
                Ok(())
            },
        ));
        let mut token = 0i64;
        match unsafe { core.add_ProcessFailed(&handler, &mut token) } {
            Ok(()) => {
                *install_state() = InstallState::Installed(token);
                log::info!("[process] ProcessFailed handler installed for main");
            }
            Err(add_error) => {
                reset_install();
                log::warn!(
                    "[process] add_ProcessFailed failed: {add_error}; ProcessFailed recovery disabled"
                );
            }
        }
    });
    if let Err(dispatch_error) = dispatched {
        reset_install();
        log::warn!(
            "[process] cannot dispatch ProcessFailed registration: {dispatch_error}; recovery disabled"
        );
    }
}

fn map_kind(raw_kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> FailureKind {
    match raw_kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => {
            FailureKind::BrowserProcessExited
        }
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => {
            FailureKind::RenderProcessExited
        }
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => {
            FailureKind::RenderProcessUnresponsive
        }
        _ => FailureKind::Other,
    }
}

fn reason_name(reason: COREWEBVIEW2_PROCESS_FAILED_REASON) -> &'static str {
    match reason {
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED => "unexpected",
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => "unresponsive",
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "terminated",
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => "crashed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "launch_failed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "out_of_memory",
        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "profile_deleted",
        _ => "unknown",
    }
}

/// Reads the optional `ICoreWebView2ProcessFailedEventArgs2` details: reason,
/// exit code and process description (utility processes only). Any read
/// failure is logged and yields a fallback value.
fn failure_details(
    args: &ICoreWebView2ProcessFailedEventArgs,
) -> (String, Option<i32>, String) {
    let mut reason = String::from("unknown");
    let mut exit_code = None;
    let mut process = String::new();
    match args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
        Ok(args2) => {
            let mut raw_reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
            match unsafe { args2.Reason(&mut raw_reason) } {
                Ok(()) => reason = reason_name(raw_reason).to_string(),
                Err(reason_error) => {
                    log::warn!("[process] ProcessFailed.Reason() failed: {reason_error}");
                }
            }
            let mut code = 0i32;
            match unsafe { args2.ExitCode(&mut code) } {
                Ok(()) => exit_code = Some(code),
                Err(exit_error) => {
                    log::warn!("[process] ProcessFailed.ExitCode() failed: {exit_error}");
                }
            }
            let mut description = PWSTR::null();
            match unsafe { args2.ProcessDescription(&mut description) } {
                Ok(()) => {
                    if !description.is_null() {
                        // SAFETY: COM returns a NUL-terminated CoTaskMem string
                        // when non-null; copied before freeing.
                        process = unsafe { description.to_string() }
                            .unwrap_or_else(|decode_error| format!("<utf16: {decode_error}>"));
                        // SAFETY: `ProcessDescription` allocates with
                        // CoTaskMemAlloc; free the same pointer exactly once.
                        unsafe {
                            CoTaskMemFree(Some(description.0 as *const core::ffi::c_void))
                        };
                    }
                }
                Err(description_error) => {
                    log::warn!(
                        "[process] ProcessFailed.ProcessDescription() failed: {description_error}"
                    );
                }
            }
        }
        Err(cast_error) => {
            log::warn!(
                "[process] cast to ICoreWebView2ProcessFailedEventArgs2 failed: {cast_error}"
            );
        }
    }
    (reason, exit_code, process)
}

fn handle_process_failed(
    sender: Option<&ICoreWebView2>,
    args: &ICoreWebView2ProcessFailedEventArgs,
) {
    let mut raw_kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
    if let Err(kind_error) = unsafe { args.ProcessFailedKind(&mut raw_kind) } {
        log::warn!("[process] ProcessFailed.ProcessFailedKind() failed: {kind_error}");
        return;
    }
    let kind = map_kind(raw_kind);
    let (reason, exit_code, process) = failure_details(args);
    let action = reload_guard().decide(kind, Instant::now());
    let exit_code_text = exit_code
        .map(|code| code.to_string())
        .unwrap_or_else(|| "n/a".to_string());
    let process_text = if process.is_empty() { "n/a" } else { &process };
    let is_fatal_kind = matches!(
        kind,
        FailureKind::BrowserProcessExited | FailureKind::RenderProcessExited
    );
    if is_fatal_kind {
        log::error!(
            "[process] main webview process failed: kind={kind:?} reason={reason} exitCode={exit_code_text} process={process_text} action={action:?}"
        );
    } else {
        log::warn!(
            "[process] main webview process failed: kind={kind:?} reason={reason} exitCode={exit_code_text} process={process_text} action={action:?}"
        );
    }
    match action {
        RecoveryAction::Reload => {
            let Some(sender) = sender else {
                log::warn!("[process] cannot reload main webview: event sender unavailable");
                return;
            };
            if let Err(reload_error) = unsafe { sender.Reload() } {
                log::error!("[process] Reload() after renderer exit failed: {reload_error}");
            } else {
                log::info!("[process] reloaded main webview after renderer exit");
            }
        }
        RecoveryAction::LogOnly => {
            if kind == FailureKind::RenderProcessExited {
                log::error!(
                    "[process] auto-reload suppressed: {RELOAD_LIMIT} reload(s) already used within {RELOAD_WINDOW:?}"
                );
            } else if kind == FailureKind::BrowserProcessExited {
                log::error!("[process] browser process exited; not reloading (webview is gone)");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guard() -> ReloadGuard {
        ReloadGuard::new(RELOAD_LIMIT, RELOAD_WINDOW)
    }

    #[test]
    fn first_renderer_exit_allows_reload() {
        let mut g = guard();
        let now = Instant::now();
        assert_eq!(
            g.decide(FailureKind::RenderProcessExited, now),
            RecoveryAction::Reload
        );
    }

    #[test]
    fn within_window_under_limit_allows_reload() {
        let mut g = guard();
        let t0 = Instant::now();
        assert_eq!(
            g.decide(FailureKind::RenderProcessExited, t0),
            RecoveryAction::Reload
        );
        assert_eq!(
            g.decide(FailureKind::RenderProcessExited, t0 + Duration::from_secs(60)),
            RecoveryAction::Reload
        );
        assert_eq!(
            g.decide(FailureKind::RenderProcessExited, t0 + Duration::from_secs(120)),
            RecoveryAction::Reload
        );
    }

    #[test]
    fn over_limit_within_window_refuses_reload() {
        let mut g = guard();
        let t0 = Instant::now();
        for i in 0..RELOAD_LIMIT {
            assert_eq!(
                g.decide(
                    FailureKind::RenderProcessExited,
                    t0 + Duration::from_secs(i as u64)
                ),
                RecoveryAction::Reload
            );
        }
        assert_eq!(
            g.decide(
                FailureKind::RenderProcessExited,
                t0 + Duration::from_secs(RELOAD_LIMIT as u64)
            ),
            RecoveryAction::LogOnly
        );
    }

    #[test]
    fn window_expiry_resets_the_budget() {
        let mut g = guard();
        let t0 = Instant::now();
        for i in 0..RELOAD_LIMIT {
            assert_eq!(
                g.decide(
                    FailureKind::RenderProcessExited,
                    t0 + Duration::from_secs(i as u64)
                ),
                RecoveryAction::Reload
            );
        }
        // After the full window has passed since the earliest reload, the
        // budget is available again.
        let later = t0 + RELOAD_WINDOW + Duration::from_secs(1);
        assert_eq!(
            g.decide(FailureKind::RenderProcessExited, later),
            RecoveryAction::Reload
        );
    }

    #[test]
    fn browser_process_exit_never_reloads() {
        let mut g = guard();
        assert_eq!(
            g.decide(FailureKind::BrowserProcessExited, Instant::now()),
            RecoveryAction::LogOnly
        );
    }

    #[test]
    fn other_kinds_never_reload() {
        let mut g = guard();
        let t0 = Instant::now();
        assert_eq!(
            g.decide(FailureKind::RenderProcessUnresponsive, t0),
            RecoveryAction::LogOnly
        );
        assert_eq!(
            g.decide(FailureKind::Other, t0),
            RecoveryAction::LogOnly
        );
    }

    #[test]
    fn non_reload_kinds_do_not_consume_the_budget() {
        let mut g = guard();
        let t0 = Instant::now();
        for _ in 0..10 {
            assert_eq!(
                g.decide(FailureKind::RenderProcessUnresponsive, t0),
                RecoveryAction::LogOnly
            );
        }
        assert_eq!(
            g.decide(FailureKind::RenderProcessExited, t0),
            RecoveryAction::Reload
        );
    }
}
