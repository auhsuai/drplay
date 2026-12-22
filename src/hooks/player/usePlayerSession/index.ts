import { useRef } from "react";
import type { Track, PlayMode } from "../../../types";
import { useActiveAccountId } from "../../../utils/activeAccount";
import { usePlayerSessionRestore } from "./usePlayerSessionRestore";
import { usePlayerSessionSave } from "./usePlayerSessionSave";

export { savePlayerSessionNow } from "./usePlayerSessionSave";

export function usePlayerSession(
  setCurrentTrack: (
    track: Track | null | ((prev: Track | null) => Track | null),
  ) => void,
  setOriginalQueue: (queue: Track[]) => void,
  setPlaybackQueue: (queue: Track[] | ((prev: Track[]) => Track[])) => void,
  setPlayMode: (mode: PlayMode | ((prev: PlayMode) => PlayMode)) => void,
  triggerReload: () => void,
  onHydrated: () => void,
) {
  const activeAccountId = useActiveAccountId();
  const sessionAccountRef = useRef(activeAccountId);
  const saveSessionRef = useRef<(() => void) | null>(null);

  usePlayerSessionRestore({
    activeAccountId,
    sessionAccountRef,
    saveSessionRef,
    setCurrentTrack,
    setOriginalQueue,
    setPlaybackQueue,
    setPlayMode,
    triggerReload,
    onHydrated,
  });
  usePlayerSessionSave(sessionAccountRef, saveSessionRef);
}
