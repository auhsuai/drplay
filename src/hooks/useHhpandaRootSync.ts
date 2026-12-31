import { useEffect } from "react";
import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { PLAYER_STOP_EVENT } from "./player/usePlayerLifecycle";
import { releaseHhpandaPlayback } from "../utils/hhpandaPlayback";
import { releaseStpPlayback } from "../utils/sieutamphimPlayback";
import { isStpTrack, STP_ROOT_ID } from "../utils/sieutamphimRoot";
import { releaseSource3Playback } from "../utils/source3Playback";
import { isSource3Track, SOURCE3_ROOT_ID } from "../utils/source3Root";
import { SPORTS_ROOT_ID } from "../utils/sportsRoot";
import {
  hhpandaGateFallbackTarget,
  HHPANDA_ROOT_ID,
  isHhpandaSyntheticId,
  isHhpandaTrack,
  sanitizeHhpandaHistory,
  stripHhpandaRoots,
  withHhpandaRoot,
} from "../utils/hhpandaRoot";

function sameRootIds(
  a: readonly { id: string }[],
  b: readonly { id: string }[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id) return false;
  }
  return true;
}

/**
 * Keeps the live root list in sync with the hidden gate: gate ON appends the
 * synthetic HHPanda root, gate OFF removes it and moves navigation out of any
 * HHPanda path to a safe root (never a blank screen).
 */
export function useHhpandaRootSync(isLoggedIn: boolean): void {
  const gateEnabled = useHhpandaGateEnabled();

  useEffect(() => {
    const state = useDriveStore.getState();
    if (!isLoggedIn) {
      const stripped = stripHhpandaRoots(state.rootFolders);
      if (!sameRootIds(stripped, state.rootFolders)) {
        state.setRootFolders(stripped);
      }
      return;
    }

    const nextRoots = withHhpandaRoot(state.rootFolders, gateEnabled);
    if (!sameRootIds(nextRoots, state.rootFolders)) {
      state.setRootFolders(nextRoots);
    }

    if (gateEnabled) return;

    // Gate turned off: stop any live hidden-source playback and free its relay
    // session, then drop hidden entries from both queues.
    const player = usePlayerStore.getState();
    if (player.currentTrack !== null && isHhpandaTrack(player.currentTrack)) {
      if (
        player.currentTrack.hhpanda !== undefined ||
        player.currentTrack.source === "hhpanda"
      ) {
        releaseHhpandaPlayback();
      }
      if (isStpTrack(player.currentTrack)) {
        releaseStpPlayback();
      }
      if (isSource3Track(player.currentTrack)) {
        releaseSource3Playback();
      }
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    }
    const afterStop = usePlayerStore.getState();
    const originalQueue = afterStop.originalQueue;
    const playbackQueue = afterStop.playbackQueue;
    const nextOriginal = originalQueue.filter(
      (track) => !isHhpandaTrack(track),
    );
    const nextPlayback = playbackQueue.filter(
      (track) => !isHhpandaTrack(track),
    );
    if (nextOriginal.length !== originalQueue.length) {
      afterStop.setOriginalQueue(nextOriginal);
    }
    if (nextPlayback.length !== playbackQueue.length) {
      afterStop.setPlaybackQueue(nextPlayback);
    }

    const cleanHistory = sanitizeHhpandaHistory(state.folderHistory);
    if (cleanHistory.length !== state.folderHistory.length) {
      state.setFolderHistory(cleanHistory);
    }
    const insideHhpanda =
      isHhpandaSyntheticId(state.currentFolderId) ||
      state.appRootFolder === HHPANDA_ROOT_ID ||
      state.appRootFolder === STP_ROOT_ID ||
      state.appRootFolder === SPORTS_ROOT_ID ||
      state.appRootFolder === SOURCE3_ROOT_ID;
    if (!insideHhpanda) return;

    const target = hhpandaGateFallbackTarget(nextRoots);
    state.setFolderHistory([]);
    state.setCurrentFolderId(target.folderId);
    state.setCurrentFolderName(target.folderName);
    state.setAppRootFolder(target.appRootFolder);
  }, [isLoggedIn, gateEnabled]);
}
