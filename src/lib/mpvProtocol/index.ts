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

import { captureError } from "../../utils/errorLog";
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

export type MpvRange = { start: number; end: number };

/** Shared throttle-clock shape for the engine (one literal, no drift). */
export function freshThrottleClocks(): {
  lastTimeUpdate: { last: number };
  lastProgressEmit: { last: number };
} {
  return { lastTimeUpdate: { last: 0 }, lastProgressEmit: { last: 0 } };
}

/** Highest end among cache ranges; null when no range is known. */
export function maxRangeEnd(ranges: MpvRange[]): number | null {
  let max: number | null = null;
  for (const range of ranges) {
    if (max === null || range.end > max) max = range.end;
  }
  return max;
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

export function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Narrow one `stream-proxy-error` payload (R05: {fileId,status}); null when
 *  malformed. Status memory only — never a display channel. */
export function parseProxyError(
  payload: unknown,
): { fileId: string; status: number } | null {
  if (!isRecord(payload)) return null;
  const fileId = asString(payload["fileId"]);
  const status = asNumber(payload["status"]);
  if (fileId === null || status === null) return null;
  return { fileId, status };
}

const WARN_THROTTLE_MS = 30000;
let lastWarnAt = -Infinity;

export function warnThrottled(message: string): void {
  const now = Date.now();
  if (now - lastWarnAt < WARN_THROTTLE_MS) return;
  lastWarnAt = now;
  void captureError({ level: "warn", source: "mpvProtocol", message });
}
export function resetWarnThrottleForTest(): void {
  lastWarnAt = -Infinity;
}

export function truncateRaw(raw: unknown): string {
  const text = typeof raw === "string" ? raw : String(raw);
  return text.length > 40 ? `${text.slice(0, 40)}...` : text;
}

export function extractCacheRanges(data: unknown): MpvRange[] {
  if (!isRecord(data) || !Array.isArray(data["seekable-ranges"])) return [];
  const ranges: MpvRange[] = [];
  for (const entry of data["seekable-ranges"]) {
    if (!isRecord(entry)) continue;
    const start = asNumber(entry["start"]);
    const end = asNumber(entry["end"]);
    if (start === null || end === null) continue;
    ranges.push({ start, end });
  }
  return ranges;
}

export function toTimeRanges(ranges: MpvRange[]): TimeRanges {
  return {
    length: ranges.length,
    start: (offset: number) => ranges[offset]?.start ?? 0,
    end: (offset: number) => ranges[offset]?.end ?? 0,
  };
}

export type EndFileErrorKind = "format" | "network";

/**
 * Retryable proxy statuses besides 5xx (R04): 408 request timeout,
 * 429 rate limit, 499 = proxy-synthesized idle-abort of a stalled body.
 */
const PROXY_RETRYABLE_STATUSES: readonly number[] = [408, 429, 499];

/**
 * Classify an end-file error (R05 — proxy status is the PRIMARY source).
 * Why: mpv's `file_error` is only mpv_error_string() output — short strings
 * like "loading failed" / "unrecognized file format" / "something happened"
 * that carry no HTTP detail (R04 audit proved the old regex premise wrong).
 * The local stream proxy reports the real status via `stream-proxy-error`.
 *
 * Priority:
 * - `proxyStatus` present (the current stream's proxy error event):
 *   - 5xx, 408/429/499 or 403 → "network" (retryable, never marks broken);
 *     Why (F3): Drive reports quota/rate-limit as 403, so it must retry
 *     instead of being marked broken and auto-advanced;
 *   - any other 4xx → "format" (not found/gone: storm-guard semantics);
 *   - values outside 4xx/5xx are not proxy error statuses → fall through.
 * - no usable proxy status → weak fallback on mpv's raw string:
 *   - null/empty → "format" (100% parity with the pre-existing behavior);
 *   - HTTP 403 → "network" (same Drive quota reason as above);
 *   - HTTP 4xx / forbidden / not found → "format";
 *   - transport keywords (connection/reset/timeout/network/...) → "network";
 *   - anything else → "format" (safe default).
 */
export function classifyEndFileError(
  raw: string | null | undefined,
  proxyStatus?: number | null,
): EndFileErrorKind {
  if (typeof proxyStatus === "number") {
    if (proxyStatus >= 500 && proxyStatus < 600) return "network";
    if (proxyStatus === 403) return "network";
    if (PROXY_RETRYABLE_STATUSES.includes(proxyStatus)) return "network";
    if (proxyStatus >= 400 && proxyStatus < 500) return "format";
  }
  if (raw === null || raw === undefined || raw.trim() === "") return "format";
  if (/\bhttp error 403\b/i.test(raw)) return "network";
  if (/(http error 4\d\d|forbidden|not found)/i.test(raw)) return "format";
  if (
    /(connection|refus|reset|timed? ?out|timeout|network|unreachable|no route|broken pipe|i\/o error)/i.test(
      raw,
    )
  ) {
    return "network";
  }
  return "format";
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
