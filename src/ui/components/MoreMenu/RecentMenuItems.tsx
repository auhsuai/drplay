import { Copy, Download, MapPin, SkipForward, Trash2 } from "lucide-react";
import type { Track } from "../../../types";
import type { DriveItem } from "../../../types";
import { emitPlayerUi } from "../../../player/playerUiBus";
import { isTelegramDriveItem, isTelegramTrack } from "../../../utils/telegram";
import { isSportsItem, isSportsTrack } from "../../../utils/sportsRoot";
import { MENU_ITEM_BASE_CLASS, MENU_ITEM_DELETE_CLASS } from "./constants";
import { CopyLinkMenuItem } from "./CopyLinkMenuItem";
import { MoreMenuItem } from "./MoreMenuItem";
import { PinMenuItem } from "./PinMenuItem";

interface RecentMenuItemsProps {
  track?: Track | undefined;
  driveItem?: DriveItem | undefined;
  token?: string | null | undefined;
  handleDownloadClick: (
    e: React.MouseEvent,
    track: Track | undefined,
    setIsOpen: (o: boolean) => void,
  ) => void;
  handleNavigateClick: (e: React.MouseEvent) => void;
  openDeleteConfirm: (item: DriveItem) => void;
  onCopyToGoogleClick?: (() => void) | undefined;
  setIsOpen: (open: boolean) => void;
  onClose?: (() => void) | undefined;
  t: import("i18next").TFunction;
}

export function RecentMenuItems({
  track,
  driveItem,
  token,
  handleDownloadClick,
  handleNavigateClick,
  openDeleteConfirm,
  onCopyToGoogleClick,
  setIsOpen,
  onClose,
  t,
}: RecentMenuItemsProps) {
  // Same single id as the other Drive-item rows: folder rows in Recent carry
  // only driveItem.id (no trackInfo), file rows carry it in driveItem/track.
  const pinId = driveItem?.id ?? track?.id;
  const isTelegram =
    driveItem !== undefined
      ? isTelegramDriveItem(driveItem)
      : track !== undefined && isTelegramTrack(track);
  const isSports =
    (track !== undefined && isSportsTrack(track)) ||
    (driveItem !== undefined && isSportsItem(driveItem));

  return (
    <>
      {!isTelegram && driveItem && token && (
        <MoreMenuItem
          icon={Trash2}
          label={t("drive.delete")}
          onClick={(e) => {
            e.stopPropagation();
            openDeleteConfirm(driveItem);
            setIsOpen(false);
            onClose?.();
          }}
          className={MENU_ITEM_DELETE_CLASS}
        />
      )}

      {track && (
        <>
          <MoreMenuItem
            icon={Download}
            label={t("menu.download_song")}
            onClick={(e) => {
              handleDownloadClick(e, track, setIsOpen);
              onClose?.();
            }}
            className={MENU_ITEM_BASE_CLASS}
          />

          <CopyLinkMenuItem
            fileId={track.id}
            track={track}
            setIsOpen={setIsOpen}
            onClose={onClose}
            t={t}
          />

          {!isSports && (
            <MoreMenuItem
              icon={MapPin}
              label={t("menu.navigate")}
              onClick={handleNavigateClick}
              className={MENU_ITEM_BASE_CLASS}
            />
          )}

          {isTelegram && (
            <>
              <MoreMenuItem
                icon={SkipForward}
                label={t("skip_segments.menu_open")}
                onClick={(e) => {
                  e.stopPropagation();
                  emitPlayerUi("skip-segments", {
                    scope: { kind: "file", trackId: track.id },
                  });
                  setIsOpen(false);
                  onClose?.();
                }}
                className={MENU_ITEM_BASE_CLASS}
              />

              {onCopyToGoogleClick && (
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
              )}
            </>
          )}
        </>
      )}

      <PinMenuItem
        itemId={pinId}
        setIsOpen={setIsOpen}
        onClose={onClose}
        t={t}
      />
    </>
  );
}
