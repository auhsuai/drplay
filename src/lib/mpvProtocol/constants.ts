/**
 * mpv/Tauri IPC wire contract constants + shared engine tuning constants.
 * String values are fixed by the Rust side (src-tauri/src/mpv/mod.rs,
 * stream_proxy/mod.rs); see mpvProtocol/index.ts for the protocol overview.
 */

export const TAURI_COMMANDS = {
  mpvSpawn: "mpv_spawn",
  mpvEngineStatus: "mpv_engine_status",
  mpvCommand: "mpv_command",
  mpvShutdown: "mpv_shutdown",
  mpvGetProperty: "mpv_get_property",
  streamProxyStart: "stream_proxy_start",
} as const;

export const TAURI_EVENTS = {
  property: "mpv-property",
  event: "mpv-event",
  streamProxyError: "stream-proxy-error",
} as const;

export const MPV_PROPERTIES = {
  timePos: "time-pos",
  duration: "duration",
  pause: "pause",
  pausedForCache: "paused-for-cache",
  /** Current file/stream URL (proxy URL for DrPlay streams): read-only snapshot. */
  path: "path",
  volume: "volume",
  mute: "mute",
  /** True when mpv is idle with no file loaded. */
  idleActive: "idle-active",
  cacheState: "demuxer-cache-state",
  /** Whether mpv's video output is configured right now (mpv manual:
   *  "vo-configured"). False while no VO is live — e.g. after an audio-only
   *  load tore it down — even though time-pos keeps advancing. There is no
   *  mpv property named "video-out": do not use that name here. */
  voConfigured: "vo-configured",
  /** mpv manual: array of tracks with `type` and `selected`; used to tell an
   *  audio-only file with a video extension from a real video with no VO. */
  trackList: "track-list",
  /** Current video output driver name, or null when no VO is active. */
  currentVo: "current-vo",
  /** Current audio output driver name, or null while no AO is active. */
  currentAo: "current-ao",
  /** Observed audio device list (array of `{ name, description }`). */
  audioDeviceList: "audio-device-list",
  /** Selected audio device name (`ok.wasapi/{guid}`) or the special `auto`. */
  audioDevice: "audio-device",
  /** mpv boolean: true while a seek/resync is in progress (mpv manual). Drives
   *  the seek-ack completion edge so keyframe landings outside ±1s still ack. */
  seeking: "seeking",
} as const;

export const MPV_EVENTS = {
  fileLoaded: "file-loaded",
  /**
   * mpv's own event name for MPV_EVENT_PLAYBACK_RESTART (client.h:21): "There
   * was a discontinuity of some sort (like a seek), and playback was
   * reinitialized. Usually happens on start of playback and after seeking."
   * It fires once mpv's output chain is READY — the only proof the frontend
   * gets that playback actually started. Both engines deliver the same
   * verbatim name (the legacy IPC forwards it, the native engine maps the
   * event id to mpv's own name).
   */
  playbackRestart: "playback-restart",
  endFile: "end-file",
  ipcClosed: "ipc-closed",
} as const;

export const MPV_END_FILE_REASONS = {
  eof: "eof",
  error: "error",
} as const;

export const MPV_COMMANDS = {
  loadfile: "loadfile",
  replace: "replace",
  seek: "seek",
  absolute: "absolute",
  setProperty: "set_property",
} as const;

export const MPV_PROPERTY_ARGS = {
  volume: "volume",
  pause: "pause",
  video: "video",
  audioDevice: "audio-device",
} as const;

export const MPV_AUDIO_DEVICE = { auto: "auto" } as const;

/** mpv boolean properties parse string args like command-line values. */
export const MPV_BOOL = { yes: "yes", no: "no" } as const;

/**
 * Values for the `video` property, which is mpv's process-global video
 * on/off option (Phase B). NOT MPV_BOOL: verified against the shipped sidecar
 * (mpv v0.41.0) that `set_property video "yes"` is REJECTED with
 * `unsupported format for accessing property`, while `"auto"` and `"no"` are
 * both accepted and take effect before the next loadfile. An A/B run over a
 * real MKV: `video=no` -> 0 video decoders (audio-only, exactly the old
 * `--no-video` behavior), `video=auto` -> `vd: Opening decoder h264` +
 * `VO: gpu-next`.
 *
 * Why "auto", not "1": `video` is the runtime form of mpv's `--vid` option,
 * and since mpv 0.33.0 a numeric value is a STRICT track-ID selection — it
 * pins the video track to id 1 and can leave the player in a 'no video
 * track' state carried over from a previous audio-only load (the audio ->
 * video black-screen bug: the VO is never (re)created even though audio
 * plays). "auto" asks mpv to pick the default video track of THIS file on
 * every load, so an audio-only load cannot poison the next video load. The
 * same reset is what third-party libmpv embedders used to fix the identical
 * symptom ("preventing audio state from producing a black screen on the
 * next video"). Explicit per-track selection by the user (track menus) still
 * uses numeric `vid` values through mpvControl — this constant is only the
 * per-load on/off.
 */
export const MPV_VIDEO = { on: "auto", off: "no" } as const;

