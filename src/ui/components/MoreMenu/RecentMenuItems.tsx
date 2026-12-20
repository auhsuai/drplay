import { Download, MapPin, Trash2 } from "lucide-react";
import type { Track } from "../../../types";
import type { DriveItem } from "../../../types";
import { isTelegramDriveItem, isTelegramTrack } from "../../../utils/telegram";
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

          {!isTelegram && (
            <>
              <CopyLinkMenuItem
                fileId={track.id}
                setIsOpen={setIsOpen}
                onClose={onClose}
                t={t}
              />

              <MoreMenuItem
                icon={MapPin}
                label={t("menu.navigate")}
                onClick={handleNavigateClick}
                className={MENU_ITEM_BASE_CLASS}
              />
            </>
          )}
        </>
      )}

      {!isTelegram && (
        <PinMenuItem
          itemId={pinId}
          setIsOpen={setIsOpen}
          onClose={onClose}
          t={t}
        />
      )}
    </>
  );
}
