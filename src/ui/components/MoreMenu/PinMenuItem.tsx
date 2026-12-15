import { useRef, useState } from "react";
import { Pin, PinOff } from "lucide-react";
import type { TFunction } from "i18next";
import { usePinnedIds } from "../../../hooks/usePinnedIds";
import { pinItem, unpinItem } from "../../../utils/pins";
import { captureError } from "../../../utils/errorLog";
import { showErrorToast } from "../../../utils/simpleToast";
import { MENU_ITEM_BASE_CLASS, MORE_MENU_MODULE } from "./constants";
import { MoreMenuItem } from "./MoreMenuItem";

const PIN_LABEL_KEY = "pin_to_top" as const;
const UNPIN_LABEL_KEY = "unpin_from_top" as const;
const PIN_FAILED_TOAST_KEY = "pin_failed" as const;
const UNPIN_FAILED_TOAST_KEY = "unpin_failed" as const;

interface PinMenuItemProps {
  /** Drive file/folder id (a Track.id IS the Drive file id). */
  itemId: string | undefined;
  setIsOpen: (open: boolean) => void;
  onClose?: (() => void) | undefined;
  t: TFunction;
}

function isValidPinId(id: string | undefined): id is string {
  return id !== undefined && id.trim().length > 0;
}

function classifyPinError(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * Pin/unpin row for Drive file and folder menus.
 *
 * The menu content only mounts while the dropdown is open (MoreMenu renders
 * MoreMenuContent inside the `isMenuOpen && createPortal(...)` branch), so
 * reading the reactive pin set here is ONE liveQuery per open menu — never one
 * per SongCard. The hook itself is isolated in the inner component so an
 * invalid/blank id can return null without calling hooks conditionally.
 */
export function PinMenuItem({ itemId, ...rest }: PinMenuItemProps) {
  if (!isValidPinId(itemId)) return null;
  return <PinMenuItemContent itemId={itemId} {...rest} />;
}

function PinMenuItemContent({
  itemId,
  setIsOpen,
  onClose,
  t,
}: PinMenuItemProps & { itemId: string }) {
  const pinnedIds = usePinnedIds();
  const pinned = pinnedIds.has(itemId);
  const [pending, setPending] = useState(false);
  // Ref is the synchronous double-click lock; state only drives the disabled
  // styling/aria-disabled for the next render.
  const pendingRef = useRef(false);

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);

    void (async () => {
      let ok = false;
      try {
        ok = pinned ? await unpinItem(itemId) : await pinItem(itemId);
      } catch (err: unknown) {
        await captureError({
          level: "error",
          source: MORE_MENU_MODULE,
          message: `pin-toggle-failed:${classifyPinError(err)}`,
        });
        showErrorToast(
          t(pinned ? UNPIN_FAILED_TOAST_KEY : PIN_FAILED_TOAST_KEY),
        );
        ok = false;
      } finally {
        pendingRef.current = false;
        setPending(false);
      }
      if (ok) {
        setIsOpen(false);
        onClose?.();
      }
    })();
  };

  return (
    <MoreMenuItem
      icon={pinned ? PinOff : Pin}
      label={pinned ? t(UNPIN_LABEL_KEY) : t(PIN_LABEL_KEY)}
      onClick={handleClick}
      disabled={pending}
      className={MENU_ITEM_BASE_CLASS}
    />
  );
}
