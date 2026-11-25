import {
  SquareCheckBig,
  Download,
  FolderOutput,
  ListPlus,
  LoaderCircle,
  SkipForward,
  Trash2,
} from "lucide-react";
import type { Track } from "../../../types";
import type { DriveItem } from "../../../types";
import { emitPlayerUi } from "../../../player/playerUiBus";
import { MENU_ITEM_BASE_CLASS, MENU_ITEM_DELETE_CLASS } from "./constants";
import { MoreMenuItem } from "./MoreMenuItem";

interface DefaultMenuItemsProps {
  track?: Track | undefined;
  driveItem?: DriveItem | undefined;
  token?: string | null | undefined;
  handleDownloadClick: (
    e: React.MouseEvent,
    track: Track | undefined,
    setIsOpen: (o: boolean) => void,
  ) => void;
  handleAddToQueueClick: (
    e: React.MouseEvent,
    driveItem: DriveItem | undefined,
    track: Track | undefined,
    token: string | null | undefined,
    setIsOpen: (o: boolean) => void,
    onClose?: () => void,
  ) => void;
  isAddingToQueue?: boolean | undefined;
  openDeleteConfirm: (item: DriveItem) => void;
  setIsOpen: (open: boolean) => void;
  onClose?: (() => void) | undefined;
  onSelectMultiple?: (() => void) | undefined;
  isBulkSelected?: boolean | undefined;
  onBulkMoveClick?: (() => void) | undefined;
  onBulkDeleteClick?: (() => void) | undefined;
  /** Download the whole current selection. Only the explorer rows wire
   * this; when it is present and this row is bulk-selected, Download
   * downloads the selection instead of just this track — the same rule
   * Move/Delete already follow. */
  onBulkDownloadClick?: (() => void) | undefined;
  setShowMoveScreen: (value: boolean) => void;
  t: import("i18next").TFunction;
}

export function DefaultMenuItems({
  track,
  driveItem,
  token,
  handleDownloadClick,
  handleAddToQueueClick,
  isAddingToQueue,
  openDeleteConfirm,
  setIsOpen,
  onClose,
  onSelectMultiple,
  isBulkSelected,
  onBulkMoveClick,
  onBulkDeleteClick,
  onBulkDownloadClick,
  setShowMoveScreen,
  t,
}: DefaultMenuItemsProps) {
  return (
    <>
      {driveItem && token && (
        <>
          <MoreMenuItem
            icon={SquareCheckBig}
            label={t("menu.select_multiple")}
            onClick={(e) => {
              e.stopPropagation();
              setIsOpen(false);
              onClose?.();
              onSelectMultiple?.();
            }}
            className={MENU_ITEM_BASE_CLASS}
            iconClassName="w-4 h-4 text-gray-400 group-hover:text-brand-text"
            truncateLabel={false}
          />
          <MoreMenuItem
            icon={isAddingToQueue ? LoaderCircle : ListPlus}
            label={t("menu.add_to_queue")}
            onClick={(e) => {
              handleAddToQueueClick(
                e,
                driveItem,
                track,
                token,
                setIsOpen,
                onClose,
              );
            }}
            disabled={isAddingToQueue === true}
            className={MENU_ITEM_BASE_CLASS}
            iconClassName={
              isAddingToQueue
                ? "w-4 h-4 animate-spin"
                : "w-4 h-4 text-gray-400 group-hover:text-brand-text"
            }
            truncateLabel={false}
          />
          <MoreMenuItem
            icon={FolderOutput}
            label={t("drive.move_to")}
            onClick={(e) => {
              e.stopPropagation();
              if (isBulkSelected && onBulkMoveClick) {
                setIsOpen(false);
                onClose?.();
                onBulkMoveClick();
              } else {
                setShowMoveScreen(true);
                setIsOpen(false);
                onClose?.();
              }
            }}
            className={MENU_ITEM_BASE_CLASS}
          />
          {/* One row, two scopes: a folder row edits the folder subtree (and
              every file inside it inherits), a file row edits just that file.
              The dialog resolves the display name from the store, so only the
              ids travel on the bus. */}
          <MoreMenuItem
            icon={SkipForward}
            label={t("skip_segments.menu_open")}
            onClick={(e) => {
              e.stopPropagation();
              emitPlayerUi("skip-segments", {
                scope: driveItem.isFolder
                  ? { kind: "folder", folderId: driveItem.id }
                  : { kind: "file", trackId: driveItem.id },
              });
              setIsOpen(false);
              onClose?.();
            }}
            className={MENU_ITEM_BASE_CLASS}
          />
          <MoreMenuItem
            icon={Trash2}
            label={t("drive.delete")}
            onClick={(e) => {
              e.stopPropagation();
              if (isBulkSelected && onBulkDeleteClick) {
                setIsOpen(false);
                onClose?.();
                onBulkDeleteClick();
              } else {
                openDeleteConfirm(driveItem);
                setIsOpen(false);
                onClose?.();
              }
            }}
            className={MENU_ITEM_DELETE_CLASS}
          />
        </>
      )}

      {track && (
        <MoreMenuItem
          icon={Download}
          label={t("menu.download")}
          onClick={(e) => {
            // A bulk-selected row downloads the whole selection (same
            // rule as Move/Delete); otherwise this is the single-file
            // download with its rename dialog.
            if (isBulkSelected && onBulkDownloadClick) {
              e.stopPropagation();
              setIsOpen(false);
              onClose?.();
              onBulkDownloadClick();
              return;
            }
            handleDownloadClick(e, track, setIsOpen);
            onClose?.();
          }}
          className={MENU_ITEM_BASE_CLASS}
        />
      )}
    </>
  );
}
