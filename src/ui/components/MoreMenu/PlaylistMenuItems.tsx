import {
  Copy,
  Download,
  ListX,
  MapPin,
  SkipForward,
  SquareCheckBig,
} from "lucide-react";
import type { Track } from "../../../types";
import { emitPlayerUi } from "../../../player/playerUiBus";
import { isTelegramTrack } from "../../../utils/telegram";
import { isSportsTrack } from "../../../utils/sportsRoot";
import { MENU_ITEM_BASE_CLASS } from "./constants";
import { CopyLinkMenuItem } from "./CopyLinkMenuItem";
import { MoreMenuItem } from "./MoreMenuItem";
import { PinMenuItem } from "./PinMenuItem";

interface PlaylistMenuItemsProps {
  track?: Track | undefined;
  handleDownloadClick?: (
    e: React.MouseEvent,
    track: Track | undefined,
    setIsOpen: (o: boolean) => void,
  ) => void;
  handleNavigateClick: (e: React.MouseEvent) => void;
  onSelectMultiple?: (() => void) | undefined;
  onRemoveFromPlaylist?: (() => void) | undefined;
  onCopyToGoogleClick?: (() => void) | undefined;
  setIsOpen: (open: boolean) => void;
  onClose?: (() => void) | undefined;
  t: import("i18next").TFunction;
}

/**
 * Row menu for a playlist entry: selection, locate, and removal from the
 * playlist only. File-management actions (download/delete/move/queue) are
 * deliberately absent — a playlist is a reference list, not a Drive browser,
 * and removal must never touch the underlying file.
 */
export function PlaylistMenuItems({
  track,
  handleDownloadClick,
  handleNavigateClick,
  onSelectMultiple,
  onRemoveFromPlaylist,
  onCopyToGoogleClick,
  setIsOpen,
  onClose,
  t,
}: PlaylistMenuItemsProps) {
  if (!track) return null;
  const isTelegram = isTelegramTrack(track);

  return (
    <>
      {isTelegram && handleDownloadClick && (
        <MoreMenuItem
          icon={Download}
          label={t("menu.download_song")}
          onClick={(e) => {
            handleDownloadClick(e, track, setIsOpen);
            onClose?.();
          }}
          className={MENU_ITEM_BASE_CLASS}
        />
      )}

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
      />

      {!isSportsTrack(track) && (
        <MoreMenuItem
          icon={MapPin}
          label={t("menu.navigate")}
          onClick={handleNavigateClick}
          className={MENU_ITEM_BASE_CLASS}
        />
      )}

      <CopyLinkMenuItem
        fileId={track.id}
        track={track}
        setIsOpen={setIsOpen}
        onClose={onClose}
        t={t}
      />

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

          <PinMenuItem
            itemId={track.id}
            setIsOpen={setIsOpen}
            onClose={onClose}
            t={t}
          />
        </>
      )}

      <MoreMenuItem
        icon={ListX}
        label={t("remove_from_playlist")}
        onClick={(e) => {
          e.stopPropagation();
          setIsOpen(false);
          onClose?.();
          onRemoveFromPlaylist?.();
        }}
        className={MENU_ITEM_BASE_CLASS}
      />
    </>
  );
}
