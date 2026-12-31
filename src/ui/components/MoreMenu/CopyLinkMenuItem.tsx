import { Link } from "lucide-react";
import type { TFunction } from "i18next";
import type { Track } from "../../../types";
import { buildDriveItemUrl } from "../../../utils/driveLink";
import { copyToClipboard } from "../../../utils/copyToClipboard";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";
import { isTelegramTrack } from "../../../utils/telegram";
import { buildTelegramTrackUrl } from "../../../utils/telegramLinks";
import {
  isHhpandaSyntheticId,
  isHhpandaTrack,
} from "../../../utils/hhpandaRoot";
import { isSource3Item, isSource3Track } from "../../../utils/source3Root";
import { MENU_ITEM_BASE_CLASS } from "./constants";
import { MoreMenuItem } from "./MoreMenuItem";

interface CopyLinkMenuItemProps {
  /** The Drive file/folder id (a Track.id IS the Drive file id). */
  fileId: string;
  isFolder?: boolean | undefined;
  /** Track subject; Telegram tracks use a public t.me link instead of Drive. */
  track?: Track | undefined;
  setIsOpen: (open: boolean) => void;
  onClose?: (() => void) | undefined;
  t: TFunction;
}

/**
 * One row, every menu: copies the Drive web link of the row's own file or
 * folder. It is the single source of truth for that behaviour — the five
 * track-scoped menus only pass an id, so the label, the URL shape and the
 * toasts cannot drift apart.
 *
 * The row is absent when the id yields no link (empty / bare legacy prefix):
 * a menu row that copies nothing is worse than no row at all.
 */
export function CopyLinkMenuItem({
  fileId,
  isFolder,
  track,
  setIsOpen,
  onClose,
  t,
}: CopyLinkMenuItemProps) {
  // Synthetic HHPanda ids have no Drive web link to share.
  if (
    isHhpandaSyntheticId(fileId) ||
    isSource3Item({ id: fileId }) ||
    (track !== undefined && (isHhpandaTrack(track) || isSource3Track(track)))
  ) {
    return null;
  }
  const url =
    track !== undefined && isTelegramTrack(track)
      ? buildTelegramTrackUrl(track)
      : buildDriveItemUrl({ id: fileId, isFolder });
  if (!url) return null;

  return (
    <MoreMenuItem
      icon={Link}
      label={t("menu.copy_link")}
      onClick={(e) => {
        e.stopPropagation();
        setIsOpen(false);
        onClose?.();
        // copyToClipboard never throws (it reports failure as `false` and
        // logs through captureError itself), so there is nothing to catch.
        void (async () => {
          const ok = await copyToClipboard(url);
          if (ok) showSuccessToast(t("menu.copy_link_done"));
          else showErrorToast(t("menu.copy_link_error"));
        })();
      }}
      className={MENU_ITEM_BASE_CLASS}
    />
  );
}
