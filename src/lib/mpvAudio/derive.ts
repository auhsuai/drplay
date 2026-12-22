/**
 * Pure derivations lifted out of `MpvAudioController` (plan 02, CP1). Every
 * function here is a function OF ITS ARGUMENTS: no field reads, no hidden
 * state, no side effects — the controller keeps the field ownership and only
 * calls in. Keeping them pure is what makes them safe to move; anything that
 * needs live engine state stays a controller method (see
 * `deadlineSuperseded`, deliberately NOT extracted: it must read
 * `playbackFinished` / `currentTrackId` / `loadRequestSeq` afresh on every
 * call, because a snapshot taken before the await re-introduces F8-1).
 */
import type { AudioEventIdentity, AudioEventMap } from "../audioNativeEvents";
import {
  asBoolean,
  asNumber,
  extractCacheRanges,
  isRecord,
  maxRangeEnd,
  SEEK_ACK_TOLERANCE_SECS,
  VOLUME_SCALE,
} from "../mpvProtocol";
import type { StallTruth } from "../mpvPlaybackMachines";
import type { ProxyErrorRecord } from "./types";

/** Identity attached to every emitted event (R2.1). `trackIdOverride`
 *  attributes an event to a load target the engine has not begun yet (a
 *  failed new load); such an event carries no attempt — no engine load
 *  identity exists for it. A missing current track yields `{}` so the event
 *  stays untagged and consumers keep legacy behavior. */
export function buildEventIdentity(
  currentTrackId: string | null,
  attemptSeq: number,
  trackIdOverride?: string,
): AudioEventIdentity {
  const trackId = trackIdOverride ?? currentTrackId;
  if (trackId === null) return {};
  return trackId === currentTrackId
    ? { trackId, attempt: attemptSeq }
    : { trackId };
}

/** Facade volume/mute -> the integer mpv's `volume` property takes. */
export function toMpvVolume(volume: number, muted: boolean): number {
  const mpvVolume = muted ? 0 : volume * VOLUME_SCALE;
  return Math.round(mpvVolume);
}

/** The proxy status usable for THIS stream only — a stale event (other
 *  fileId, previous stream) must never steer end-file classification. */
export function proxyStatusForStream(
  error: ProxyErrorRecord | null,
  currentTrackId: string | null,
): number | null {
  if (error === null || error.fileId !== currentTrackId) return null;
  return error.status;
}

/** Seek ack (S1): a report within tolerance of the seek target IS the ack —
 *  anything farther is a stale pre-seek value and must be dropped. */
export function isSeekAckReport(time: number, target: number): boolean {
  return Math.abs(time - target) <= SEEK_ACK_TOLERANCE_SECS;
}

/** Map one reconcile round's raw property replies onto `StallTruth`. */
export function parseStallTruth(
  timePosRaw: unknown,
  bufferingRaw: unknown,
  cacheRaw: unknown,
): StallTruth {
  return {
    timePos: asNumber(timePosRaw),
    buffering: asBoolean(bufferingRaw),
    cacheEnd: maxRangeEnd(extractCacheRanges(cacheRaw)),
  };
}

/** Margin kept below a known duration when a recovery reload resumes: mpv
 *  treats a seek onto the final frame as an end-of-file, which would turn a
 *  self-heal into "the track just ended". Half a second is inaudible and well
 *  outside any real playhead the user could have been watching. */
export const VIDEO_OUTPUT_RESUME_EDGE_SECS = 0.5;

/** Resume target for the video-output watchdog's retry reload: the playhead
 *  the user was actually watching, clamped inside the known duration.
 *  `null` means "no seek" — distinctly NOT `0`, which would seek to the top
 *  and lose the position the watchdog exists to preserve. A playhead at the
 *  start carries no resume target (and a non-finite one is not a position). */
export function videoOutputResumeTarget(
  playhead: number,
  duration: number,
): number | null {
  if (!Number.isFinite(playhead) || playhead <= 0) return null;
  // duration 0 = not known yet (mpv has not reported it): the playhead is the
  // only truth, and mpv itself clamps an over-long seek.
  if (duration <= 0) return playhead;
  const ceiling = duration - VIDEO_OUTPUT_RESUME_EDGE_SECS;
  // A duration shorter than the margin leaves no room to resume into — no
  // seek at all beats a seek to a frame that ends the track.
  if (ceiling <= 0) return null;
  return Math.min(playhead, ceiling);
}

/** Whether mpv's `track-list` proves a video track is selected. "unknown"
 *  (unreadable/malformed/empty list) is the safe fallback: the caller keeps
 *  treating the load as video so a broken IPC never hides a real black screen.
 *  A video entry with `selected: false` (vid=no) does not count as present. */
export type VideoTrackPresence = "present" | "absent" | "unknown";

export function classifyVideoTrackPresence(raw: unknown): VideoTrackPresence {
  if (!Array.isArray(raw)) return "unknown";
  let validTracks = 0;
  let hasSelectedVideo = false;
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const type = entry["type"];
    if (type !== "video" && type !== "audio" && type !== "sub") continue;
    validTracks += 1;
    // mpv always sends `selected` as a boolean; a malformed entry missing it
    // is treated as selected so the fallback stays on the video path.
    if (type === "video" && entry["selected"] !== false) {
      hasSelectedVideo = true;
    }
  }
  if (hasSelectedVideo) return "present";
  return validTracks > 0 ? "absent" : "unknown";
}

/** Tag every payload with the engine identity (R2.1). Spread keeps the
 *  event's own fields authoritative and tolerates `undefined` payloads. */
export function tagPayload<K extends keyof AudioEventMap>(
  identity: AudioEventIdentity,
  payload: AudioEventMap[K],
): AudioEventMap[K] {
  return {
    ...identity,
    ...(payload as object | undefined),
  } as AudioEventMap[K];
}

const AUDIO_DEVICE_AUTO = "auto";

export interface AudioDeviceFallbackInput {
  selectedDevice: string;
  alreadyHandled: boolean;
  /** Track loaded, playing, not paused and not finished. */
  active: boolean;
  /** mpv playback chain confirmed for this attempt (`playback-restart`). */
  chainReady: boolean;
  /** Latest observed audio-device-list names, or null when not yet known. */
  deviceNames: readonly string[] | null;
  currentAo: string | null;
  /** Current AO before the push being evaluated (for non-null -> null). */
  previousAo: string | null;
}

/** True only when an explicit device is demonstrably gone during active
 *  playback: the observed device list is non-empty and no longer contains it,
 *  or `current-ao` dropped from a live driver to null after the chain was up.
 *  Auto devices and paused/idle/pre-startup nulls never trigger. */
export function shouldFallbackExplicitAudioDevice(
  input: AudioDeviceFallbackInput,
): boolean {
  if (input.alreadyHandled) return false;
  const selected = input.selectedDevice.trim();
  if (selected === "" || selected === AUDIO_DEVICE_AUTO) return false;
  if (!input.active) return false;
  if (
    input.deviceNames !== null &&
    input.deviceNames.length > 0 &&
    !input.deviceNames.includes(selected)
  ) {
    return true;
  }
  return (
    input.chainReady && input.currentAo === null && input.previousAo !== null
  );
}
