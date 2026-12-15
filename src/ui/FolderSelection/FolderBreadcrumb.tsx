import React from "react";
import { useHorizontalScroll } from "../../hooks/useHorizontalScroll";

export function FolderBreadcrumb({
  folderHistory,
  currentFolderName,
  onBreadcrumbClick,
}: {
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (index: number) => void;
}) {
  // Key from the current path: a primitive so its identity is stable across
  // unrelated rerenders (React compares it with Object.is, so a fresh array
  // literal would re-fire the effect on every render and fight the user's
  // drag). It carries the full ancestry plus the current name, not just the
  // depth: entering a subfolder grows the history, going back to a parent
  // shrinks it, and a lateral jump (e.g. /A/Music → /B/Music) keeps the depth
  // and name but changes the ids — all three move the key.
  const scrollToEndKey = `${folderHistory
    .map((item) => item.id)
    .join("/")}|${currentFolderName}`;
  const scrollRef = useHorizontalScroll(true, { scrollToEndKey });

  return (
    <div
      ref={scrollRef}
      className="flex items-center text-sm font-medium overflow-x-auto whitespace-nowrap hide-scrollbar flex-1 min-w-0 mr-2 cursor-grab active:cursor-grabbing"
    >
      {folderHistory.map((item, index) => (
        <React.Fragment key={index}>
          <button
            type="button"
            onClick={() => {
              onBreadcrumbClick(index);
            }}
            className="shrink-0 cursor-pointer text-gray-500 dark:text-gray-400 hover:text-brand-text transition-colors"
          >
            {item.name}
          </button>
          <span className="mx-2 shrink-0 text-gray-400 dark:text-gray-600">
            /
          </span>
        </React.Fragment>
      ))}
      <span className="shrink-0 text-gray-900 dark:text-white">
        {currentFolderName}
      </span>
    </div>
  );
}
