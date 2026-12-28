import { useEffect } from "react";
import { useDriveStore } from "../store/driveStore";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import {
  hhpandaGateFallbackTarget,
  HHPANDA_ROOT_ID,
  isHhpandaSyntheticId,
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

    const cleanHistory = sanitizeHhpandaHistory(state.folderHistory);
    if (cleanHistory.length !== state.folderHistory.length) {
      state.setFolderHistory(cleanHistory);
    }
    const insideHhpanda =
      isHhpandaSyntheticId(state.currentFolderId) ||
      state.appRootFolder === HHPANDA_ROOT_ID;
    if (!insideHhpanda) return;

    const target = hhpandaGateFallbackTarget(nextRoots);
    state.setFolderHistory([]);
    state.setCurrentFolderId(target.folderId);
    state.setCurrentFolderName(target.folderName);
    state.setAppRootFolder(target.appRootFolder);
  }, [isLoggedIn, gateEnabled]);
}
