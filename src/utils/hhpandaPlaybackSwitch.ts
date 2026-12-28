import i18next from "i18next";
import { AudioController } from "../lib/AudioController";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import {
  HhpandaPlaybackError,
  getCurrentHhpandaPlayback,
  hhpandaPlaybackMessageKey,
  releaseHhpandaPlayback,
  switchHhpandaSource,
  type HhpandaAudioSource,
  type HhpandaPlaybackSource,
} from "./hhpandaPlayback";
import { setHhpandaPreference } from "./hhpandaPreferences";
import { isHhpandaTrack } from "./hhpandaRoot";
import { showErrorToast } from "./simpleToast";
import { isStpTrack } from "./sieutamphimRoot";

export type HhpandaMenuQuality = "1080" | "4k";

const LOG_SOURCE = "hhpanda";

let switchInFlight = false;

export function isHhpandaSwitchBusy(): boolean {
  return switchInFlight;
}

export function __resetHhpandaSwitchForTests(): void {
  switchInFlight = false;
}

/**
 * Display quality for the menu: an explicit choice wins; an "auto" session
 * falls back to the qtype mpv actually opened.
 */
export function hhpandaMenuQualityForPlayback(
  playback: Pick<HhpandaPlaybackSource, "quality" | "qtype"> | null | undefined,
): HhpandaMenuQuality {
  if (playback === null || playback === undefined) return "4k";
  if (playback.quality === "4k") return "4k";
  if (playback.quality === "1080") return "1080";
  const qtype = playback.qtype.toLowerCase();
  return qtype === "vip4k" || qtype === "vip4kv2" ? "4k" : "1080";
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error || error instanceof DOMException) &&
    error.name === "AbortError"
  );
}

function errorCode(error: unknown): string {
  if (error instanceof HhpandaPlaybackError) {
    return error.rustCode ?? error.kind;
  }
  return "unknown";
}

function firstSourceSv(track: Track): HhpandaAudioSource {
  const sources = track.hhpanda?.sources ?? [];
  let best: HhpandaAudioSource | null = null;
  for (const source of sources) {
    if (best === null || source.sv < best) best = source.sv;
  }
  return best ?? 1;
}

function readTimePos(): number {
  try {
    const time = AudioController.getInstance().getCurrentTime();
    return Number.isFinite(time) && time > 0 ? time : 0;
  } catch (e: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      kind: "hhpanda-switch-timepos-failed",
      message: `hhpanda-switch-timepos-failed:${errorCode(e)}`,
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
 * Slice 5: switch the live HHPanda source/quality without losing the playhead.
 * The old relay session stays untouched until `switchHhpandaSource` succeeds;
 * failures only toast/log and leave store + engine as they were.
 *
 * `target` carries the axis the user picked; the other axis is pinned from the
 * live session (first available sv / 1080 as conservative fallbacks).
 */
export async function switchHhpandaPlayback(
  track: Track,
  target: { sv?: HhpandaAudioSource; quality?: HhpandaMenuQuality },
): Promise<HhpandaPlaybackSource | null> {
  if (!isHhpandaGateEnabled() || isStpTrack(track) || !isHhpandaTrack(track)) {
    return null;
  }
  if (switchInFlight) return null;
  if (usePlayerStore.getState().currentTrack?.id !== track.id) return null;

  const live = getCurrentHhpandaPlayback();
  const current = live !== null && live.trackId === track.id ? live : null;
  const sv = target.sv ?? current?.sv ?? firstSourceSv(track);
  const quality = target.quality ?? hhpandaMenuQualityForPlayback(current);
  if (
    current !== null &&
    current.sv === sv &&
    hhpandaMenuQualityForPlayback(current) === quality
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
    const source = await switchHhpandaSource(track, {
      sv,
      quality,
      signal: controller.signal,
    });
    if (
      controller.signal.aborted ||
      usePlayerStore.getState().currentTrack?.id !== track.id
    ) {
      if (getCurrentHhpandaPlayback()?.url === source.url) {
        releaseHhpandaPlayback(track.id);
      }
      return null;
    }
    const updated = applyStreamUrl(track.id, source.url);
    if (updated === null) return null;
    await audio.reloadTrack(updated, timePos, keepPaused);
    // Persist the choice that actually took effect for this show, so other
    // episodes of the same show start from it (and settings sync publishes it).
    const slug = track.hhpanda?.slug;
    if (typeof slug === "string" && slug.trim() !== "") {
      setHhpandaPreference(slug, {
        sv: source.sv,
        quality: hhpandaMenuQualityForPlayback(source),
      });
    }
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
      kind: "hhpanda-switch-failed",
      message: `hhpanda-switch-failed:${errorCode(error)}`,
    });
    showErrorToast(i18next.t(hhpandaPlaybackMessageKey(error)));
    return null;
  } finally {
    unsubscribe();
    switchInFlight = false;
  }
}
