import { useEffect, useRef } from "react";
import type { KeyboardEvent, RefObject } from "react";
import { FolderUp, ListChecks, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useClickOutside } from "../../../hooks/useClickOutside";
import { MENU_ITEM_BASE_CLASS } from "../MoreMenu/constants";
import { PANEL_BASE_CLASS, SEPARATOR_CLASS } from "../MoreMenu/menuStyles";
import { MoreMenuItem } from "../MoreMenu/MoreMenuItem";

/**
 * The popover behind the split upload button's arrow (P9).
 *
 * Reuses the app's menu recipe instead of inventing a third one: rows are
 * `MoreMenuItem` with `MENU_ITEM_BASE_CLASS` (identical hover/focus/radius to
 * every other menu row) inside the same `PANEL_BASE_CLASS` card the context
 * menus use. `OptionDropdown` was deliberately NOT reused — it is a value
 * picker with a checkmark, so it would announce "selected option" for actions.
 *
 * Three rows, in the order the user thinks of them:
 *   1. Upload files — the same picker the left half opens.
 *   2. Upload folder — a directory picker; the whole tree becomes one batch.
 *      It sits ABOVE the separator so the two "start an upload" actions read as
 *      one group, with "View progress" below it as the status action.
 *   3. View upload progress — the panel, with the live counts inline.
 *
 * Empty queue: the progress row stays VISIBLE but `aria-disabled` (APG keeps
 * disabled items in the list so the menu's shape is stable and discoverable);
 * `MoreMenuItem` already refuses to activate it. Hiding it would make the menu
 * grow an extra row the first time an upload starts, which reads as a glitch.
 *
 * Keyboard: ArrowUp/ArrowDown/Home/End move focus inside the menu, Escape
 * closes it and returns focus to the trigger, Tab closes it as focus leaves.
 * Enter/Space activate the focused row through the browser's own button
 * behaviour (each row IS a `<button>`).
 */
interface UploadMenuProps {
  /** The arrow button that owns this menu: click-outside anchor + focus return. */
  triggerRef: RefObject<HTMLButtonElement | null>;
  /** True while there is at least one active or failed job to show. */
  hasJobs: boolean;
  activeCount: number;
  failedCount: number;
  onPickFiles: () => void;
  /** Folder upload: a directory picker, then one batch for the whole tree. */
  onPickFolder: () => void;
  onOpenProgress: () => void;
  onClose: () => void;
}

export function UploadMenu({
  triggerRef,
  hasJobs,
  activeCount,
  failedCount,
  onPickFiles,
  onPickFolder,
  onOpenProgress,
  onClose,
}: UploadMenuProps) {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);

  // A click on the arrow itself is "inside": the trigger toggles the menu, so
  // handling it here too would close and immediately reopen it.
  useClickOutside([menuRef, triggerRef], onClose);

  // Escape is handled at the document because focus can be anywhere inside the
  // menu; the listener only exists while the menu is mounted.
  useEffect(() => {
    const handleEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      onClose();
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("keydown", handleEscape);
    };
  }, [onClose, triggerRef]);

  // APG: opening a menu moves focus onto its first item.
  useEffect(() => {
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
      ?.focus();
  }, []);

  /** Roving focus over the real menu rows, wrapping at both ends. */
  const moveFocus = (delta: number): void => {
    const rows =
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    if (!rows || rows.length === 0) return;
    const list = Array.from(rows);
    const active = document.activeElement;
    const index =
      active instanceof HTMLButtonElement ? list.indexOf(active) : -1;
    const next = index === -1 ? 0 : (index + delta + list.length) % list.length;
    list[next]?.focus();
  };

  const focusEdge = (last: boolean): void => {
    const rows =
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    rows?.[last ? rows.length - 1 : 0]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        moveFocus(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        moveFocus(-1);
        break;
      case "Home":
        event.preventDefault();
        focusEdge(false);
        break;
      case "End":
        event.preventDefault();
        focusEdge(true);
        break;
      case "Tab":
        // Focus is leaving the menu: close it, but let the browser move focus.
        onClose();
        break;
      default:
        break;
    }
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("upload.menu_open")}
      data-testid="upload-menu"
      // APG: the menu container itself is not in the tab order; it is only the
      // programmatic fallback focus target (rows take focus first).
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className={`absolute right-0 top-full mt-1 ${PANEL_BASE_CLASS}`}
    >
      <MoreMenuItem
        icon={Upload}
        label={t("upload.menu_file")}
        className={MENU_ITEM_BASE_CLASS}
        onClick={() => {
          onPickFiles();
          onClose();
        }}
      />
      <MoreMenuItem
        icon={FolderUp}
        label={t("upload.menu_folder")}
        className={MENU_ITEM_BASE_CLASS}
        onClick={() => {
          onPickFolder();
          onClose();
        }}
      />
      <div role="separator" className={SEPARATOR_CLASS} />
      <MoreMenuItem
        icon={ListChecks}
        label={t("upload.menu_progress")}
        disabled={!hasJobs}
        className={MENU_ITEM_BASE_CLASS}
        // The counts are TEXT, not a colour cue: the row says "2 uploading ·
        // 1 failed" whether or not the badge is visible.
        trailing={
          hasJobs ? (
            <span className="ml-auto shrink-0 text-xs text-gray-500 dark:text-gray-400">
              {t("upload.menu_progress_detail", {
                active: activeCount,
                failed: failedCount,
              })}
            </span>
          ) : undefined
        }
        onClick={() => {
          onOpenProgress();
          onClose();
        }}
      />
    </div>
  );
}
