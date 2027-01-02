import i18next from "i18next";
import { AudioController } from "../lib/AudioController";
import { commitIsPlaying } from "../store/playbackCommit";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import {
  buildSportsSourceTrack,
  closeSportsPlaybackStream,
  resolveSportsPlaybackSource,
  sportsPlaybackErrorCode,
  sportsPlaybackMessageKey,
} from "./sportsPlayback";
import {
  notifySportsManualSwitch,
  resetSportsRecoveryState,
} from "./sportsRecovery";
import { isSportsTrack } from "./sportsRoot";
import { showErrorToast } from "./simpleToast";

const LOG_SOURCE = "sportsSourceSwitch";

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

/** Applies a resolved sports track and reloads/plays it through the engine. */
export function applySportsStreamTrack(previous: Track, updated: Track): void {
  const store = usePlayerStore.getState();
  const replace = (list: Track[]): Track[] =>
    list.map((item) =>
      item.id === previous.id || item.id === updated.id ? updated : item,
    );
  store.setCurrentTrack(updated);
  store.setErrorInfo(null);
  const fresh = usePlayerStore.getState();
  fresh.setPlaybackQueue(replace(fresh.playbackQueue));
  fresh.setOriginalQueue(replace(fresh.originalQueue));
  store.triggerReload();
  commitIsPlaying("intent", true);
  const audio = AudioController.getInstance();
  const attempt =
    previous.id === updated.id
      ? audio.reloadTrack(updated)
      : audio.playTrack(updated);
  void Promise.resolve(attempt).catch((error: unknown) => {
    logWarn(`sports-play-apply-failed:${sportsPlaybackErrorCode(error)}`);
  });
}

function isCurrentTrack(previous: Track): boolean {
  const current = usePlayerStore.getState().currentTrack;
  return (
    current !== null &&
    current.id === previous.id &&
    current.streamUrl === previous.streamUrl &&
    current.sports?.matchId === previous.sports?.matchId &&
    current.sports?.sourceId === previous.sports?.sourceId
  );
}

/**
 * Manual source switch from the Now Playing source list: resolves the picked
 * source fresh, keeps the player mounted and never falls back to the old URL.
 */
export async function switchSportsSourceManually(
  currentTrack: Track,
  source: { id: string; name: string },
): Promise<boolean> {
  const meta = currentTrack.sports;
  if (!isSportsTrack(currentTrack) || meta === undefined) return false;
  if (!isCurrentTrack(currentTrack)) return false;

  resetSportsRecoveryState(meta.matchId);
  notifySportsManualSwitch(meta.matchId);
  usePlayerStore.getState().setSportsLastSwitch(null);

  const candidate = buildSportsSourceTrack(currentTrack, source);
  try {
    const resolved = await resolveSportsPlaybackSource(candidate);
    if (!isCurrentTrack(currentTrack)) {
      void closeSportsPlaybackStream(resolved.url);
      return false;
    }
    applySportsStreamTrack(currentTrack, {
      ...candidate,
      streamUrl: resolved.url,
    });
    return true;
  } catch (error: unknown) {
    logWarn(`sports-manual-switch-failed:${sportsPlaybackErrorCode(error)}`);
    const message = i18next.t(sportsPlaybackMessageKey(error));
    usePlayerStore.getState().setErrorInfo({
      code: "sports_stream_error",
      message,
      sportsMatchId: meta.matchId,
    });
    showErrorToast(message);
    return false;
  }
}
