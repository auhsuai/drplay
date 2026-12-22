import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { ArrowLeft, Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { FolderDialogHeader } from "../components/FolderDialogHeader";
import { ModalPortal } from "../components/ModalPortal";
import { ROOT_FOLDER_ID, VIRTUAL_ROOT_ID } from "../../utils/driveConstants";
import { ROOT_FOLDER_KEY } from "../../utils/storageKeys";
import { getActiveAccountId } from "../../utils/activeAccount";
import { readScopedValue } from "../../utils/accountScopedStorage";
import { useFolderPicker } from "./useFolderPicker";
import { useMoveFolderPicker } from "./useMoveFolderPicker";
import { FolderGrid } from "./FolderGrid";
import { FolderBreadcrumb } from "./FolderBreadcrumb";
import { FolderSearchInput } from "./FolderSearchInput";
import { DEBUG_EVENTS, onDebugEvent } from "../debug/debugEvents";
import { useDisplayFilteredFolders } from "../../hooks/useDisplayFilteredItems";
import type { SearchMode } from "../../hooks/useDriveSearch";
import type { FolderItem } from "./folderSelectionHelpers";

interface FolderSelectionScreenProps {
  token: string;
  onSelectFolder: (folderId: string) => void;
  onSelectFolderWithName?: (folderId: string, folderName: string) => void;
  onCancel?: (() => void) | undefined; // Optional cancel for when called from Settings
  initialFolderId?: string;
  initialFolderName?: string | undefined;
  initialFolderHistory?: { id: string; name: string }[] | undefined;
  title?: string;
  subtitle?: string;
  appRootFolder?: string | null;
  allowEscapeRoot?: boolean;
  // Root selection (first run / Settings / per-slot) must start at the REAL
  // Drive root: the saved app root belongs to the previous configuration and
  // would silently redirect the picker into it, mislabeling it "My Drive".
  startAtDriveRoot?: boolean;
  // Move dialogs only (single-row Move + bulk move) opt into the main search's
  // 3-mode search (global/recursive/folder) + mode control. Root pickers keep
  // the legacy single-scope folder search untouched.
  searchModesEnabled?: boolean;
}

// Body attribute flag marking that a move picker is mounted. The picker's
// navigation state lives deep inside per-row MoreMenu state, so ancestors
// (MainContent) cannot see it through props — they read this flag to stand
// down their own Backspace handler and avoid a double navigation. Single
// source of truth: set on mount, removed on unmount below. (An attribute
// instead of dataset: set/remove/hasAttribute keeps the linter's
// no-dynamic-delete rule happy.)
export const MOVE_PICKER_OPEN_ATTR = "data-move-picker-open";

interface FolderPickerView {
  isLoading: boolean;
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  filteredFolders: FolderItem[];
  apiSearchResults: FolderItem[];
  isSearchingApi: boolean;
  searchMode?: SearchMode | undefined;
  setSearchMode?: ((mode: SearchMode) => void) | undefined;
  currentFolderId: string;
  currentFolderName: string;
  folderHistory: { id: string; name: string }[];
  handleOpenFolder: (
    folderId: string,
    folderName: string,
    parentId?: string,
  ) => void;
  handleBack: () => void | Promise<void>;
  handleBreadcrumbClick: (index: number) => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
}

interface FolderSelectionDialogProps extends FolderSelectionScreenProps {
  picker: FolderPickerView;
  resolvedAppRoot: string | null;
  searchModesEnabled: boolean;
}

// Resolve appRootFolder from props or localStorage.
// localStorage access can throw SecurityError (storage blocked by policy — see
// MDN Window.localStorage), so the read is guarded and falls back to null (same
// as a missing key). Root selection skips the read entirely: the stored root is
// the folder being replaced, never a valid start point.
function resolveAppRootFolder(
  startAtDriveRoot: boolean,
  appRootFolder: string | null | undefined,
): string | null {
  let storedAppRoot: string | null = null;
  if (!startAtDriveRoot) {
    storedAppRoot = readScopedValue(
      ROOT_FOLDER_KEY,
      getActiveAccountId(),
      "root-folder-read",
      "FolderSelectionScreen",
    );
  }
  return startAtDriveRoot ? null : appRootFolder || storedAppRoot;
}

function FolderSelectionDialog({
  picker,
  resolvedAppRoot,
  searchModesEnabled,
  onSelectFolder,
  onSelectFolderWithName,
  onCancel,
  title,
  subtitle,
  allowEscapeRoot = false,
}: FolderSelectionDialogProps) {
  const { t } = useTranslation();

  // DEV-only debug trigger (Ctrl+Shift+D panel → "Empty states"): the folder
  // data comes from useFolderPicker (not settable from outside), so a local
  // flag overrides the props handed to FolderGrid instead. onDebugEvent
  // no-ops in production builds; the listener never runs there.
  const [debugForceEmpty, setDebugForceEmpty] = useState(false);

  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.FOLDERS_EMPTY, () => {
      setDebugForceEmpty(true);
    });
  }, []);

  // DEV-only debug trigger (Ctrl+Shift+D panel → "Loading / MainContent"):
  // forces the folder grid skeleton through the same prop-override pattern as
  // the FOLDERS_EMPTY trigger above. onDebugEvent no-ops in production builds;
  // the listener never runs there.
  const [debugForceLoading, setDebugForceLoading] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const [isSearchModeMenuOpen, setIsSearchModeMenuOpen] = useState(false);

  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.SKELETON, (detail) => {
      if (detail.target === "folders") {
        setDebugForceLoading(true);
      }
    });
  }, []);

  const {
    isLoading,
    searchQuery,
    setSearchQuery,
    filteredFolders,
    apiSearchResults,
    isSearchingApi,
    searchMode,
    setSearchMode,
    currentFolderId,
    currentFolderName,
    folderHistory,
    handleOpenFolder,
    handleBack,
    handleBreadcrumbClick,
    searchInputRef,
  } = picker;
  const visibleFilteredFolders = useDisplayFilteredFolders(
    filteredFolders,
    currentFolderId,
  );
  const visibleApiSearchResults = useDisplayFilteredFolders(
    apiSearchResults,
    currentFolderId,
  );

  // Announce this picker's presence to ancestor views (see flag contract
  // above). Every instance (bulk-move, per-row move, setup gates) sets it —
  // only one picker is ever mounted at a time, so a plain set/delete pair
  // cannot leak a stale flag.
  useEffect(() => {
    document.body.setAttribute(MOVE_PICKER_OPEN_ATTR, "true");
    return () => {
      document.body.removeAttribute(MOVE_PICKER_OPEN_ATTR);
    };
  }, []);

  // Backspace steps back one UI level inside the picker: pop the picker's own
  // history (or walk to the Drive parent, same as the toolbar Back button),
  // and close the picker when already at its root. Shared guards: editable
  // focus (Backspace deletes text there), modifier chords, in-flight load.
  // While the search-mode menu is open it owns interaction, so Backspace must
  // not navigate/close behind the menu.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Backspace") return;
      if (isSearchModeMenuOpen) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const active = document.activeElement;
      const focusedEditable =
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable);
      if (focusedEditable) return;
      if (isLoading) return;
      const atPickerRoot =
        folderHistory.length === 0 &&
        (currentFolderId === ROOT_FOLDER_ID ||
          currentFolderId === VIRTUAL_ROOT_ID ||
          (!allowEscapeRoot && currentFolderId === resolvedAppRoot));
      if (atPickerRoot) {
        onCancel?.();
        return;
      }
      void handleBack();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    folderHistory,
    handleBack,
    onCancel,
    isLoading,
    currentFolderId,
    resolvedAppRoot,
    allowEscapeRoot,
    isSearchModeMenuOpen,
  ]);

  // Escape closes the picker (first-run setup gates have no onCancel: the
  // press is swallowed anyway — nothing behind the overlay may react).
  // Window CAPTURE: the picker is the innermost overlay, so it must swallow
  // the press before the drawer (window bubble) and menu (document bubble)
  // layers. Staged like the queue search (QSI-1): a press inside a non-empty
  // search field only clears it and keeps the picker open; every other
  // press cancels. This is the single source of truth for Esc inside the
  // picker — the duplicate branch in useFolderPicker was removed. While the
  // search-mode menu is open, the menu owns Escape (OptionDropdown capture
  // closes the menu and stops propagation), so the picker stands down.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isSearchModeMenuOpen) return;
      e.stopPropagation();
      if (
        document.activeElement === searchInputRef.current &&
        searchQuery.trim() !== ""
      ) {
        searchInputRef.current?.blur();
        setSearchQuery("");
        return;
      }
      onCancel?.();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [
    onCancel,
    searchQuery,
    setSearchQuery,
    searchInputRef,
    isSearchModeMenuOpen,
  ]);

  // APG dialog-modal (WAI-ARIA): focus moves into the dialog on open and
  // returns to the invoker (row ⋯ trigger or the toolbar bulk-move button)
  // when the picker unmounts. Deliberately ONE effect: splitting the
  // snapshot into a second effect would let it observe the dialog itself as
  // the invoker (TrashScreen trap). The per-row path opens from a menu item
  // whose unmount already moved focus to body, so this restores nothing
  // there — MoreMenu's onCancel re-focuses its trigger; the bulk path keeps
  // the toolbar button mounted, so it is restored here.
  useEffect(() => {
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    dialogRef.current?.focus();
    return () => {
      if (
        invoker &&
        invoker !== document.body &&
        invoker !== document.documentElement &&
        invoker.isConnected
      ) {
        invoker.focus();
      }
    };
  }, []);

  // APG dialog-modal focus containment: Tab/Shift+Tab must not reach the UI
  // behind the overlay (mirrors ImageCropperModal). Focusables are queried at
  // keydown time because the folder grid re-renders while navigating — a
  // cached list would go stale. Grid cards carry tabIndex=0, so the
  // [tabindex] clause keeps them in the cycle; the dialog container itself
  // (tabIndex -1) is excluded and treated as a boundary.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      const insideDialog = dialog.contains(active);
      if (e.shiftKey) {
        if (!insideDialog || active === first || active === dialog) {
          e.preventDefault();
          last.focus();
        }
      } else if (!insideDialog || active === last || active === dialog) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
        role="presentation"
        onClick={(e) => {
          // Only close when the backdrop itself (not the dialog) is clicked.
          if (e.target === e.currentTarget && onCancel) onCancel();
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="folder-selection-title"
          tabIndex={-1}
          className="bg-white dark:bg-[#121212] w-full max-w-3xl h-[75vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden"
        >
          {/* Header */}
          <FolderDialogHeader
            titleId="folder-selection-title"
            title={title || t("folder_selection.select_root")}
            subtitle={subtitle || t("folder_selection.select_music_folder")}
            onCancel={onCancel}
          />

          {/* Toolbar / Breadcrumb / Search */}
          <div className="px-6 py-3 flex items-center gap-2 shrink-0 bg-gray-50/50 dark:bg-[#1a1b1e]/50">
            <button
              onClick={() => {
                void handleBack();
              }}
              disabled={
                folderHistory.length === 0 &&
                (currentFolderId === ROOT_FOLDER_ID ||
                  currentFolderId === VIRTUAL_ROOT_ID ||
                  (!allowEscapeRoot && currentFolderId === resolvedAppRoot))
              }
              className="p-1.5 rounded-full hover:bg-gray-200 dark:hover:bg-gray-800 disabled:opacity-30 transition-colors shrink-0"
            >
              <ArrowLeft className="w-4 h-4 text-gray-700 dark:text-gray-300" />
            </button>

            <FolderBreadcrumb
              folderHistory={folderHistory}
              currentFolderName={currentFolderName}
              onBreadcrumbClick={handleBreadcrumbClick}
            />

            <FolderSearchInput
              value={searchQuery}
              onChange={setSearchQuery}
              inputRef={searchInputRef}
              searchMode={searchModesEnabled ? searchMode : undefined}
              onSelectSearchMode={
                searchModesEnabled ? setSearchMode : undefined
              }
              onSearchModeOpenChange={
                searchModesEnabled ? setIsSearchModeMenuOpen : undefined
              }
            />
          </div>

          {/* Folder List */}
          <FolderGrid
            isLoading={
              debugForceLoading ? true : debugForceEmpty ? false : isLoading
            }
            isSearchingApi={isSearchingApi}
            searchQuery={searchQuery}
            filteredFolders={debugForceEmpty ? [] : visibleFilteredFolders}
            apiSearchResults={debugForceEmpty ? [] : visibleApiSearchResults}
            onOpenFolder={handleOpenFolder}
            unifiedSearch={searchModesEnabled}
          />

          {/* Footer Actions */}
          <div className="px-6 py-4 flex items-center justify-end gap-3 shrink-0">
            {onCancel && (
              <button
                onClick={onCancel}
                className="px-5 py-2.5 rounded-xl text-sm font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors"
              >
                {t("folder_selection.cancel")}
              </button>
            )}
            <button
              onClick={() => {
                if (currentFolderId === VIRTUAL_ROOT_ID) return;
                if (onSelectFolderWithName) {
                  onSelectFolderWithName(currentFolderId, currentFolderName);
                  return;
                }
                onSelectFolder(currentFolderId);
              }}
              disabled={currentFolderId === VIRTUAL_ROOT_ID}
              className="flex items-center gap-2 bg-brand-primary hover:bg-brand-hover text-white px-5 py-2.5 rounded-xl text-sm font-medium transition-all transform active:scale-[0.98] shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Check className="w-4 h-4" />
              {t("folder_selection.choose_folder")}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

function LegacyFolderSelectionScreen(props: FolderSelectionScreenProps) {
  const { t } = useTranslation();
  const {
    token,
    initialFolderId = ROOT_FOLDER_ID,
    initialFolderName,
    initialFolderHistory = [],
    allowEscapeRoot = false,
    startAtDriveRoot = false,
    appRootFolder,
  } = props;
  const resolvedAppRoot = resolveAppRootFolder(startAtDriveRoot, appRootFolder);
  const picker = useFolderPicker({
    token,
    initialFolderId,
    // Root selection forces the Drive-root label: the hook derives both the
    // initial and breadcrumb-root names from this value, so id and label
    // describe the same folder even when the caller passes a stale name.
    initialFolderName: startAtDriveRoot
      ? t("drive.my_drive")
      : initialFolderName,
    initialFolderHistory,
    allowEscapeRoot,
    resolvedAppRoot,
  });
  return (
    <FolderSelectionDialog
      {...props}
      picker={picker}
      resolvedAppRoot={resolvedAppRoot}
      searchModesEnabled={false}
    />
  );
}

function MoveFolderSelectionScreen(props: FolderSelectionScreenProps) {
  const { t } = useTranslation();
  const {
    token,
    initialFolderId = ROOT_FOLDER_ID,
    initialFolderName,
    initialFolderHistory = [],
    allowEscapeRoot = false,
    startAtDriveRoot = false,
    appRootFolder,
  } = props;
  const resolvedAppRoot = resolveAppRootFolder(startAtDriveRoot, appRootFolder);
  const picker = useMoveFolderPicker({
    token,
    initialFolderId,
    initialFolderName: startAtDriveRoot
      ? t("drive.my_drive")
      : initialFolderName,
    initialFolderHistory,
    allowEscapeRoot,
    resolvedAppRoot,
  });
  return (
    <FolderSelectionDialog
      {...props}
      picker={picker}
      resolvedAppRoot={resolvedAppRoot}
      searchModesEnabled={true}
    />
  );
}

export function FolderSelectionScreen(props: FolderSelectionScreenProps) {
  if (props.searchModesEnabled === true) {
    return <MoveFolderSelectionScreen {...props} />;
  }
  return <LegacyFolderSelectionScreen {...props} />;
}
