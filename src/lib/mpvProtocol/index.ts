/**
 * mpv/Tauri IPC protocol constants + payload narrowing helpers shared by the
 * MpvAudioController (plan 2026-09-11-mpv-engine, Task 3 file split — the
 * engine class stays in mpvAudio.ts). The string values are the Rust
 * contract fixed by Tasks 1+2 (src-tauri/src/mpv/mod.rs, stream_proxy/mod.rs):
 * commands `mpv_spawn` / `mpv_command` / `mpv_shutdown` / `stream_proxy_start`,
 * events `mpv-property` {name,data} + `mpv-event` {event,reason,error}
 * (`error`/`file_error` from mpv; `ipc-closed` when the pipe ends) +
 * `stream-proxy-error` {fileId,status} (R04: the real status the local
 * stream proxy returned for a failing request; consumed by mpvAudio.ts as
 * the primary error-kind source — see classifyEndFileError).
 */

import { normalizeDriveResourceKey } from "../../utils/driveTypes";
import type { Track } from "../../types";
import {
  isTelegramTrack,
  parseTelegramTrackId,
  telegramStreamExtension,
} from "../../utils/telegram";
import {
  MPV_END_FILE_REASONS,
  MPV_EVENTS,
  MPV_PROPERTIES,
  PROXY_ORIGIN,
  STALL_QUERY_TIMEOUT_MS,
  STREAM_PATH,
} from "./constants";
import type { MpvRange } from "./payload";
import {
  asBoolean,
  asNumber,
  asString,
  extractCacheRanges,
  isRecord,
  truncateRaw,
  warnThrottled,
} from "./payload";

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

/** Shared throttle-clock shape for the engine (one literal, no drift). */
export function freshThrottleClocks(): {
  lastTimeUpdate: { last: number };
  lastProgressEmit: { last: number };
} {
  return { lastTimeUpdate: { last: 0 }, lastProgressEmit: { last: 0 } };
}

/** Single source of truth for a track's local stream-proxy URL.
 *
 * The path is `/stream/{capability}/{trackId}`: `capability` is the random
 * per-process segment `stream_proxy_start` returns. It must match the Rust
 * side's `stream_url` construction and is what authorizes the request — the
 * port alone is not a secret. */
export function buildProxyStreamUrl(
  trackId: string,
  port: number,
  capability: string,
  resourceKey?: string,
): string {
  const base = `${PROXY_ORIGIN}:${String(port)}${STREAM_PATH}${capability}/${trackId}`;
  const key = normalizeDriveResourceKey(resourceKey);
  return key === undefined
    ? base
    : `${base}?resourceKey=${encodeURIComponent(key)}`;
}

/** Telegram stream route: `/stream/{capability}/tg/{peerId}/{messageId}`. */
export function buildTelegramProxyStreamUrl(
  peerId: string,
  messageId: number,
  port: number,
  capability: string,
  originalName?: string,
): string {
  const base = `${PROXY_ORIGIN}:${String(port)}${STREAM_PATH}${capability}/tg/${peerId}/${String(messageId)}`;
  const ext = telegramStreamExtension(originalName);
  return ext === undefined ? base : `${base}?ext=${ext}`;
}

/** Source-aware local stream URL: Telegram uses the tg route, Drive keeps `/stream/{cap}/{id}`. */
export function buildTrackProxyStreamUrl(
  track: Pick<Track, "id" | "originalName" | "resourceKey" | "source">,
  port: number,
  capability: string,
): string {
  if (isTelegramTrack(track)) {
    const target = parseTelegramTrackId(track.id);
    if (target !== null) {
      return buildTelegramProxyStreamUrl(
        target.peerId,
        target.messageId,
        port,
        capability,
        track.originalName,
      );
    }
  }
  return buildProxyStreamUrl(track.id, port, capability, track.resourceKey);
}

/** Bound one promisified mpv IPC call to `timeoutMs` (default:
 *  STALL_QUERY_TIMEOUT_MS). The wrapped promise always gets a handler
 *  attached, so a late reply/rejection after the timeout fired is never an
 *  unhandled rejection. */
export function withStallQueryTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = STALL_QUERY_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`mpv IPC timeout (no reply within ${String(timeoutMs)}ms)`),
      );
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * State/effect callbacks the engine class implements for each decoded event.
 * mpvProtocol owns PARSING + dispatch decisions; the class owns state
 * mutation and AudioEventMap emission.
 */
