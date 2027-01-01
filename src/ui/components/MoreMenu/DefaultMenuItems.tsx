import {
  Copy,
  SquareCheckBig,
  Download,
  FolderOutput,
  ListPlus,
  LoaderCircle,
  Send,
  SkipForward,
  Trash2,
} from "lucide-react";
import type { Track } from "../../../types";
import type { DriveItem } from "../../../types";
import { emitPlayerUi } from "../../../player/playerUiBus";
import { canActOnSharedItem } from "../../../utils/rootPermissions";
import { isTelegramDriveItem, isTelegramTrack } from "../../../utils/telegram";
import { isTelegramManifestTrackId } from "../../../utils/telegramManifest";
import {
  isHhpandaItem,
  isHhpandaTrack,
  parseHhpandaEpisodeId,
  parseHhpandaShowFolderId,
} from "../../../utils/hhpandaRoot";
import { isHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import {
  parseStpEpisodeId,
  parseStpShowFolderId,
} from "../../../utils/sieutamphimRoot";
import {
  isSource3Track,
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
} from "../../../utils/source3Root";
import { MENU_ITEM_BASE_CLASS, MENU_ITEM_DELETE_CLASS } from "./constants";
import { CopyLinkMenuItem } from "./CopyLinkMenuItem";
import { MoreMenuItem } from "./MoreMenuItem";
import { PinMenuItem } from "./PinMenuItem";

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
  /** True in a shared root: Move/Delete/Download require item capability true. */
  sharedContext?: boolean | undefined;
  onSelectMultiple?: (() => void) | undefined;
  isBulkSelected?: boolean | undefined;
  onBulkMoveClick?: (() => void) | undefined;
  onBulkDeleteClick?: (() => void) | undefined;
  /** Download the whole current selection. Only the explorer rows wire
   * this; when it is present and this row is bulk-selected, Download
   * downloads the selection instead of just this track — the same rule
   * Move/Delete already follow. */
  onBulkDownloadClick?: (() => void) | undefined;
  onCopyToGoogleClick?: (() => void) | undefined;
  onCopyToTelegramClick?: (() => void) | undefined;
  onDeleteManifestClick?: (() => void) | undefined;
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
  sharedContext = false,
  onSelectMultiple,
  isBulkSelected,
  onBulkMoveClick,
  onBulkDeleteClick,
  onBulkDownloadClick,
  onCopyToGoogleClick,
  onCopyToTelegramClick,
  onDeleteManifestClick,
  setShowMoveScreen,
  t,
}: DefaultMenuItemsProps) {
  // One row, two sources: an explorer row carries the Drive item (canonical id
  // + folder flag), a track-only row (e.g. Liked Songs) still has the Drive
  // file id in `track.id`. Both present is the normal explorer case and the ids
  // are the same value, so this must stay ONE row, never two.
  const copyLinkId = driveItem?.id ?? track?.id;
  const copyLinkIsFolder = driveItem?.isFolder ?? false;
  // HHPanda rows are synthetic: no Drive move/delete/download until later slices.
  const isHhpanda =
    driveItem !== undefined
      ? isHhpandaItem(driveItem)
      : track !== undefined && isHhpandaTrack(track);
  const canMove =
    !isHhpanda && canActOnSharedItem(driveItem, "canEdit", sharedContext);
  const canDelete =
    !isHhpanda && canActOnSharedItem(driveItem, "canDelete", sharedContext);
  // HHPanda/SieuTamPhim episodes can be downloaded one episode at a time
  // while the shared gate is on; show folders/roots never offer Download
  // (whole-show download is not supported) and stay hidden silently.
  const isMediaEpisodeTrack =
    track !== undefined &&
    (track.hhpanda !== undefined ||
      track.stp !== undefined ||
      parseHhpandaEpisodeId(track.id) !== null ||
      parseStpEpisodeId(track.id) !== null);
  const isSource3 =
    driveItem?.sourceKind === "source3" ||
    (track !== undefined && isSource3Track(track));
  const canDownload =
    !isSource3 &&
    canActOnSharedItem(driveItem, "canDownload", sharedContext) &&
    (!isHhpanda || (isMediaEpisodeTrack && isHhpandaGateEnabled()));
  const isTelegram =
    driveItem !== undefined
      ? isTelegramDriveItem(driveItem)
      : track !== undefined && isTelegramTrack(track);
  // Web movie show folders (and source3 server folders) are local collections:
  // only skip-segments and pin apply. No Drive/token actions, no select.
  const isWebShowFolder =
    driveItem?.isFolder === true &&
    (parseHhpandaShowFolderId(driveItem.id) !== null ||
      parseStpShowFolderId(driveItem.id) !== null ||
      parseSource3ShowFolderId(driveItem.id) !== null ||
      parseSource3ServerFolderId(driveItem.id) !== null);
  const showRowActions = driveItem !== undefined && (!!token || isTelegram);
  const isManifest =
    track !== undefined &&
    track.telegramManifest !== undefined &&
    isTelegramManifestTrackId(track.id);
  const addToQueueItem = (
    <MoreMenuItem
      icon={isAddingToQueue ? LoaderCircle : ListPlus}
      label={t("menu.add_to_queue")}
      onClick={(e) => {
        handleAddToQueueClick(e, driveItem, track, token, setIsOpen, onClose);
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
  );
  const skipId = driveItem?.id ?? track?.id;
  const skipSegmentsItem =
    skipId !== undefined ? (
      <MoreMenuItem
        icon={SkipForward}
        label={t("skip_segments.menu_open")}
        onClick={(e) => {
          e.stopPropagation();
          emitPlayerUi("skip-segments", {
            scope:
              driveItem !== undefined && driveItem.isFolder
                ? { kind: "folder", folderId: driveItem.id }
                : { kind: "file", trackId: skipId },
          });
          setIsOpen(false);
          onClose?.();
        }}
        className={MENU_ITEM_BASE_CLASS}
      />
    ) : null;

  if (isWebShowFolder) {
    return (
      <>
        {skipSegmentsItem}
        <PinMenuItem
          itemId={copyLinkId}
          setIsOpen={setIsOpen}
          onClose={onClose}
          t={t}
        />
      </>
    );
  }

  const copyToGoogleItem =
    isTelegram && track && onCopyToGoogleClick ? (
      <MoreMenuItem
        icon={Copy}
        label={t("menu.copy_to")}
        onClick={(e) => {
          e.stopPropagation();
          setIsOpen(false);
          onClose?.();
          onCopyToGoogleClick();
        }}
        className={MENU_ITEM_BASE_CLASS}
      />
    ) : null;
  const canCopyToTelegram =
    !isHhpanda &&
    (driveItem !== undefined
      ? driveItem.isFolder
        ? !isTelegram && driveItem.id.trim() !== ""
        : !isTelegram
      : !isTelegram);
  const copyToTelegramItem =
    canCopyToTelegram && onCopyToTelegramClick ? (
      <MoreMenuItem
        icon={Send}
        label={t("menu.copy_to_telegram")}
        onClick={(e) => {
          e.stopPropagation();
          setIsOpen(false);
          onClose?.();
          onCopyToTelegramClick();
        }}
        className={MENU_ITEM_BASE_CLASS}
      />
    ) : null;

  return (
    <>
      {driveItem && showRowActions && (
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
          {!(isHhpanda && driveItem.isFolder) && addToQueueItem}
          {!isTelegram && canMove && (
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
          )}
          {/* One row, two scopes: a folder row edits the folder subtree (and
              every file inside it inherits), a file row edits just that file.
              The dialog resolves the display name from the store, so only the
              ids travel on the bus. */}
          {skipSegmentsItem}
          {!isTelegram && canDelete && (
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
          )}
        </>
      )}

      {isManifest && onDeleteManifestClick !== undefined && (
        <MoreMenuItem
          icon={Trash2}
          label={t("telegram.manifest.delete_action")}
          onClick={(e) => {
            e.stopPropagation();
            setIsOpen(false);
            onClose?.();
            onDeleteManifestClick();
          }}
          className={MENU_ITEM_DELETE_CLASS}
        />
      )}

      {/* Track-only Telegram rows (e.g. Liked Songs / Recent) still get Add
          to queue without needing a Google token or a DriveItem. */}
      {driveItem === undefined && isTelegram && track && (
        <>
          {addToQueueItem}
          {skipSegmentsItem}
        </>
      )}

      {track && canDownload && (
        <MoreMenuItem
          icon={Download}
          label={t("menu.download")}
          onClick={(e) => {
            // A bulk-selected row downloads the whole selection (same
            // rule as Move/Delete); otherwise this is the single-file
            // download with its rename dialog.
            if (!isMediaEpisodeTrack && isBulkSelected && onBulkDownloadClick) {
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

      {/* After Download, as specified. Gated on the row's own id, NOT on the
          token: copying a Drive web link needs no API call. */}
      {copyLinkId !== undefined && (
        <CopyLinkMenuItem
          fileId={copyLinkId}
          isFolder={copyLinkIsFolder}
          track={track}
          setIsOpen={setIsOpen}
          onClose={onClose}
          t={t}
        />
      )}

      {copyToGoogleItem}
      {copyToTelegramItem}

      {/* Pin is local (plus sync), so it is gated on the row's own id, NOT the
          token — folder rows without trackInfo still pin/unpin their id. */}
      <PinMenuItem
        itemId={copyLinkId}
        setIsOpen={setIsOpen}
        onClose={onClose}
        t={t}
      />
    </>
  );
}
