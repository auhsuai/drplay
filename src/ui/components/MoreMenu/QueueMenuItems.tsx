import {
  Copy,
  Download,
  FolderMinus,
  ListX,
  MapPin,
  SkipForward,
} from "lucide-react";
import type { Track } from "../../../types";
import { emitPlayerUi } from "../../../player/playerUiBus";
import { isTelegramTrack } from "../../../utils/telegram";
import { isSportsSyntheticId, isSportsTrack } from "../../../utils/sportsRoot";
import { MENU_ITEM_BASE_CLASS } from "./constants";
import { CopyLinkMenuItem } from "./CopyLinkMenuItem";
import { MoreMenuItem } from "./MoreMenuItem";
import { PinMenuItem } from "./PinMenuItem";

interface QueueMenuItemsProps {
  track?: Track | undefined;
  queueFolder?: { id: string; name: string } | undefined;
  handleDownloadClick: (
    e: React.MouseEvent,
    track: Track | undefined,
    setIsOpen: (o: boolean) => void,
  ) => void;
  handleNavigateClick: (e: React.MouseEvent) => void;
  onRemoveFromQueue?: (() => void) | undefined;
  disableRemoveFromQueue?: boolean | undefined;
  onRemoveFolderFromQueue?: (() => void) | undefined;
  onCopyToGoogleClick?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  setIsOpen: (open: boolean) => void;
  t: import("i18next").TFunction;
}

/**
 * Row menu for the play-queue panel: the player-bar entries (download /
 * locate) plus queue edits (remove entry / remove whole source folder).
 * File-management actions (move/delete) are deliberately absent — the queue
 * is a playback list, not a Drive browser.
 * A collapsed folder row (no track) gets its own smaller set: locate the
 * folder in MyDrive and remove the whole group from the queue.
 */
export function QueueMenuItems({
  track,
  queueFolder,
  handleDownloadClick,
  handleNavigateClick,
  onRemoveFromQueue,
  disableRemoveFromQueue,
  onRemoveFolderFromQueue,
  onCopyToGoogleClick,
  onClose,
  setIsOpen,
  t,
}: QueueMenuItemsProps) {
  if (!track && queueFolder) {
    return (
      <>
        {!isSportsSyntheticId(queueFolder.id) && (
          <MoreMenuItem
            icon={MapPin}
            label={t("menu.navigate")}
            onClick={handleNavigateClick}
            className={MENU_ITEM_BASE_CLASS}
          />
        )}

        <CopyLinkMenuItem
          fileId={queueFolder.id}
          isFolder
          setIsOpen={setIsOpen}
          t={t}
        />

        {onRemoveFolderFromQueue && (
          <MoreMenuItem
            icon={FolderMinus}
            label={t("queue.remove_folder")}
            onClick={(e) => {
              e.stopPropagation();
              setIsOpen(false);
              onRemoveFolderFromQueue();
            }}
            className={MENU_ITEM_BASE_CLASS}
          />
        )}
      </>
    );
  }

  const isTelegram = track !== undefined && isTelegramTrack(track);

  return (
    <>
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
            label={t("queue.remove_from_queue")}
            onClick={(e) => {
              e.stopPropagation();
              setIsOpen(false);
              onRemoveFromQueue?.();
            }}
            disabled={disableRemoveFromQueue ?? false}
            title={
              disableRemoveFromQueue
                ? t("queue.current_cannot_remove")
                : undefined
            }
            className={MENU_ITEM_BASE_CLASS}
          />

          {onRemoveFolderFromQueue && (
            <MoreMenuItem
              icon={FolderMinus}
              label={t("queue.remove_folder")}
              onClick={(e) => {
                e.stopPropagation();
                setIsOpen(false);
                onRemoveFolderFromQueue();
              }}
              className={MENU_ITEM_BASE_CLASS}
            />
          )}
        </>
      )}
    </>
  );
}
