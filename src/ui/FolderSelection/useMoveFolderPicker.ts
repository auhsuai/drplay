import { useFolderNavigation } from "./useFolderNavigation";
import { useFolderMoveSearch } from "./useFolderMoveSearch";
import type { FolderItem } from "./folderSelectionHelpers";

// Shared empty remote half for the Move picker: the 3-mode search already
// merges local + remote folder hits into one list, so the legacy "API results"
// section stays empty (stable reference — no new array per render).
const EMPTY_API_RESULTS: FolderItem[] = [];

export function useMoveFolderPicker({
  token,
  initialFolderId,
  initialFolderName,
  initialFolderHistory,
  allowEscapeRoot,
  resolvedAppRoot,
}: {
  token: string;
  initialFolderId: string;
  initialFolderName?: string | undefined;
  initialFolderHistory: { id: string; name: string }[];
  allowEscapeRoot?: boolean | undefined;
  resolvedAppRoot: string | null;
}) {
  const {
    folders,
    isLoading,
    currentFolderId,
    currentFolderName,
    folderHistory,
    handleOpenFolder,
    handleBack,
    handleBreadcrumbClick,
  } = useFolderNavigation({
    token,
    initialFolderId,
    initialFolderName,
    initialFolderHistory,
    allowEscapeRoot,
    resolvedAppRoot,
    ownDriveOnly: true,
  });

  const {
    searchQuery,
    setSearchQuery,
    searchMode,
    setSearchMode,
    folderResults,
    isSearching,
    searchInputRef,
  } = useFolderMoveSearch({ token, folders, currentFolderId });

  return {
    folders,
    isLoading,
    searchQuery,
    setSearchQuery,
    searchMode,
    setSearchMode,
    filteredFolders: folderResults,
    apiSearchResults: EMPTY_API_RESULTS,
    isSearchingApi: isSearching,
    currentFolderId,
    currentFolderName,
    folderHistory,
    handleOpenFolder,
    handleBack,
    handleBreadcrumbClick,
    searchInputRef,
  };
}
