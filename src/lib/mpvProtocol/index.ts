/**
 * mpv/Tauri IPC protocol surface shared by the MpvAudioController (plan
 * 2026-09-11-mpv-engine, Task 3 file split — the engine class stays in
 * mpvAudio.ts). The string values are the Rust contract fixed by Tasks 1+2
 * (src-tauri/src/mpv/mod.rs, stream_proxy/mod.rs): commands `mpv_spawn` /
 * `mpv_command` / `mpv_shutdown` / `stream_proxy_start`, events
 * `mpv-property` {name,data} + `mpv-event` {event,reason,error}
 * (`error`/`file_error` from mpv; `ipc-closed` when the pipe ends) +
 * `stream-proxy-error` {fileId,status} (R04: the real status the local stream
 * proxy returned for a failing request; consumed by mpvAudio.ts as the
 * primary error-kind source — see classifyEndFileError).
 *
 * The implementation lives in this directory; this file only re-exports the
 * public surface so every existing import path keeps working.
 */

export {
  BUFFERING_TIMEOUT_MS,
  LOADFILE_DEADLINE_MS,
  LOADFILE_RESTART_MAX_ATTEMPTS,
  LOADFILE_RESTART_TIMEOUT_MS,
  MPV_AUDIO_DEVICE,
  MPV_BOOL,
  MPV_COMMANDS,
  MPV_END_FILE_REASONS,
  MPV_EVENTS,
  MPV_PROPERTIES,
  MPV_PROPERTY_ARGS,
  MPV_VIDEO,
  PROXY_ORIGIN,
  PROXY_START_TIMEOUT_MS,
  RELOAD_SHUTDOWN_TIMEOUT_MS,
  SEEK_ACK_TIMEOUT_MS,
  SEEK_ACK_TOLERANCE_SECS,
  SPINNER_DELAY_MS,
  STALL_EPSILON_SECS,
  STALL_LOAD_GRACE_MS,
  STALL_MIN_RESUME_SECS,
  STALL_POLL_INTERVAL_MS,
  STALL_QUERY_TIMEOUT_MS,
  STALL_RECONCILE_MS,
  STALL_RECOVER_MS,
  STALL_RECOVERY_MAX_ATTEMPTS,
  STREAM_PATH,
  TAURI_COMMANDS,
  TAURI_EVENTS,
  THROTTLE_MS,
  TICK_WINDOW_MS,
  VIDEO_OUTPUT_WATCHDOG_MS,
  VOLUME_SCALE,
  WATCHDOG_INTERVAL_MS,
  WATCHDOG_STALE_MS,
} from "./constants";
export {
  asBoolean,
  asNumber,
  asString,
  describeError,
  extractCacheRanges,
  isRecord,
  maxRangeEnd,
  parseProxyError,
  resetWarnThrottleForTest,
  toTimeRanges,
  truncateRaw,
  warnThrottled,
} from "./payload";
export type { MpvRange } from "./payload";
export type { EndFileErrorKind } from "./endFileError";
export { classifyEndFileError } from "./endFileError";
export {
  buildProxyStreamUrl,
  buildTelegramProxyStreamUrl,
  buildTelegramVirtualProxyStreamUrl,
  buildTrackProxyStreamUrl,
  serializeTelegramVirtualParts,
} from "./streamUrl";
export { freshThrottleClocks, withStallQueryTimeout } from "./ipcTiming";
export { dispatchMpvEvent, dispatchPropertyEvent } from "./eventDispatch";
export type { MpvEventCallbacks } from "./eventDispatch";
