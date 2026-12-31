import { useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { db } from "../../db/db";
import { getValidToken } from "../../utils/apiClient";
import { getFileParents, getFileName } from "../../utils/driveApi";
import { ROOT_FOLDER_ID, VIRTUAL_ROOT_ID } from "../../utils/driveConstants";
import { listFolderChildren } from "../../utils/drivePagination";
import { showErrorToast } from "../../utils/simpleToast";
import { captureError } from "../../utils/errorLog";
import { getActiveAccountId } from "../../utils/activeAccount";
import { pruneStaleRootRows } from "../../db/pruneRootRows";
import { isAbortError } from "../../hooks/player/utils";
import { useDriveStore } from "../../store/driveStore";
import { rootSource, type RootFolder } from "../../utils/rootFolders";
import { parseTelegramTopicFolderId } from "../../utils/telegramTrackMapping";
import { isHhpandaSyntheticId } from "../../utils/hhpandaRoot";
import {
  createDriveAncestryLookups,
  folderBoundaryHistory,
  resolveFolderAncestry,
} from "../../utils/folderAncestry";
import {
  FOLDER_MODULE,
  classifyFolderError,
  isAborted,
} from "./folderSelectionHelpers";
import type { FolderItem } from "./folderSelectionHelpers";

const TELEGRAM_FOLDER_ID_PREFIX = "telegram-";

// Telegram roots/topics are synthetic from Drive's point of view: files.list
// answers 404 for their ids, and Move destinations are always Drive folders.
function isTelegramFolderId(folderId: string): boolean {
  if (parseTelegramTopicFolderId(folderId) !== null) return true;
  if (folderId.startsWith(TELEGRAM_FOLDER_ID_PREFIX)) return true;
  const root = useDriveStore
    .getState()
    .rootFolders.find((entry) => entry.id === folderId);
  return root !== undefined && rootSource(root) === "telegram";
}

// HHPanda roots/show folders are synthetic virtual nodes: never Drive folders.
function isHhpandaFolderId(folderId: string): boolean {
  if (isHhpandaSyntheticId(folderId)) return true;
  const root = useDriveStore
    .getState()
    .rootFolders.find((entry) => entry.id === folderId);
  return (
    root !== undefined &&
    (rootSource(root) === "hhpanda" ||
      rootSource(root) === "sieutamphim" ||
      rootSource(root) === "sports" ||
      rootSource(root) === "source3")
  );
}

function isSyntheticNonDriveFolderId(folderId: string): boolean {
  return isTelegramFolderId(folderId) || isHhpandaFolderId(folderId);
}

// VIRTUAL_ROOT_ID is a navigable UI node (configured roots list) but never a
// folder that can be listed on Drive or chosen as a destination.
function isDriveFolderId(folderId: string): boolean {
  return folderId !== VIRTUAL_ROOT_ID && !isSyntheticNonDriveFolderId(folderId);
}

function isNonOwnDriveRoot(folderId: string): boolean {
  const root = useDriveStore
    .getState()
    .rootFolders.find((entry) => entry.id === folderId);
  return root !== undefined && rootSource(root) !== "google";
}

// Move dialogs only accept the user's own Google Drive roots/folders (no
// shared roots, no Telegram roots); non-move pickers (root setup) keep their
// broader Drive browsing behavior.
function isAllowedFolderId(folderId: string, ownDriveOnly: boolean): boolean {
  if (!isDriveFolderId(folderId)) return false;
  return !ownDriveOnly || !isNonOwnDriveRoot(folderId);
}

function selectableRootFolders(ownDriveOnly: boolean): RootFolder[] {
  return useDriveStore.getState().rootFolders.filter((root) => {
    if (
      rootSource(root) === "telegram" ||
      rootSource(root) === "hhpanda" ||
      rootSource(root) === "sieutamphim" ||
      rootSource(root) === "sports" ||
      rootSource(root) === "source3"
    ) {
      return false;
    }
    if (parseTelegramTopicFolderId(root.id) !== null) return false;
    if (isHhpandaSyntheticId(root.id)) return false;
    return !ownDriveOnly || rootSource(root) === "google";
  });
}

function driveRootFolders(
  ownDriveOnly: boolean,
): { id: string; name: string }[] {
  return selectableRootFolders(ownDriveOnly).map((root) => ({
    id: root.id,
    name: root.name,
  }));
}

export function useFolderNavigation({
  token,
  initialFolderId,
  initialFolderName,
  initialFolderHistory,
  allowEscapeRoot,
  resolvedAppRoot,
  ownDriveOnly = false,
}: {
  token: string;
  initialFolderId: string;
  initialFolderName?: string | undefined;
  initialFolderHistory: { id: string; name: string }[];
  allowEscapeRoot?: boolean | undefined;
  resolvedAppRoot: string | null;
  ownDriveOnly?: boolean | undefined;
}) {
  const { t } = useTranslation();

  const usableAppRoot =
    resolvedAppRoot !== null && isAllowedFolderId(resolvedAppRoot, ownDriveOnly)
      ? resolvedAppRoot
      : null;
  const driveRootFallback = usableAppRoot ?? ROOT_FOLDER_ID;
  const fallbackRootEntry = useDriveStore
    .getState()
    .rootFolders.find((entry) => entry.id === driveRootFallback);
  const driveRootFallbackName = fallbackRootEntry?.name ?? t("drive.my_drive");
  const initialHistoryHasDisallowedRoot = initialFolderHistory.some(
    (item) =>
      isSyntheticNonDriveFolderId(item.id) ||
      (ownDriveOnly && isNonOwnDriveRoot(item.id)),
  );
  const resolveInitialFolderId = (): string => {
    const requested =
      initialFolderId === ROOT_FOLDER_ID && usableAppRoot
        ? usableAppRoot
        : initialFolderId;
    if (isSyntheticNonDriveFolderId(requested)) return driveRootFallback;
    if (
      ownDriveOnly &&
      (isNonOwnDriveRoot(requested) || initialHistoryHasDisallowedRoot)
    ) {
      return driveRootFallback;
    }
    return requested;
  };

  const [currentFolderId, setCurrentFolderId] = useState(
    resolveInitialFolderId,
  );
  const [currentFolderName, setCurrentFolderName] = useState(() => {
    const resolvedId = resolveInitialFolderId();
    const originalId =
      initialFolderId === ROOT_FOLDER_ID && resolvedAppRoot
        ? resolvedAppRoot
        : initialFolderId;
    if (resolvedId !== originalId) {
      const root = useDriveStore
        .getState()
        .rootFolders.find((entry) => entry.id === resolvedId);
      return root?.name ?? t("drive.my_drive");
    }
    return initialFolderName || t("drive.my_drive");
  });
  const [folderHistory, setFolderHistory] = useState<
    { id: string; name: string }[]
  >(() => {
    if (!ownDriveOnly) {
      return initialFolderHistory.filter(
        (item) => !isSyntheticNonDriveFolderId(item.id),
      );
    }
    const cutIndex = initialFolderHistory.findIndex(
      (item) =>
        isSyntheticNonDriveFolderId(item.id) || isNonOwnDriveRoot(item.id),
    );
    return cutIndex === -1
      ? [...initialFolderHistory]
      : initialFolderHistory.slice(0, cutIndex);
  });
  const [folders, setFolders] = useState<FolderItem[]>([]);
  // Loading starts TRUE so the first committed frame shows the skeleton —
  // starting false flashed the "no folders" empty state for one frame before
  // the effect set loading on (RC-B).
  const [isLoading, setIsLoading] = useState(true);
  const isLoadingRef = useRef(false);
  const foldersAbortRef = useRef<AbortController | null>(null);
  const parentWalkAbortRef = useRef<AbortController | null>(null);
  const ancestryAbortRef = useRef<AbortController | null>(null);
  const navSeqRef = useRef(0);

  const cancelFolderFetch = useCallback(() => {
    foldersAbortRef.current?.abort();
    foldersAbortRef.current = null;
  }, []);

  const fetchFolders = async (folderId: string) => {
    cancelFolderFetch();
    const controller = new AbortController();
    foldersAbortRef.current = controller;

    isLoadingRef.current = true;
    setIsLoading(true);
    setFolders([]);
    try {
      if (folderId === VIRTUAL_ROOT_ID) {
        // Synthetic "Root Folders" node: show eligible configured roots
        // locally, never query Dexie or Drive with the sentinel id.
        setFolders(driveRootFolders(ownDriveOnly));
        return;
      }
      if (!isAllowedFolderId(folderId, ownDriveOnly)) {
        void captureError({
          level: "warn",
          source: FOLDER_MODULE,
          message: `skipped-disallowed-folder-fetch (folderId=${folderId})`,
        });
        return;
      }
      // Per-user scoping (schema v10): only the signed-in account's folders.
      const ownerEmail = getActiveAccountId();
      const dbFolders = await db.files
        .where("[userEmail+parentId]")
        .equals([ownerEmail, folderId])
        .filter((f) => f.isFolder)
        .toArray();
      if (isAborted(controller)) return;
      // My Drive root is ALWAYS resolved from Drive: the cached root bucket
      // may be poisoned (rows historically persisted without a verified
      // parent), so it is never treated as authoritative. Non-root folders
      // keep the cache-first behavior unchanged.
      if (folderId !== ROOT_FOLDER_ID && dbFolders.length > 0) {
        setFolders(dbFolders.map((c) => ({ id: c.id, name: c.name })));
      } else {
        const freshToken = (await getValidToken()) || token;
        if (isAborted(controller)) return;
        const files = await listFolderChildren(
          freshToken,
          folderId,
          controller.signal,
        );
        if (isAborted(controller)) return;
        setFolders(files.map((f) => ({ id: f.id, name: f.name })));
        if (folderId === ROOT_FOLDER_ID && !isAborted(controller)) {
          // Fire-and-forget: the authoritative list is already displayed, and
          // a failed reconcile must never blank or block the picker.
          void pruneStaleRootRows(
            ownerEmail,
            new Set(files.map((file) => file.id)),
            { foldersOnly: true },
          );
        }
      }
    } catch (e) {
      if (isAbortError(e)) return;
      void captureError({
        level: "error",
        source: FOLDER_MODULE,
        message: `failed-to-fetch-folders: ${classifyFolderError(e)}`,
      });
      showErrorToast(t("folder_selection.folders_error"));
      setFolders([]);
    } finally {
      if (foldersAbortRef.current === controller) {
        isLoadingRef.current = false;
        setIsLoading(false);
      }
    }
  };

  useEffect(() => {
    // fetchFolders sets isLoading/folders synchronously — that is the
    // loading transition itself (skeleton state), not a cascading render:
    // the effect IS the fetch trigger. The alternative (delaying the
    // setState until after the first await) would flash the previous
    // folder's content, so this is intentional.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchFolders(currentFolderId);
    return () => {
      cancelFolderFetch();
    };
    // fetchFolders/cancelFolderFetch are local functions whose identity
    // changes every render; the effect only needs to refetch when the
    // folder or token changes, so they are intentionally omitted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFolderId, token]);

  useEffect(() => {
    // Unmount-only cleanup for the parent walk. Deliberately its OWN effect:
    // the fetch effect above re-runs on every folder change, and the walk
    // still awaits getFileName AFTER setCurrentFolderId — aborting from that
    // cleanup would drop the parent name the walk is about to commit.
    return () => {
      parentWalkAbortRef.current?.abort();
      ancestryAbortRef.current?.abort();
      navSeqRef.current += 1;
    };
  }, []);

  const handleOpenFolder = (
    folderId: string,
    folderName: string,
    parentId?: string,
  ) => {
    if (isLoadingRef.current) return;
    if (folderId === currentFolderId) return;
    if (!isAllowedFolderId(folderId, ownDriveOnly)) {
      void captureError({
        level: "warn",
        source: FOLDER_MODULE,
        message: `open-disallowed-folder-skipped (folderId=${folderId})`,
      });
      return;
    }
    isLoadingRef.current = true;
    setIsLoading(true);
    const seq = ++navSeqRef.current;
    ancestryAbortRef.current?.abort();
    ancestryAbortRef.current = null;
    // Listing rows have no parentId (known direct children); a search result
    // whose real parent equals the open folder is also a direct drill-down.
    if (parentId === undefined || parentId === currentFolderId) {
      setFolderHistory((prev) => [
        ...prev,
        { id: currentFolderId, name: currentFolderName },
      ]);
      setCurrentFolderId(folderId);
      setCurrentFolderName(folderName);
      return;
    }
    // Search result from another branch/root: rebuild its real ancestry
    // asynchronously instead of stacking the open folder as a fake parent.
    const controller = new AbortController();
    ancestryAbortRef.current = controller;
    void (async () => {
      const legacyRootId = usableAppRoot ?? ROOT_FOLDER_ID;
      const rootLabel = t("drive.my_drive");
      const ancestryRoots = ownDriveOnly
        ? selectableRootFolders(true)
        : useDriveStore.getState().rootFolders;
      try {
        const resolved = await resolveFolderAncestry({
          folderId,
          parentId,
          rootFolders: ancestryRoots,
          legacyRootId,
          singleRootLabel: rootLabel,
          lookups: createDriveAncestryLookups(async () => {
            const freshToken = await getValidToken();
            return freshToken || token;
          }),
          signal: controller.signal,
        });
        if (seq !== navSeqRef.current) return;
        if (!resolved.complete) {
          void captureError({
            level: "warn",
            source: FOLDER_MODULE,
            message: `cross-branch-rebuild-incomplete (folderId=${folderId} parentId=${parentId})`,
          });
        }
        setFolderHistory(resolved.history);
        setCurrentFolderId(folderId);
        setCurrentFolderName(folderName);
      } catch (e: unknown) {
        if (isAbortError(e) || seq !== navSeqRef.current) return;
        void captureError({
          level: "warn",
          source: FOLDER_MODULE,
          message: `cross-branch-rebuild-failed (folderId=${folderId} parentId=${parentId}): ${classifyFolderError(e)}`,
        });
        setFolderHistory(
          folderBoundaryHistory(ancestryRoots, legacyRootId, rootLabel),
        );
        setCurrentFolderId(folderId);
        setCurrentFolderName(folderName);
      }
    })();
  };

  const popFolderHistory = (): boolean => {
    if (folderHistory.length === 0) return false;
    const newHistory = [...folderHistory];
    const prevFolder = newHistory.pop();
    const rawNextId = prevFolder?.id || driveRootFallback;
    const isDisallowedNext =
      isSyntheticNonDriveFolderId(rawNextId) ||
      (ownDriveOnly && isNonOwnDriveRoot(rawNextId));
    const nextId = isDisallowedNext ? driveRootFallback : rawNextId;
    if (nextId === currentFolderId) {
      // No-op pop that would not change the folder: aborting the in-flight
      // fetch here would strand the picker on the skeleton, because no
      // follow-up fetch is triggered to reset isLoading.
      return true;
    }
    navSeqRef.current += 1;
    ancestryAbortRef.current?.abort();
    ancestryAbortRef.current = null;
    cancelFolderFetch();
    // Same synchronous loading transition as handleOpenFolder (RC-B): the
    // first committed frame after the pop shows the skeleton instead of the
    // previous folder's cards.
    isLoadingRef.current = true;
    setIsLoading(true);
    setFolderHistory(newHistory);
    setCurrentFolderId(nextId);
    if (prevFolder !== undefined && nextId === prevFolder.id) {
      setCurrentFolderName(prevFolder.name || t("drive.my_drive"));
    } else {
      setCurrentFolderName(driveRootFallbackName);
    }
    return true;
  };

  const navigateToParentFolder = async (): Promise<void> => {
    if (
      currentFolderId === ROOT_FOLDER_ID ||
      currentFolderId === VIRTUAL_ROOT_ID ||
      isSyntheticNonDriveFolderId(currentFolderId) ||
      (ownDriveOnly && isNonOwnDriveRoot(currentFolderId)) ||
      (!allowEscapeRoot &&
        resolvedAppRoot &&
        currentFolderId === resolvedAppRoot)
    )
      return;

    cancelFolderFetch();
    parentWalkAbortRef.current?.abort();
    ancestryAbortRef.current?.abort();
    ancestryAbortRef.current = null;
    navSeqRef.current += 1;
    const controller = new AbortController();
    parentWalkAbortRef.current = controller;

    isLoadingRef.current = true;
    setIsLoading(true);
    try {
      // Same fresh-token source as fetchFolders/searchSubfolders: the raw
      // prop token can be expired while getValidToken() refreshes (falling
      // back to the prop when no token is available).
      const freshToken = (await getValidToken()) || token;
      // The abort can land while this call was parked on the token refresh
      // (controller.signal does not stop an await) — bail out before hitting
      // Drive and before any state write, mirroring fetchFolders.
      if (isAborted(controller)) return;
      const parents = await getFileParents(
        freshToken,
        currentFolderId,
        controller.signal,
      );
      if (isAborted(controller)) return;
      if (parents === null) {
        // Drive request failed hard — fall back to root.
        setCurrentFolderId(ROOT_FOLDER_ID);
        setCurrentFolderName(t("drive.my_drive"));
      } else if (parents.length > 0) {
        const fetchedParentId = parents[0];
        if (fetchedParentId === undefined) {
          // Unreachable through parseParentsList today (it filters non-strings
          // out), but the early return must not strand isLoading=true with no
          // follow-up fetch: that froze the picker on its skeleton and blocked
          // handleOpenFolder for good.
          isLoadingRef.current = false;
          setIsLoading(false);
          return;
        }
        if (
          isSyntheticNonDriveFolderId(fetchedParentId) ||
          (ownDriveOnly && isNonOwnDriveRoot(fetchedParentId))
        ) {
          setCurrentFolderId(ROOT_FOLDER_ID);
          setCurrentFolderName(t("drive.my_drive"));
          return;
        }
        setCurrentFolderId(fetchedParentId);
        if (fetchedParentId === ROOT_FOLDER_ID) {
          setCurrentFolderName(t("drive.my_drive"));
        } else {
          try {
            const name = await getFileName(
              freshToken,
              fetchedParentId,
              controller.signal,
            );
            if (isAborted(controller)) return;
            if (name) setCurrentFolderName(name);
          } catch (e) {
            // Abort is a controlled teardown (superseded walk / unmount), not
            // a failure — never log or toast it.
            if (isAbortError(e)) return;
            void captureError({
              level: "warn",
              source: FOLDER_MODULE,
              message: `fetch-parent-name-failed: ${classifyFolderError(e)}`,
            });
          }
        }
      } else {
        setCurrentFolderId(ROOT_FOLDER_ID);
      }
    } catch (e) {
      if (isAbortError(e)) return;
      void captureError({
        level: "error",
        source: FOLDER_MODULE,
        message: `fetch-parent-failed: ${classifyFolderError(e)}`,
      });
      showErrorToast(t("folder_selection.back_error"));
      setCurrentFolderId(ROOT_FOLDER_ID);
      setCurrentFolderName(t("drive.my_drive"));
    }
  };

  const handleBack = async () => {
    if (popFolderHistory()) return;
    await navigateToParentFolder();
  };

  const handleBreadcrumbClick = (index: number) => {
    if (index === -1) {
      const crumbRootId = driveRootFallback;
      if (crumbRootId === currentFolderId) return;
      navSeqRef.current += 1;
      ancestryAbortRef.current?.abort();
      ancestryAbortRef.current = null;
      // Same synchronous loading transition as handleOpenFolder (RC-B).
      isLoadingRef.current = true;
      setIsLoading(true);
      setFolderHistory([]);
      setCurrentFolderId(crumbRootId);
      setCurrentFolderName(driveRootFallbackName);
      return;
    }
    const target = folderHistory[index];
    if (target === undefined) return;
    const isDisallowedTarget =
      isSyntheticNonDriveFolderId(target.id) ||
      (ownDriveOnly && isNonOwnDriveRoot(target.id));
    const targetId = isDisallowedTarget ? driveRootFallback : target.id;
    if (targetId === currentFolderId) return;
    navSeqRef.current += 1;
    ancestryAbortRef.current?.abort();
    ancestryAbortRef.current = null;
    // Same synchronous loading transition as handleOpenFolder (RC-B): the
    // first committed frame after the click shows the skeleton instead of
    // the current folder's cards.
    isLoadingRef.current = true;
    setIsLoading(true);
    setFolderHistory((prev) => prev.slice(0, index));
    setCurrentFolderId(targetId);
    setCurrentFolderName(
      targetId === target.id ? target.name : driveRootFallbackName,
    );
  };

  return {
    folders,
    isLoading,
    currentFolderId,
    currentFolderName,
    folderHistory,
    handleOpenFolder,
    handleBack,
    handleBreadcrumbClick,
  };
}
