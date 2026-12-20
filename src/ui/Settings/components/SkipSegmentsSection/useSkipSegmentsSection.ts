import { useState } from "react";
import { useSkipSegmentsStore } from "../../../../store/skipSegmentsStore";
import { useDriveStore } from "../../../../store/driveStore";
import { useActiveAccountId } from "../../../../utils/activeAccount";
import { ROOT_FOLDER_ID } from "../../../../utils/driveConstants";
import {
  buildChapterScopeFolders,
  readStoredChapterFolderId,
  writeChapterScopeFolder,
} from "../../../../utils/chapters/folderScanScope";
import { useChapterFolderScan } from "../../useChapterFolderScan";
import { SKIP_ACTIONS } from "../../../../utils/skipSegments/types";
import { actionLabel } from "./model";

export function useSkipSegmentsSection() {
  /**
   * The section is ONE disclosure, collapsed by default: the Preferences block
   * already carries five rows, and a permanently open section would push "Data
   * Management" off the first screen.
   */
  const [isSectionOpen, setIsSectionOpen] = useState(false);

  // Per-field selectors: a tick that only changes `activePrompt` (several times
  // a second during a segment) must not re-render this screen.
  const categoryActions = useSkipSegmentsStore(
    (state) => state.categoryActions,
  );
  const setCategoryAction = useSkipSegmentsStore(
    (state) => state.setCategoryAction,
  );

  /**
   * The folder candidates come from the SHIPPED stores rather than a new query:
   * `rootFolders` is what the user configured as their library, and
   * `currentFolderId/Name` is the folder they were last browsing. Both are
   * already hydrated, so opening Settings costs no Drive request.
   */
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const isHydrated = useDriveStore((state) => state.isHydrated);
  const currentFolderId = useDriveStore((state) => state.currentFolderId);
  const currentFolderName = useDriveStore((state) => state.currentFolderName);

  const scopeFolders = buildChapterScopeFolders(
    rootFolders,
    currentFolderId === ROOT_FOLDER_ID
      ? null
      : { id: currentFolderId, name: currentFolderName },
  );

  /**
   * The selected folder, validated against the candidates of THIS render.
   *
   * The stored id is kept raw in state (not pre-validated against a list that is
   * empty on a cold start) and resolved here, so a stored choice survives the
   * first render after boot and disappears only when the folder genuinely is not
   * offered any more.
   */
  const activeAccountId = useActiveAccountId();
  const [scopeAccountId, setScopeAccountId] = useState(activeAccountId);
  const [storedScopeId, setStoredScopeId] = useState<string | null>(() =>
    readStoredChapterFolderId(activeAccountId),
  );
  if (scopeAccountId !== activeAccountId) {
    setScopeAccountId(activeAccountId);
    setStoredScopeId(readStoredChapterFolderId(activeAccountId));
  }
  const selectedFolderId =
    storedScopeId !== null &&
    scopeFolders.some((folder) => folder.id === storedScopeId)
      ? storedScopeId
      : null;

  const scan = useChapterFolderScan();

  const chooseFolder = (folderId: string): void => {
    setStoredScopeId(folderId);
    writeChapterScopeFolder(activeAccountId, folderId);
    // A new scope invalidates the previous folder's summary: it described a
    // DIFFERENT folder, and leaving it up would attribute its counts to the new
    // selection.
    scan.cancel();
  };

  /**
   * The six options are the same for every category, so they are built once per
   * render instead of six times: `OptionDropdown` compares `options` by value
   * only through `find`, but a new array per cell would still allocate six times
   * on every keystroke in another Settings field.
   */
  const actionOptions = SKIP_ACTIONS.map((action) => ({
    value: action,
    label: actionLabel(action),
  }));

  return {
    isSectionOpen,
    setIsSectionOpen,
    categoryActions,
    setCategoryAction,
    isHydrated,
    scopeFolders,
    selectedFolderId,
    chooseFolder,
    scan,
    actionOptions,
  };
}
