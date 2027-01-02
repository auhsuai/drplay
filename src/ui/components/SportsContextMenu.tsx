import { useEffect, useRef } from "react";
import type { LucideIcon } from "lucide-react";
import { createPortal } from "react-dom";
import {
  MENU_ITEM_BASE_CLASS,
  MENU_ITEM_DELETE_CLASS,
} from "./MoreMenu/constants";
import { getContextMenuStyle } from "./MoreMenu/menuPositioning";
import { ROOT_PANEL_CLASS } from "./MoreMenu/menuStyles";

export interface SportsContextMenuItem {
  id: string;
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  danger?: boolean | undefined;
}

export interface SportsContextMenuProps {
  position: { x: number; y: number } | null;
  items: readonly SportsContextMenuItem[];
  onClose: () => void;
}

/**
 * Small right-click menu built from the existing MoreMenu panel/item tokens.
 * Portals to body so virtualized cards and scrolled lists never clip it.
 */
export function SportsContextMenu({
  position,
  items,
  onClose,
}: SportsContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (position === null) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node) === true) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    };
    const handleDismiss = () => {
      onClose();
    };
    document.addEventListener("mousedown", handleMouseDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("resize", handleDismiss);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [position, onClose]);

  useEffect(() => {
    if (position === null) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [position]);

  if (position === null || items.length === 0) return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-testid="sports-context-menu"
      style={getContextMenuStyle({
        anchorPoint: position,
        buttonRect: null,
        openUpwards: false,
      })}
      className={ROOT_PANEL_CLASS}
    >
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-testid={`sports-context-item-${item.id}`}
            onClick={(event) => {
              event.stopPropagation();
              onClose();
              item.onClick();
            }}
            className={
              item.danger === true
                ? MENU_ITEM_DELETE_CLASS
                : MENU_ITEM_BASE_CLASS
            }
          >
            <Icon
              className="w-4 h-4 opacity-70 transition-opacity group-hover:opacity-100"
              aria-hidden="true"
            />
            <span className="truncate">{item.label}</span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