export type MpvEventCallbacks = {
  onTimeUpdate: (time: number) => void;
  onDuration: (duration: number) => void;
  onPauseChange: (paused: boolean) => void;
  onBuffering: (isBuffering: boolean) => void;
  onCacheState: (ranges: MpvRange[]) => void;
  onFileLoaded: () => void;
  /**
   * mpv's playback chain is up (playback-restart). The engine uses it as the
   * single proof that playback started: it dismisses the startup loader and
   * arms the time-pos watchdog — nothing else may stand in for it.
   */
  onPlaybackRestart: () => void;
  onEndFile: (outcome: "eof" | "error", mpvError?: string | null) => void;
  onEngineClosed: (cause: string) => void;
  onMalformed: (detail: string) => void;
  /**
   * mpv's `vo-configured` push (observed since the video-output fix):
   * true once a video output is live for the current load. Optional:
   * consumers that do not care about video output leave it unset and the
   * dispatch drops the push (as it does for every other unknown property).
   */
  onVoConfigured?: (configured: boolean) => void;
  /** mpv's `current-vo` push: the live VO driver name, or null when no VO
   *  is active. Diagnostic only; optional like onVoConfigured. */
  onCurrentVo?: (currentVo: string | null) => void;
  /** mpv's `current-ao` push: the live AO driver name, or null while no audio
   *  output is active. Optional; drives explicit-device loss detection. */
  onCurrentAo?: (currentAo: string | null) => void;
  /** mpv's `audio-device-list` push narrowed to device names. Optional. */
  onAudioDeviceList?: (deviceNames: string[]) => void;
  /** mpv's `seeking` push: true while mpv is seeking/resyncing, false once the
   *  seek completed. Optional like onVoConfigured. */
  onSeeking?: (seeking: boolean) => void;
  /**
   * True only while a loaded playback chain expects a position. mpv reports
   * `time-pos` unavailable (null) before a file loads and after it unloads,
   * which is normal state; only a null on an active chain is an anomaly.
   * Optional: absent means "not expected" (silent).
   */
  isTimePosExpected?: () => boolean;
};

/** Parse one `mpv-property` payload and route it to the matching callback. */
export function dispatchPropertyEvent(
  payload: unknown,
  cb: MpvEventCallbacks,
): void {
  if (!isRecord(payload) || typeof payload["name"] !== "string") {
    cb.onMalformed("mpv-property payload malformed (skipped)");
    return;
  }
  const data = payload["data"];
  switch (payload["name"]) {
    case MPV_PROPERTIES.timePos: {
      const time = asNumber(data);
      if (time !== null) cb.onTimeUpdate(time);
      else if (cb.isTimePosExpected?.() === true)
        warnThrottled(`time-pos nil-drop: ${truncateRaw(data)}`);
      return;
    }
    case MPV_PROPERTIES.duration: {
      const dur = asNumber(data);
      if (dur !== null) cb.onDuration(dur);
      return;
    }
    case MPV_PROPERTIES.pause: {
      const paused = asBoolean(data);
      if (paused !== null) cb.onPauseChange(paused);
      return;
    }
    case MPV_PROPERTIES.pausedForCache: {
      const buffering = asBoolean(data);
      if (buffering !== null) cb.onBuffering(buffering);
      return;
    }
    case MPV_PROPERTIES.cacheState: {
      cb.onCacheState(extractCacheRanges(data));
      return;
    }
    case MPV_PROPERTIES.voConfigured: {
      // A nil value means "unavailable", not "false": the watchdog's
      // default state is already false, so a nil-drop cannot lose a true.
      const configured = asBoolean(data);
      if (configured !== null) cb.onVoConfigured?.(configured);
      else warnThrottled(`vo-configured nil-drop: ${truncateRaw(data)}`);
      return;
    }
    case MPV_PROPERTIES.currentVo: {
      // Null is a real value here: no VO active (diagnostic, not an error).
      // A non-string, non-null value is malformed and dropped silently.
      if (typeof data === "string" || data === null) {
        cb.onCurrentVo?.(data);
      }
      return;
    }
    case MPV_PROPERTIES.currentAo: {
      // Null is a real value here: no audio output active (idle/paused/AO loss).
      if (typeof data === "string" || data === null) {
        cb.onCurrentAo?.(data);
      }
      return;
    }
    case MPV_PROPERTIES.audioDeviceList: {
      if (!Array.isArray(data)) return;
      const names: string[] = [];
      for (const entry of data) {
        if (!isRecord(entry)) continue;
        const name = asString(entry["name"]);
        if (name !== null && name !== "") names.push(name);
      }
      cb.onAudioDeviceList?.(names);
      return;
    }
    case MPV_PROPERTIES.seeking: {
      // Boolean flag (mpv manual); a nil/malformed push is dropped like pause.
      const seeking = asBoolean(data);
      if (seeking !== null) cb.onSeeking?.(seeking);
      return;
    }
    default:
      return;
  }
}

/** Parse one `mpv-event` payload and route it to the matching callback. */
export function dispatchMpvEvent(
  payload: unknown,
  cb: MpvEventCallbacks,
): void {
  if (!isRecord(payload)) {
    cb.onMalformed("mpv-event payload malformed (skipped)");
    return;
  }
  const event = asString(payload["event"]);
  if (event === null) {
    cb.onMalformed("mpv-event name malformed (skipped)");
    return;
  }
  if (event === MPV_EVENTS.fileLoaded) {
    cb.onFileLoaded();
    return;
  }
  if (event === MPV_EVENTS.playbackRestart) {
    cb.onPlaybackRestart();
    return;
  }
  if (event === MPV_EVENTS.ipcClosed) {
    cb.onEngineClosed(asString(payload["reason"]) ?? "unknown");
    return;
  }
  if (event !== MPV_EVENTS.endFile) return;
  const reason = asString(payload["reason"]);
  if (reason === MPV_END_FILE_REASONS.eof) {
    cb.onEndFile("eof");
    return;
  }
  if (reason === MPV_END_FILE_REASONS.error) {
    cb.onEndFile("error", asString(payload["error"]));
  }
}
