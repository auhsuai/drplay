import { useCallback, useEffect } from "react";
import {
  createProjectDocument,
  saveProjectDocument,
} from "../../../../../audioEditor/projectStore";
import { captureError } from "../../../../../utils/errorLog";
import { errorMessage } from "../../editorModel";
import type { UseProjectRestoreInput } from "./types";

const AUTOSAVE_DEBOUNCE_MS = 400;

type PersistProjectInput = Pick<
  UseProjectRestoreInput,
  | "activeProjectRef"
  | "autosaveChainRef"
  | "edlRef"
  | "episodeNumberRef"
  | "playheadRef"
  | "reimportBlockingRef"
  | "selectionRef"
  | "viewRef"
  | "autosaveReady"
  | "edl"
  | "view"
  | "playheadFrame"
  | "selection"
>;

export function usePersistProject({
  activeProjectRef,
  autosaveChainRef,
  edlRef,
  episodeNumberRef,
  playheadRef,
  reimportBlockingRef,
  selectionRef,
  viewRef,
  autosaveReady,
  edl,
  view,
  playheadFrame,
  selection,
}: PersistProjectInput) {
  const persistProject = useCallback(async (): Promise<void> => {
    if (reimportBlockingRef.current || !activeProjectRef.current) return;
    const doc = createProjectDocument({
      episode: episodeNumberRef.current,
      edl: edlRef.current,
      view: viewRef.current,
      playheadFrame: playheadRef.current,
      selection: selectionRef.current,
    });
    autosaveChainRef.current = autosaveChainRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          await saveProjectDocument(doc);
        } catch (err) {
          void captureError({
            level: "warn",
            source: "audioEditorProject",
            message: `autosave-failed: ${errorMessage(err)}`,
          });
        }
      });
    await autosaveChainRef.current;
  }, [
    activeProjectRef,
    autosaveChainRef,
    edlRef,
    episodeNumberRef,
    playheadRef,
    reimportBlockingRef,
    selectionRef,
    viewRef,
  ]);

  useEffect(() => {
    if (!autosaveReady) return;
    const timer = setTimeout(() => {
      void persistProject();
    }, AUTOSAVE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [edl, view, playheadFrame, selection, autosaveReady, persistProject]);

  return { persistProject };
}
