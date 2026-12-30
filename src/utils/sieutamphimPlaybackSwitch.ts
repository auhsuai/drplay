import i18next from "i18next";
import { AudioController } from "../lib/AudioController";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { isStpTrack } from "./sieutamphimRoot";
import {
  getCurrentStpPlayback,
  releaseStpPlayback,
  stpPlaybackErrorCode,
  stpPlaybackMessageKey,
  switchStpSource,
  type StpPlaybackSource,
  type StpQuality,
  type StpServer,
} from "./sieutamphimPlayback";
import { showErrorToast } from "./simpleToast";

export type StpMenuQuality = StpQuality;

const LOG_SOURCE = "video-source-2";

let switchInFlight = false;

export function isStpSwitchBusy(): boolean {
  return switchInFlight;
}

export function __resetStpSwitchForTests(): void {
  switchInFlight = false;
}

/**
 * Display quality for the menu: the live hx quality wins; kp is a single HLS
 * master treated as 1080p, and no live session defaults to 1080p/best.
 */
export function stpMenuQualityForPlayback(
  playback: Pick<StpPlaybackSource, "quality" | "engine"> | null | undefined,
): StpMenuQuality {
  if (playback === null || playback === undefined) return "1080";
  if (playback.engine === "kp") return "1080";
  return playback.quality;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error || error instanceof DOMException) &&
    error.name === "AbortError"
  );
}

function readTimePos(): number {
  try {
    const time = AudioController.getInstance().getCurrentTime();
    return Number.isFinite(time) && time > 0 ? time : 0;
  } catch (e: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      kind: "video-source-2-switch-timepos-failed",
      message: `video-source-2-switch-timepos-failed:${stpPlaybackErrorCode(e)}`,
    });
    return 0;
  }
}

function applyStreamUrl(trackId: string, url: string): Track | null {
  const state = usePlayerStore.getState();
  const current = state.currentTrack;
  if (current === null || current.id !== trackId) return null;
  const updated: Track = { ...current, streamUrl: url };
  state.setCurrentTrack(updated);
  state.triggerReload();
  const patch = (candidate: Track): Track =>
    candidate.id === trackId ? { ...candidate, streamUrl: url } : candidate;
  const fresh = usePlayerStore.getState();
  if (fresh.playbackQueue.some((candidate) => candidate.id === trackId)) {
    fresh.setPlaybackQueue(fresh.playbackQueue.map(patch));
  }
  if (fresh.originalQueue.some((candidate) => candidate.id === trackId)) {
    fresh.setOriginalQueue(fresh.originalQueue.map(patch));
  }
  return updated;
}

/**
 * Switch the live SieuTamPhim quality without losing the playhead. The old
 * relay session stays untouched until `switchStpSource` succeeds; failures
 * only toast/log and leave store + engine as they were.
 */
export async function switchStpPlayback(
  track: Track,
  target: { quality: StpMenuQuality; server?: StpServer },
): Promise<StpPlaybackSource | null> {
  if (!isHhpandaGateEnabled() || !isStpTrack(track)) return null;
  if (switchInFlight) return null;
  if (usePlayerStore.getState().currentTrack?.id !== track.id) return null;

  const live = getCurrentStpPlayback();
  const current = live !== null && live.trackId === track.id ? live : null;
  const quality = target.quality;
  if (
    current !== null &&
    stpMenuQualityForPlayback(current) === quality &&
    (target.server === undefined || target.server === current.server)
  ) {
    return current;
  }

  switchInFlight = true;
  const controller = new AbortController();
  const unsubscribe = usePlayerStore.subscribe((state) => {
    if (state.currentTrack?.id !== track.id) controller.abort();
  });
  try {
    const audio = AudioController.getInstance();
    const timePos = readTimePos();
    const keepPaused = !usePlayerStore.getState().isPlaying;
    const source = await switchStpSource(track, {
      quality,
      server: target.server,
      signal: controller.signal,
    });
    if (
      controller.signal.aborted ||
      usePlayerStore.getState().currentTrack?.id !== track.id
    ) {
      if (getCurrentStpPlayback()?.url === source.url) {
        releaseStpPlayback(track.id);
      }
      return null;
    }
    const updated = applyStreamUrl(track.id, source.url);
    if (updated === null) return null;
    await audio.reloadTrack(updated, timePos, keepPaused);
    return source;
  } catch (error: unknown) {
    if (
      isAbortError(error) ||
      controller.signal.aborted ||
      usePlayerStore.getState().currentTrack?.id !== track.id
    ) {
      return null;
    }
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      kind: "video-source-2-switch-failed",
      message: `video-source-2-switch-failed:${stpPlaybackErrorCode(error)}`,
    });
    showErrorToast(i18next.t(stpPlaybackMessageKey(error)));
    return null;
  } finally {
    unsubscribe();
    switchInFlight = false;
  }
}
