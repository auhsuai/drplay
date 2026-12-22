/**
 * Event dispatch: parse one `mpv-property` / `mpv-event` payload and route it
 * to the engine's state/effect callbacks.
 */

import { MPV_END_FILE_REASONS, MPV_EVENTS, MPV_PROPERTIES } from "./constants";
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
