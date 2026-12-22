import React from "react";
import { ArrowLeft, X, Search, FolderPlus, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MY_DRIVE_TAB, VIRTUAL_ROOT_NAME } from "../../../utils/driveConstants";
import { useHorizontalScroll } from "../../../hooks/useHorizontalScroll";
import type { SearchMode } from "../../../hooks/useDriveSearch";
import { UploadButton } from "../../components/UploadButton";
import {
  SEARCH_MODE_LABEL_KEY,
  SearchModeIcon,
} from "../../components/SearchModeDropdown";
import { SearchSettingsPanel } from "./SearchSettingsPanel";

const TEMP_MODE_HOLD_MS = 1400;
const TEMP_MODE_FADE_MS = 150;
// Owner-approved 2026-12-22: 400px default that shrinks fluidly to 320px on
// narrow windows and grows to 440px at lg on focus. The reduced-motion variant
// drops the width transition.
const SEARCH_INPUT_WIDTH_CLASSES =
  "w-[clamp(320px,40vw,400px)] lg:focus:w-[440px]";

interface TempSearchMode {
  readonly mode: SearchMode;
  readonly phase: "visible" | "fading";
  readonly reducedMotion: boolean;
  readonly tick: number;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

interface TopNavigationBarProps {
  isSelectionMode: boolean;
  selectedCount: number;
  onClearSelection: () => void;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  // Omnibox keyboard activation: called on Enter while the search input is
  // focused; returns true when a go-to row consumed the key.
  onSearchEnter?: (() => boolean) | undefined;
  // Search mode selector (S2): absent/undefined keeps the plain decorative
  // Search icon (other call sites and tests unaffected).
  searchMode?: SearchMode | undefined;
  onSelectSearchMode?: (mode: SearchMode) => void;
  // Sorting is owned by the FileListHeader column row now; these two stay in
  // the interface because MainContent/TabContentRouter still thread the same
  // sortOption + onSortChange chain (the header consumes them directly).
  sortOption: string;
  onSortChange?: ((option: string) => void) | undefined;
  token: string | null;
  onNewFolderClick: () => void;
  // false hides the New Folder action (virtual root: no real parent folder).
  showNewFolderButton?: boolean;
  // Retained for call-site compatibility (previously drove the removed
  // SortDropdown's first-frame arrow animation; no consumer inside this
  // component anymore — do not remove without updating MainContent).
  isInitialMount: React.RefObject<boolean>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  // Optional header-leading slot rendered immediately left of the Search box
  // (virtual-root source filter icons).
  sourceFilterBar?: React.ReactNode;
}

export function TopNavigationBar({
  isSelectionMode,
  selectedCount,
  onClearSelection,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  onBreadcrumbClick,
  searchQuery,
  onSearchChange,
  onSearchEnter,
  searchMode,
  onSelectSearchMode,
  token,
  onNewFolderClick,
  showNewFolderButton = true,
  searchInputRef,
  sourceFilterBar,
}: TopNavigationBarProps) {
  const { t } = useTranslation();
  const isComposingRef = React.useRef(false);
  const [isSettingsOpen, setIsSettingsOpen] = React.useState(false);
  const settingsTriggerRef = React.useRef<HTMLButtonElement>(null);
  const closeSettings = React.useCallback(() => {
    setIsSettingsOpen(false);
  }, []);
  const [tempMode, setTempMode] = React.useState<TempSearchMode | null>(null);
  const previousSearchModeRef = React.useRef<SearchMode | undefined>(
    searchMode,
  );

  // Ctrl+D and the panel radios both change the searchMode prop. Mirror that
  // change as a short gear-button feedback: show the new mode icon at once,
  // hold ~1.4 s, then fade back over 150 ms. Re-running on the next mode change
  // clears the old timers, so rapid presses switch straight to the newest icon
  // with no flicker back to the gear and no queued animations.
  React.useEffect(() => {
    if (searchMode === undefined) {
      previousSearchModeRef.current = undefined;
      return;
    }
    const previous = previousSearchModeRef.current;
    previousSearchModeRef.current = searchMode;
    if (previous === undefined || previous === searchMode) return;

    const reducedMotion = prefersReducedMotion();
    setTempMode((prev) => ({
      mode: searchMode,
      phase: "visible",
      reducedMotion,
      tick: (prev?.tick ?? 0) + 1,
    }));

    let fadeTimer: ReturnType<typeof setTimeout> | null = null;
    const holdTimer = setTimeout(() => {
      setTempMode((prev) =>
        prev === null ? null : { ...prev, phase: "fading" },
      );
      fadeTimer = setTimeout(() => {
        setTempMode(null);
      }, TEMP_MODE_FADE_MS);
    }, TEMP_MODE_HOLD_MS);
    return () => {
      clearTimeout(holdTimer);
      if (fadeTimer !== null) clearTimeout(fadeTimer);
    };
  }, [searchMode]);

  const currentModeLabel =
    searchMode === undefined ? "" : t(SEARCH_MODE_LABEL_KEY[searchMode]);
  const settingsLabel = `${t("search.settings_title")}: ${currentModeLabel}`;

  // Wheel + drag horizontal scroll — shared with the picker breadcrumb
  // (useHorizontalScroll). Disabled while the selection bar replaces the
  // breadcrumb (no container to attach to).
  // Key from the current path: a primitive so its identity is stable across
  // unrelated rerenders (React compares it with Object.is, so a fresh array
  // literal would re-fire the effect on every render and fight the user's
  // drag). It carries the full ancestry plus the current name, not just the
  // depth: entering a subfolder grows the history, Back shrinks it, and a
  // lateral jump (e.g. /A/Music → /B/Music) keeps the depth and name but
  // changes the ids — all three move the key.
  const breadcrumbScrollToEndKey = `${folderHistory
    .map((folder) => folder.id)
    .join("/")}|${currentFolderName}`;
  const breadcrumbRef = useHorizontalScroll(!isSelectionMode, {
    scrollToEndKey: breadcrumbScrollToEndKey,
  });

  // Why: the breadcrumb stores the raw root-folder label (MY_DRIVE_TAB) from
  // the Drive state; translate it for display so the breadcrumb matches the
  // sidebar's localized "My Drive" entry. Non-root folder names are untouched.
  const displayFolderName = (name: string): string => {
    if (name === MY_DRIVE_TAB) return t("drive.my_drive");
    if (name === VIRTUAL_ROOT_NAME) return t("drive.root_folders");
    return name;
  };

  // Search settings gear (P4): replacing the old mode dropdown, the left
  // gutter now shows a gear that opens the search settings panel (mode,
  // advanced filters, display slot, filter reference). The trigger keeps the
  // old ~28px footprint and z-10 gutter stacking (the "icon vanishes when the
  // input gets focus/Ctrl+F" regression), and its accessible name/title always
  // carries the CURRENT mode. A mode change (Ctrl+D or panel selection) briefly
  // swaps the gear for that mode's icon before fading back. The decorative
  // magnifier survives only for callers that do not wire the mode props.

  return (
    // Visual-only -2px nudge (relative + -top-0.5, not a negative margin):
    // the toolbar paints 2px higher while normal flow is untouched, so the
    // FileListHeader row below keeps its exact position and mt-2 spacing.
    <div className="relative -top-0.5 flex items-center justify-between gap-4">
      {isSelectionMode ? (
        <div className="flex items-center gap-2 text-sm font-medium animate-in fade-in slide-in-from-left-4 duration-300 flex-1 min-w-0">
          <button
            onClick={onClearSelection}
            aria-label={t("common.exit_selection")}
            className="p-1.5 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors mr-2 shrink-0"
          >
            <X className="w-5 h-5 text-gray-700 dark:text-gray-300" />
          </button>
          <span className="text-gray-900 dark:text-white px-2 py-1 font-semibold text-lg truncate">
            {t("drive.items_selected", { count: selectedCount })}
          </span>
        </div>
      ) : (
        <div className="flex items-center gap-2 text-sm font-medium flex-1 min-w-0">
          <button
            onClick={onBack}
            disabled={!hasHistory}
            aria-label={t("common.back")}
            className="p-1.5 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30 disabled:hover:bg-transparent transition-colors shrink-0"
          >
            <ArrowLeft className="w-5 h-5 text-gray-700 dark:text-gray-300" />
          </button>

          <div
            ref={breadcrumbRef}
            className="flex items-center overflow-x-auto whitespace-nowrap hide-scrollbar flex-1 min-w-0 cursor-grab active:cursor-grabbing"
          >
            {folderHistory.map((folder, index) => (
              <div key={folder.id} className="flex items-center shrink-0">
                <span className="text-gray-400 mx-1">/</span>
                <button
                  onClick={() => {
                    onBreadcrumbClick(folder.id, folder.name, index);
                  }}
                  className="cursor-pointer text-gray-500 dark:text-gray-400 hover:text-brand-text transition-colors truncate max-w-[150px]"
                  title={displayFolderName(folder.name)}
                >
                  {displayFolderName(folder.name)}
                </button>
              </div>
            ))}
            <div className="flex items-center shrink-0">
              {folderHistory.length > 0 && (
                <span className="text-gray-400 mx-1">/</span>
              )}
              <span
                className="text-gray-900 dark:text-white px-2 py-1 font-semibold truncate max-w-[200px]"
                title={displayFolderName(currentFolderName)}
              >
                {displayFolderName(currentFolderName)}
              </span>
            </div>
          </div>
        </div>
      )}

      {!isSelectionMode && (
        <div className="flex items-center gap-3 shrink-0">
          {sourceFilterBar}
          {/* Search Input */}
          <div className="relative">
            {searchMode !== undefined && onSelectSearchMode !== undefined ? (
              <>
                <button
                  ref={settingsTriggerRef}
                  type="button"
                  aria-label={settingsLabel}
                  title={settingsLabel}
                  aria-haspopup="dialog"
                  aria-expanded={isSettingsOpen}
                  data-testid="search-settings-trigger"
                  onClick={() => {
                    setIsSettingsOpen((open) => !open);
                  }}
                  className="z-10 absolute left-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-7 h-7 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors focus:outline-none focus:ring-2 focus:ring-brand-primary/40"
                >
                  {tempMode === null ? (
                    <Settings
                      className="w-4 h-4 text-gray-400"
                      aria-hidden="true"
                    />
                  ) : (
                    <>
                      {tempMode.phase === "fading" ? (
                        <Settings
                          className="w-4 h-4 text-gray-400"
                          aria-hidden="true"
                        />
                      ) : null}
                      <span
                        key={`${tempMode.mode}:${String(tempMode.tick)}`}
                        data-testid="search-settings-temp-mode"
                        data-mode={tempMode.mode}
                        data-phase={tempMode.phase}
                        className={`absolute inset-0 flex items-center justify-center ${
                          tempMode.phase === "fading"
                            ? "search-mode-icon-fading"
                            : tempMode.reducedMotion
                              ? "search-mode-icon-enter-reduced"
                              : "search-mode-icon-enter"
                        }`}
                      >
                        <SearchModeIcon mode={tempMode.mode} />
                      </span>
                    </>
                  )}
                </button>
                {isSettingsOpen ? (
                  <SearchSettingsPanel
                    searchMode={searchMode}
                    onSelectSearchMode={onSelectSearchMode}
                    searchQuery={searchQuery}
                    onSearchChange={onSearchChange}
                    triggerRef={settingsTriggerRef}
                    onClose={closeSettings}
                  />
                ) : null}
              </>
            ) : (
              // z-10 pins the icon above the input's own paint. Without it the
              // focused input (focus ring box-shadow render on WebView2 154)
              // could repaint over the positioned-but-unstacked icon — the
              // "magnifier vanishes on click/Ctrl+F" regression. z-auto loses
              // that race; an explicit stacking wins it unconditionally.
              <Search className="z-10 w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
            )}
            <input
              ref={searchInputRef}
              type="text"
              placeholder={t("omnibox.placeholder")}
              aria-label={t("omnibox.placeholder")}
              spellCheck={false}
              value={searchQuery}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || onSearchEnter === undefined) return;
                if (isComposingRef.current || e.nativeEvent.isComposing) {
                  // IME owns this Enter: keep the window-level shortcut from
                  // activating the go-to row as if it were a plain Enter.
                  e.stopPropagation();
                  return;
                }
                if (e.defaultPrevented) return;
                if (onSearchEnter()) e.preventDefault();
              }}
              onChange={(e) => {
                onSearchChange(e.target.value);
              }}
              className={`${SEARCH_INPUT_WIDTH_CLASSES} pl-9 pr-3 py-1.5 text-sm font-medium bg-gray-100 dark:bg-[#1a1b1e] text-gray-900 dark:text-gray-100 rounded-lg outline-none focus:ring-2 focus:ring-brand-primary/50 border border-transparent focus:border-transparent transition-all motion-reduce:transition-none placeholder:text-gray-400`}
            />
            {searchQuery && (
              <button
                onClick={() => {
                  onSearchChange("");
                }}
                aria-label={t("common.clear_search")}
                className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Sorting lives in the FileListHeader column row now — the old
              SortDropdown was removed app-wide (My Drive and the Recent full
              views both sort through their FileListHeader instances). */}
          {/* Action cluster, right to left by frequency: New Folder, then the
              icon-only Upload. Both share ONE visibility rule (`token &&
              showNewFolderButton`): in the virtual root there is no real
              parent folder, so neither "create a folder here" nor "upload into
              this folder" has a target — hiding one and showing the other
              would advertise a dead action. The existing `gap-3` on the
              cluster is the spacing between them; no layout change is needed. */}
          {token && showNewFolderButton && (
            <button
              onClick={onNewFolderClick}
              aria-label={t("drive.new_folder")}
              className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-white bg-brand-primary hover:bg-brand-hover rounded-lg transition-colors shadow-sm active:scale-95"
            >
              <FolderPlus className="w-4 h-4" />
              <span className="hidden sm:inline">{t("drive.new_folder")}</span>
            </button>
          )}
          {token && showNewFolderButton && <UploadButton />}
        </div>
      )}
    </div>
  );
}
