import { Search, LoaderCircle, Folder, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SkeletonRowList } from "../components/Skeleton";
import { SkeletonTransition } from "../components/SkeletonTransition";
import { searchLoadingIndicator } from "../MainContent/utils/searchStatus";
import { groupSearchResults } from "../../search/groupSearchResults";
import { FolderCard } from "./FolderCard";
import type { FolderItem } from "./folderSelectionHelpers";

const TREE_INDENT_STEP_PX = 24;
const TREE_RAIL_OFFSET_PX = 7;
const TREE_GUIDE_CLASS =
  "absolute top-0 bottom-0 border-l-2 border-gray-200 dark:border-[#2f3036]";

function EmptyState({
  icon: Icon,
  label,
}: {
  icon: LucideIcon;
  label: string;
}) {
  return (
    <div className="text-center py-20 text-gray-500">
      <Icon className="w-12 h-12 mx-auto mb-3 opacity-30" />
      <h3 className="text-lg font-medium mb-1 text-gray-900 dark:text-gray-200">
        {label}
      </h3>
    </div>
  );
}

/** Search-only folder list: parents followed by their ranked, indented children. */
function FolderSearchTree({
  folders,
  folderKey,
  onOpenFolder,
}: {
  folders: FolderItem[];
  folderKey: (folder: FolderItem) => string;
  onOpenFolder: (folder: FolderItem) => void;
}) {
  const entries = groupSearchResults(folders, () => true);
  return (
    <div className="flex flex-col" data-testid="folder-search-tree">
      {entries.map(({ item, depth }) => {
        const hasParent = depth > 0;
        return (
          <div
            key={folderKey(item)}
            data-folder-tree-row=""
            data-tree-depth={hasParent ? depth : undefined}
            className="relative pb-3"
            style={
              hasParent
                ? {
                    paddingLeft: `${String(depth * TREE_INDENT_STEP_PX)}px`,
                  }
                : undefined
            }
          >
            {hasParent && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0"
                style={{ width: `${String(depth * TREE_INDENT_STEP_PX)}px` }}
              >
                {Array.from({ length: depth }, (_, level) => (
                  <span
                    key={level}
                    data-tree-guide=""
                    className={TREE_GUIDE_CLASS}
                    style={{
                      left: `${String(level * TREE_INDENT_STEP_PX + TREE_RAIL_OFFSET_PX)}px`,
                    }}
                  />
                ))}
              </div>
            )}
            <FolderCard
              folder={item}
              onClick={() => {
                onOpenFolder(item);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

export function FolderGrid({
  isLoading,
  isSearchingApi,
  searchQuery,
  filteredFolders,
  apiSearchResults,
  onOpenFolder,
  unifiedSearch = false,
}: {
  isLoading: boolean;
  isSearchingApi: boolean;
  searchQuery: string;
  filteredFolders: FolderItem[];
  apiSearchResults: FolderItem[];
  onOpenFolder: (
    folderId: string,
    folderName: string,
    parentId?: string,
  ) => void;
  /** Move 3-mode search: results are already one merged folder-only list. */
  unifiedSearch?: boolean;
}) {
  const { t } = useTranslation();
  // Source-aware card key: a Drive and a non-Drive hit sharing a raw id must
  // not collapse into one React key.
  const folderKey = (folder: FolderItem): string =>
    `${folder.sourceKind ?? "google"}:${folder.id}`;
  const openFolder = (folder: FolderItem): void => {
    onOpenFolder(folder.id, folder.name, folder.parentId);
  };
  const hasQuery = searchQuery.trim() !== "";
  const showLegacyApiSection = apiSearchResults.length > 0 || isSearchingApi;

  return (
    <div className="flex-1 overflow-y-auto p-6 bg-white dark:bg-[#121212]">
      <SkeletonTransition
        loading={isLoading && !isSearchingApi}
        className="h-full"
        skeletonClassName="h-full"
        data-testid="folder-grid-transition"
        skeleton={
          // Skeleton container mirrors the real grid classes (see the two
          // branches below) — no h-full/auto-rows-fr, which would stretch each
          // row to split the list height and make items ~3x taller than a card.
          <div role="status" aria-label={t("loading")} className="h-full">
            <SkeletonRowList
              rows={6}
              variant="folder"
              containerClassName="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 editor-stagger-rows"
            />
          </div>
        }
      >
        {unifiedSearch ? (
          hasQuery ? (
            filteredFolders.length === 0 && !isSearchingApi ? (
              <EmptyState
                icon={Search}
                label={t("folder_selection.no_matching_folders")}
              />
            ) : (
              <div className="flex flex-col">
                <FolderSearchTree
                  folders={filteredFolders}
                  folderKey={folderKey}
                  onOpenFolder={openFolder}
                />
                {isSearchingApi && searchLoadingIndicator(t, "py-4")}
              </div>
            )
          ) : filteredFolders.length === 0 && !isLoading ? (
            <EmptyState icon={Folder} label={t("drive.no_folders")} />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 editor-stagger-rows">
              {filteredFolders.map((folder) => (
                <FolderCard
                  key={folderKey(folder)}
                  folder={folder}
                  onClick={() => {
                    openFolder(folder);
                  }}
                />
              ))}
            </div>
          )
        ) : hasQuery ? (
          filteredFolders.length === 0 &&
          apiSearchResults.length === 0 &&
          !isSearchingApi ? (
            // Search-empty ≠ folder-empty: "No folders here." implied the folder
            // is empty, but it may be full of folders that simply do not match.
            <EmptyState
              icon={Search}
              label={t("folder_selection.no_matching_folders")}
            />
          ) : (
            <div className="flex flex-col">
              <FolderSearchTree
                folders={filteredFolders}
                folderKey={folderKey}
                onOpenFolder={openFolder}
              />
              {filteredFolders.length > 0 && showLegacyApiSection && (
                <div className="text-[11px] font-bold text-gray-400 uppercase tracking-wider pt-2 pb-1">
                  {t("folder_selection.from_subfolders")}
                </div>
              )}
              {apiSearchResults.length > 0 && (
                <FolderSearchTree
                  folders={apiSearchResults}
                  folderKey={folderKey}
                  onOpenFolder={openFolder}
                />
              )}
              {isSearchingApi && (
                <div className="flex items-center justify-center gap-2 py-4 text-sm text-gray-400">
                  <LoaderCircle className="w-4 h-4 animate-spin" />
                  {t("folder_selection.searching_deeper")}
                </div>
              )}
            </div>
          )
        ) : filteredFolders.length === 0 && !isLoading ? (
          <EmptyState icon={Folder} label={t("drive.no_folders")} />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 editor-stagger-rows">
            {filteredFolders.map((folder) => (
              <FolderCard
                key={folderKey(folder)}
                folder={folder}
                onClick={() => {
                  openFolder(folder);
                }}
              />
            ))}
          </div>
        )}
      </SkeletonTransition>
    </div>
  );
}
