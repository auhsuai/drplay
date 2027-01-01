import { useCallback, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { recordFolderVisit } from "../utils/history";
import { ROOT_FOLDER_ID, MY_DRIVE_TAB } from "../utils/driveConstants";
import { useDriveStore } from "../store/driveStore";
import { captureError } from "../utils/errorLog";
import { ROOT_FOLDER_KEY } from "../utils/storageKeys";
import { getActiveAccountId } from "../utils/activeAccount";
import { getValidToken } from "../utils/apiClient";
import { readScopedValue } from "../utils/accountScopedStorage";
import {
  createDriveAncestryLookups,
  folderBoundaryHistory,
  resolveFolderAncestry,
} from "../utils/folderAncestry";
import { clearLocateReturnContext } from "../utils/locateReturn";

const NAVIGATION_MODULE = "useDriveNavigation";

export const useDriveNavigation = () => {
  const navSeq = useRef(0);
  const {
    appRootFolder,
    folderHistory,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
  } = useDriveStore(
    useShallow((state) => ({
      appRootFolder: state.appRootFolder,
      folderHistory: state.folderHistory,
      setCurrentFolderId: state.setCurrentFolderId,
      setCurrentFolderName: state.setCurrentFolderName,
      setFolderHistory: state.setFolderHistory,
    })),
  );

  // Global search spans the whole drive, so a clicked folder is often NOT a
  // child of the open folder (sibling/cross-branch jump). The optional
  // parentId (carried top-level on DriveItem by the search mapper) tells the
  // two cases apart: parent == current (or unknown) keeps the legacy blind
  // append for a true drill-down; any other known parent rebuilds the real
  // ancestry and REPLACES the trail instead of stacking a false child link.
  const handleOpenFolder = useCallback(
    (folderId: string, folderName: string, parentId?: string) => {
      // Fresh state via getState (not the closure): the cross-branch rebuild
      // awaits Dexie, and a second navigation may land while it is in flight.
      const { currentFolderId: openFromId, currentFolderName: openFromName } =
        useDriveStore.getState();
      if (folderId === openFromId) return;
      clearLocateReturnContext();
      const seq = ++navSeq.current;
      if (parentId === undefined || parentId === openFromId) {
        setFolderHistory((prev) => [
          ...prev,
          { id: openFromId, name: openFromName },
        ]);
        setCurrentFolderId(folderId);
        setCurrentFolderName(folderName);
        void recordFolderVisit(folderId, folderName);
        return;
      }
      void (async () => {
        const legacyRootId =
          readScopedValue(
            ROOT_FOLDER_KEY,
            getActiveAccountId(),
            "locate-root-read",
            NAVIGATION_MODULE,
          ) || ROOT_FOLDER_ID;
        try {
          const resolved = await resolveFolderAncestry({
            folderId,
            parentId,
            rootFolders: useDriveStore.getState().rootFolders,
            legacyRootId,
            singleRootLabel: MY_DRIVE_TAB,
            lookups: createDriveAncestryLookups(() => getValidToken()),
          });
          if (seq !== navSeq.current) return;
          if (!resolved.complete) {
            void captureError({
              level: "warn",
              source: NAVIGATION_MODULE,
              message: `cross-branch-rebuild-incomplete (folderId=${folderId} parentId=${parentId})`,
            });
          }
          setFolderHistory(resolved.history);
          setCurrentFolderId(folderId);
          setCurrentFolderName(folderName);
          void recordFolderVisit(folderId, folderName);
        } catch (err: unknown) {
          if (seq !== navSeq.current) return;
          // Never fabricate the open folder as parent: fall back to the root
          // boundary only and still complete the navigation.
          const reason =
            err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          void captureError({
            level: "warn",
            source: NAVIGATION_MODULE,
            message: `cross-branch-rebuild-failed (folderId=${folderId} parentId=${parentId}): ${reason}`,
          });
          setFolderHistory(
            folderBoundaryHistory(
              useDriveStore.getState().rootFolders,
              legacyRootId,
              MY_DRIVE_TAB,
            ),
          );
          setCurrentFolderId(folderId);
          setCurrentFolderName(folderName);
          void recordFolderVisit(folderId, folderName);
        }
      })();
    },
    [
      // currentFolderId/currentFolderName intentionally NOT deps: the guard
      // reads them fresh via getState (see above) so rapid successive opens
      // never decide on a stale folder.
      setFolderHistory,
      setCurrentFolderId,
      setCurrentFolderName,
    ],
  );

  const handleBack = useCallback(() => {
    if (folderHistory.length > 0) {
      clearLocateReturnContext();
      ++navSeq.current;
      const newHistory = [...folderHistory];
      const previousFolder = newHistory.pop();
      setFolderHistory(newHistory);
      setCurrentFolderId(previousFolder?.id || appRootFolder || ROOT_FOLDER_ID);
      setCurrentFolderName(previousFolder?.name || MY_DRIVE_TAB);
    }
  }, [
    folderHistory,
    appRootFolder,
    setFolderHistory,
    setCurrentFolderId,
    setCurrentFolderName,
  ]);

  const handleBreadcrumbClick = useCallback(
    (id: string, name: string, index: number) => {
      clearLocateReturnContext();
      ++navSeq.current;
      const newHistory = folderHistory.slice(0, index);
      setFolderHistory(newHistory);
      setCurrentFolderId(id);
      setCurrentFolderName(name);
    },
    [folderHistory, setFolderHistory, setCurrentFolderId, setCurrentFolderName],
  );

  return { handleOpenFolder, handleBack, handleBreadcrumbClick };
};