export const PROXY_ORIGIN = "http://127.0.0.1";
export const STREAM_PATH = "/stream/";
export const VOLUME_SCALE = 100;
export const THROTTLE_MS = 200;
/** Spinner display delay: pending -> shown (anti-flash threshold). */
export const SPINNER_DELAY_MS = 250;
/** Safety net: never spin longer than this without a settle signal. */
export const BUFFERING_TIMEOUT_MS = 8000;
/** Two time-pos ticks within this window = playback truly progressing. */
export const TICK_WINDOW_MS = 1000;
/** Seek ack (S1): a reported time-pos within this many seconds of the seek
 *  target counts as mpv acknowledging the seek — anything farther is a stale
 *  pre-seek value and must be dropped. */
export const SEEK_ACK_TOLERANCE_SECS = 1;
/** Seek ack failsafe (S1): stop filtering stale time-pos this long after a
 *  seek so a lost/failed seek command can never freeze the clock forever. */
export const SEEK_ACK_TIMEOUT_MS = 4000;
/** Watchdog poll backfill (mpv #13695): poll cadence + push-staleness threshold. */
export const WATCHDOG_INTERVAL_MS = 1000;
export const WATCHDOG_STALE_MS = 1200;

/**
 * Stall reconciler tuning (pinned-playhead self-heal).
 * - POLL: cadence of the truth query once the playhead looks pinned.
 * - RECONCILE: no playhead progress for this long → start polling; a healthy
 *   stream that is merely quiet never pays a query.
 * - RECOVER: pinned playhead (time-pos frozen AND cacheEnd not growing) held
 *   for this long → one recovery reload. Why 75s: it sits ABOVE mpv's
 *   `--network-timeout` (60s) so mpv's own error path gets the first chance
 *   to fail the stream on its own before the app intervenes.
 * - MAX_ATTEMPTS: recovery reloads per track before the error surfaces.
 */
export const STALL_POLL_INTERVAL_MS = 5_000;
export const STALL_RECONCILE_MS = 10_000;
export const STALL_RECOVER_MS = 75_000;
export const STALL_RECOVERY_MAX_ATTEMPTS = 2;
/** Load grace before the first recovery reload, for a playhead that never
 *  left the stream start (time-pos still ≈ 0 since the load began). While the
 *  playhead never moved, cacheEnd growth is the stream being DOWNLOADED, not
 *  playback: a wedged `loadfile replace` (H1, 2026-09-17 freeze report) keeps
 *  the demuxer fed with the clock frozen forever. Waiting bounds a slow-but-
 *  healthy first load without reloading it early, and still ends in a bounded
 *  recovery + error instead of a silent download. */
export const STALL_LOAD_GRACE_MS = 150_000;
/** Deadline for `file-loaded` after a `loadfile`: a wedged playback chain
 *  never emits it (no error either, pipe alive). Past this the engine
 *  restarts the mpv sidecar — the only proven cure — and loads the track
 *  once more. Well above a healthy slow load; far below "the app is dead". */
export const LOADFILE_DEADLINE_MS = 30_000;
/** Video-output watchdog (audio -> video black screen): how long after a
 *  video load begins to wait for `vo-configured` to turn true while the
 *  playhead is already advancing. Past this with audio flowing but no VO,
 *  the video output is treated as lost and retried once (see mpvAudio.ts).
 *  8s, not the 5s it used to be: a large file over a slow link needs that
 *  long to demux enough of the container for mpv to configure the VO, and a
 *  watchdog that reloads before then cures nothing — it restarts a load that
 *  was still coming up. This is the last-resort net, not the primary path:
 *  still far above a healthy VO (re)creation on the target machines, and far
 *  below the 30s load deadline, which owns loads that never start at all. */
export const VIDEO_OUTPUT_WATCHDOG_MS = 8_000;
/** Sidecar restarts per load before the failure surfaces (bounded budget). */
export const LOADFILE_RESTART_MAX_ATTEMPTS = 1;
/** Bound for one sidecar-restart IPC call (shutdown/spawn). Why: the Rust
 *  `mpv_shutdown` awaits the child's exit unbounded, and a hung reply would
 *  turn the cure into a second silent wedge — the exact failure class this
 *  deadline exists to end. */
export const LOADFILE_RESTART_TIMEOUT_MS = 10_000;
/** Bound for the UI-reload shutdown. Same rationale as the restart bound: the
 *  Rust shutdown awaits the engine teardown, and a hung reply must fail the
 *  refresh (retryable toast, page NOT reloaded) instead of blocking forever. */
export const RELOAD_SHUTDOWN_TIMEOUT_MS = 10_000;
/** Two observed positions within this delta are the same frozen playhead. */
export const STALL_EPSILON_SECS = 0.05;
/** Below this pinned position a recovery reload restarts from the top — a
 *  near-zero position carries no meaningful resume target. */
export const STALL_MIN_RESUME_SECS = 1;
/** Bound for one property query inside a reconcile round. Why: Tauri invokes
 *  have no AbortSignal (tauri-apps/tauri#8351) — without a bound, a hung IPC
 *  reply would wedge the round (and keep the in-flight guard locked) forever. */
export const STALL_QUERY_TIMEOUT_MS = 2_000;
/** Bound for the `stream_proxy_start` invoke (D8): the Rust side only binds
 *  localhost and mints a process-lifetime token — a healthy start is
 *  near-instant, so this is a conservative ceiling against a hung IPC reply
 *  holding the playback attempt open forever (not a measured budget). */
export const PROXY_START_TIMEOUT_MS = 10_000;
