import { lazy, Suspense, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import type { DriveItem } from "../../../types";
import type { RootSource } from "../../../utils/rootFolders";
import { PinBadge } from "../../components/PinBadge";

const MoreMenu = lazy(() =>
  import("../../components/MoreMenu").then((m) => ({ default: m.MoreMenu })),
);

type RowDataAttributes = {
  "data-hhpanda-slug"?: string;
  "data-stp-slug"?: string;
  "data-source3-slug"?: string;
};

interface WebShowSearchRowProps {
  folderId: string;
  title: string;
  sourceKind: RootSource;
  parentId: string;
  isPinned: boolean;
  onSelect: () => void;
  testId: string;
  dataAttributes: RowDataAttributes;
  sourceBadge?: ReactNode;
  children: ReactNode;
}

/**
 * Shared search-result row for web show sources: same card chrome, right-click
 * / keyboard context menu, and pin badge as the normal explorer list rows.
 */
export function WebShowSearchRow({
  folderId,
  title,
  sourceKind,
  parentId,
  isPinned,
  onSelect,
  testId,
  dataAttributes,
  sourceBadge,
  children,
}: WebShowSearchRowProps) {
  const rowRef = useRef<HTMLButtonElement>(null);
  const openedByKeyboardRef = useRef(false);
  const [menuAnchor, setMenuAnchor] = useState<{
    x: number;
    y: number;
  } | null>(null);

  const openAt = (x: number, y: number, byKeyboard: boolean) => {
    openedByKeyboardRef.current = byKeyboard;
    setMenuAnchor({ x, y });
  };

  const handleContextMenu = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    openAt(e.clientX, e.clientY, false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    openAt(rect.left, rect.bottom, true);
  };

  const handleClose = () => {
    setMenuAnchor(null);
    if (openedByKeyboardRef.current) {
      rowRef.current?.focus();
    }
    openedByKeyboardRef.current = false;
  };

  const driveItem: DriveItem = {
    id: folderId,
    title,
    isFolder: true,
    sourceKind,
    parentId,
  };

  return (
    <div className="relative w-full">
      <button
        ref={rowRef}
        type="button"
        data-testid={testId}
        {...dataAttributes}
        aria-label={title}
        title={title}
        onClick={onSelect}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
        className="group w-full cursor-pointer rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/50"
      >
        <div className="relative w-full rounded-xl p-3 transition-all duration-300 flex items-center gap-4 bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] hover:shadow-md active:scale-[0.98] motion-reduce:transition-none">
          <div className="relative shrink-0 rounded-lg overflow-hidden">
            {children}
            {isPinned && <PinBadge />}
          </div>
          <span className="overflow-hidden flex-1 min-w-0 font-semibold text-[15px] transition-colors truncate leading-tight text-gray-800 dark:text-gray-200 group-hover:text-brand-text">
            {title}
          </span>
          {sourceBadge ?? null}
        </div>
      </button>
      {menuAnchor !== null && (
        <Suspense fallback={null}>
          <div className="hidden">
            <MoreMenu
              driveItem={driveItem}
              forceOpen
              anchorPoint={menuAnchor}
              onClose={handleClose}
            />
          </div>
        </Suspense>
      )}
    </div>
  );
}
