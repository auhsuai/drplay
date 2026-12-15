import { useLayoutEffect, useState } from "react";
import { Download } from "lucide-react";
import { useFabPointerDrag } from "../../../hooks/useFabPointerDrag";
import {
  DOWNLOAD_FAB_MARGIN_PX,
  DOWNLOAD_FAB_SIZE_PX,
  clampFabPosition,
  loadFabPosition,
  saveFabPosition,
  type FabPosition,
} from "../../../utils/downloadFabPosition";

/**
 * Floating download button (the bubble): a 56px circle with a border,
 * the exact lucide `Download` icon (24×24, stroke 2, currentColor —
 * M12 15V3, the tray, and the m7 10 5 5 5-5 chevron).
 *
 * Visibility (user's rule): ONLY while a bulk download job is running —
 * no job, no button. It lives inside MainContent's <main> (the content
 * area, i.e. inside the sidebar's inner edge), and dragging clamps it to
 * that area, so it can never cover the sidebar or leave the screen. The
 * dropped position persists in localStorage; a drag shorter than 5px is
 * a click and opens the panel instead.
 */
interface DownloadFabProps {
  visible: boolean;
  onClick: () => void;
  /** e.g. "3/14" while a job runs; shown as a small badge on the bubble. */
  badge?: string | undefined;
  /** Accessible label for the button. */
  label: string;
}

export function DownloadFab({
  visible,
  onClick,
  badge,
  label,
}: DownloadFabProps) {
  const [position, setPosition] = useState<FabPosition | null>(() =>
    loadFabPosition(),
  );
  const {
    buttonRef,
    handleClick,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  } = useFabPointerDrag({
    size: DOWNLOAD_FAB_SIZE_PX,
    margin: DOWNLOAD_FAB_MARGIN_PX,
    onClick,
    getOrigin: (_container, rect) =>
      position ?? {
        x: rect.width - DOWNLOAD_FAB_SIZE_PX - DOWNLOAD_FAB_MARGIN_PX,
        y: rect.height - DOWNLOAD_FAB_SIZE_PX - DOWNLOAD_FAB_MARGIN_PX,
      },
    onDragMove: setPosition,
    onDragEnd: (nextPosition) => {
      // Keep the dropped spot for the next launch.
      setPosition(nextPosition);
      saveFabPosition(nextPosition);
    },
  });

  // A persisted position from a larger window could sit outside a
  // smaller one: clamp once the button has a measurable container.
  useLayoutEffect(() => {
    if (!visible || !position) return;
    const button = buttonRef.current;
    const container = button?.offsetParent as HTMLElement | null;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const clamped = clampFabPosition(
      position.x,
      position.y,
      rect.width,
      rect.height,
    );
    if (clamped.x !== position.x || clamped.y !== position.y) {
      setPosition(clamped);
    }
  }, [visible, position, buttonRef]);

  if (!visible) return null;

  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      onClick={handleClick}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      className="absolute z-40 w-14 h-14 rounded-full border border-gray-300 dark:border-white/25 bg-white dark:bg-[#2a2b2f] text-gray-900 dark:text-white shadow-xl flex items-center justify-center touch-none select-none cursor-grab active:cursor-grabbing hover:shadow-2xl transition-shadow"
      style={
        position
          ? { left: position.x, top: position.y }
          : {
              right: DOWNLOAD_FAB_MARGIN_PX,
              bottom: DOWNLOAD_FAB_MARGIN_PX,
            }
      }
    >
      <Download className="w-6 h-6 pointer-events-none" strokeWidth={2} />
      {badge !== undefined && (
        <span
          aria-hidden="true"
          className="absolute -top-1.5 -right-1.5 rounded-full bg-brand-primary text-white text-[10px] leading-none font-semibold px-1.5 py-1 pointer-events-none"
        >
          {badge}
        </span>
      )}
    </button>
  );
}
