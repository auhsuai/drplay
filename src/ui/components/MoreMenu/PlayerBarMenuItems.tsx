import { Copy, Download, List, MapPin, SkipForward } from "lucide-react";
import type { Track } from "../../../types";
import { emitPlayerUi } from "../../../player/playerUiBus";
import { isTelegramTrack } from "../../../utils/telegram";
import { isSportsTrack } from "../../../utils/sportsRoot";
import { MENU_ITEM_BASE_CLASS } from "./constants";
import { CopyLinkMenuItem } from "./CopyLinkMenuItem";
import { MoreMenuItem } from "./MoreMenuItem";
import { PinMenuItem } from "./PinMenuItem";

interface PlayerBarMenuItemsProps {
  track?: Track | undefined;
  handleDownloadClick: (
    e: React.MouseEvent,
    track: Track | undefined,
    setIsOpen: (o: boolean) => void,
  ) => void;
  handleNavigateClick: (e: React.MouseEvent) => void;
  setIsOpen: (open: boolean) => void;
  t: import("i18next").TFunction;
  isQueueOpen?: boolean | undefined;
  onToggleQueue?: (() => void) | undefined;
  onCopyToGoogleClick?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}

export function PlayerBarMenuItems({
  track,
  handleDownloadClick,
  handleNavigateClick,
  setIsOpen,
  t,
  isQueueOpen,
  onToggleQueue,
  onCopyToGoogleClick,
  onClose,
}: PlayerBarMenuItemsProps) {
  const isTelegram = track !== undefined && isTelegramTrack(track);
  return (
    <>
      {onToggleQueue && (
        <MoreMenuItem
          icon={List}
          label={t("queue.open")}
          checked={isQueueOpen}
          onClick={() => {
            onToggleQueue();
            setIsOpen(false);
          }}
          className={MENU_ITEM_BASE_CLASS}
        />
      )}

      {track && (
        <>
          <MoreMenuItem
            icon={Download}
            label={t("menu.download_song")}
            onClick={(e) => {
              handleDownloadClick(e, track, setIsOpen);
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

          {!isSportsTrack(track) && (
            <MoreMenuItem
              icon={MapPin}
              label={t("menu.navigate")}
              onClick={handleNavigateClick}
              className={MENU_ITEM_BASE_CLASS}
            />
          )}

          {/* Editor for the PLAYING track's own segments. Emitted on the bus
              instead of raised through a prop: the dialog is mounted once in
              App, so no menu caller needs to know it exists. */}
          <MoreMenuItem
            icon={SkipForward}
            label={t("skip_segments.menu_open")}
            onClick={(e) => {
              e.stopPropagation();
              emitPlayerUi("skip-segments", {
                scope: { kind: "file", trackId: track.id },
              });
              setIsOpen(false);
            }}
            className={MENU_ITEM_BASE_CLASS}
          />

          {isTelegram && onCopyToGoogleClick && (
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

          {isTelegram && (
            <PinMenuItem
              itemId={track.id}
              setIsOpen={setIsOpen}
              onClose={onClose}
              t={t}
            />
          )}
        </>
      )}
    </>
  );
}
