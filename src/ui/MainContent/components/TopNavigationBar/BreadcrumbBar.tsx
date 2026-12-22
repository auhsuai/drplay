import { ArrowLeft, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  MY_DRIVE_TAB,
  VIRTUAL_ROOT_NAME,
} from "../../../../utils/driveConstants";
import { useHorizontalScroll } from "../../../../hooks/useHorizontalScroll";

interface BreadcrumbBarProps {
  isSelectionMode: boolean;
  selectedCount: number;
  onClearSelection: () => void;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
}

export function BreadcrumbBar({
  isSelectionMode,
  selectedCount,
  onClearSelection,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  onBreadcrumbClick,
}: BreadcrumbBarProps) {
  const { t } = useTranslation();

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

  return isSelectionMode ? (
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
  );
}
