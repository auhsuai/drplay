import type { TFunction } from "i18next";
import { useDriveStore } from "../../../../store/driveStore";
import { useDriveRootSelector } from "../../../../hooks/useDriveRootSelector";
import { useOmnibox } from "../../../../hooks/useOmnibox";
import { VIRTUAL_ROOT_ID } from "../../../../utils/driveConstants";
import type { RootFolder } from "../../../../utils/rootFolders";
import { captureError } from "../../../../utils/errorLog";
import { showErrorToast } from "../../../../utils/simpleToast";
import { hasBlockingOverlay } from "../../hooks/keyboardOverlayGuard";
import { isSportsSyntheticId } from "../../../../utils/sportsRoot";

interface UseOmniboxActionsParams {
  query: string;
  token: string | null;
  onCommitRoots?: ((roots: RootFolder[]) => Promise<boolean>) | undefined;
  onOpenFolder: (id: string, name: string, parentId?: string) => void;
  t: TFunction;
  showNewFolderModal: boolean;
  showBulkMoveScreen: boolean;
  showBulkDeleteConfirm: boolean;
  isNowPlayingOpen: boolean;
}

export function useOmniboxActions({
  query,
  token,
  onCommitRoots,
  onOpenFolder,
  t,
  showNewFolderModal,
  showBulkMoveScreen,
  showBulkDeleteConfirm,
  isNowPlayingOpen,
}: UseOmniboxActionsParams) {
  const omnibox = useOmnibox({ query, token });
  const { commitRootFolders: commitRootFoldersFromSelector } =
    useDriveRootSelector();
  const commitRoots = onCommitRoots ?? commitRootFoldersFromSelector;

  const addOmniboxRoot = async (
    root: RootFolder | undefined,
  ): Promise<void> => {
    if (root === undefined) return;
    const currentRoots = useDriveStore.getState().rootFolders;
    if (currentRoots.some((entry) => entry.id === root.id)) return;
    try {
      const committed = await commitRoots([...currentRoots, root]);
      if (!committed) {
        showErrorToast(t("folder_selection.roots_commit_failed"));
      }
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: "MainContent",
        message: `omnibox-add-root-failed:${
          err instanceof Error ? err.name : typeof err
        }`,
      });
      showErrorToast(t("folder_selection.roots_commit_failed"));
    }
  };

  const handleOmniboxActivate = (): boolean => {
    const target = omnibox.target;
    if (target === null) return false;
    if (isSportsSyntheticId(target.id)) return true;
    if (target.kind === "drive-folder" || target.kind === "drive-file") {
      if (!target.inRoot) {
        if (target.addRoot === undefined) return false;
        void addOmniboxRoot(target.addRoot);
        return true;
      }
      if (target.kind === "drive-folder") {
        const isConfiguredRoot = useDriveStore
          .getState()
          .rootFolders.some((root) => root.id === target.id);
        if (isConfiguredRoot) {
          onOpenFolder(target.id, target.name, VIRTUAL_ROOT_ID);
        } else if (target.parentId !== undefined) {
          onOpenFolder(target.id, target.name, target.parentId);
        } else {
          onOpenFolder(target.id, target.name);
        }
        return true;
      }
      window.dispatchEvent(
        new CustomEvent("locate-file", {
          detail: {
            fileId: target.id,
            ...(target.parentId !== undefined
              ? { parentId: target.parentId }
              : {}),
            ...(target.parentName !== undefined
              ? { parentName: target.parentName }
              : {}),
          },
        }),
      );
      return true;
    }
    window.dispatchEvent(
      new CustomEvent("locate-file", {
        detail: {
          fileId: target.id,
          ...(target.topicId !== undefined ? { topicId: target.topicId } : {}),
        },
      }),
    );
    return true;
  };

  const handleSearchEnter = (): boolean => {
    if (
      hasBlockingOverlay({
        showNewFolderModal,
        showBulkMoveScreen,
        showBulkDeleteConfirm,
        isNowPlayingOpen,
      })
    ) {
      return false;
    }
    return handleOmniboxActivate();
  };

  const handleOmniboxAddToRoot = (): void => {
    const target = omnibox.target;
    if (
      target === null ||
      target.kind === "telegram-track" ||
      target.addRoot === undefined
    ) {
      return;
    }
    void addOmniboxRoot(target.addRoot);
  };

  return {
    omnibox,
    handleSearchEnter,
    handleOmniboxActivate,
    handleOmniboxAddToRoot,
  };
}
