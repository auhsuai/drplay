import { useState } from "react";
import type { CSSProperties } from "react";
import { Upload } from "lucide-react";
import { useFabPointerDrag } from "../../../../hooks/useFabPointerDrag";
import type { FabPosition } from "../../../../utils/downloadFabPosition";
import {
  UPLOAD_FAB_MARGIN_PX,
  UPLOAD_FAB_SIZE_PX,
  loadUploadFabCorner,
  saveUploadFabCorner,
  snapUploadFabCorner,
  uploadFabCornerPosition,
  type UploadFabCorner,
} from "../../../../utils/uploadFabPosition";

/**
 * Floating upload bubble (P7): the upload counterpart of `DownloadFab`.
 *
 * Dragging uses the same pointer-capture rules (5px click threshold, clamped
 * inside the content area), but the drop snaps to the nearest BOTTOM corner
 * (bottom-left / bottom-right, 16px margin). The corner is persisted under
 * its own storage key (`drplay.uploadFab.corner`) so the upload and download
 * bubbles never restore shared coordinates.
 *
 * Visible only while a transfer needs attention (and while its panel is
 * closed), matching the download bubble's rule: no job, no button.
 */
interface UploadFabProps {
  visible: boolean;
  onClick: () => void;
  /** e.g. "3" — how many files are still in flight. */
  badge?: string | undefined;
  /** Accessible label for the button. */
  label: string;
}

export function UploadFab({ visible, onClick, badge, label }: UploadFabProps) {
  const [corner, setCorner] = useState<UploadFabCorner>(() =>
    loadUploadFabCorner(),
  );
  const [dragPosition, setDragPosition] = useState<FabPosition | null>(null);
  const [wasVisible, setWasVisible] = useState(visible);

  // Hiding the bubble (panel opens, or the job finishes) aborts a transient
  // drag so the next show starts from the persisted corner. Adjusting state
  // during render (guarded by the prop comparison) avoids an extra effect.
  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (!visible) setDragPosition(null);
  }

  const {
    buttonRef,
    handleClick,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  } = useFabPointerDrag({
    size: UPLOAD_FAB_SIZE_PX,
    margin: UPLOAD_FAB_MARGIN_PX,
    onClick,
    getOrigin: (_container, rect) =>
      uploadFabCornerPosition(corner, rect.width, rect.height),
    onDragMove: setDragPosition,
    onDragEnd: (position, container) => {
      const snapped = snapUploadFabCorner(
        position,
        container.width,
        container.height,
      );
      setCorner(snapped.corner);
      setDragPosition(null);
      saveUploadFabCorner(snapped.corner);
    },
    onDragCancel: () => {
      setDragPosition(null);
    },
    suppressClickAfterDrag: true,
  });

  if (!visible) return null;

  // Anchoring on the bottom/right CSS edges keeps the button pinned to its
  // chosen corner when the content area is resized.
  const style: CSSProperties = dragPosition
    ? { left: dragPosition.x, top: dragPosition.y }
    : corner === "bottom-right"
      ? { right: UPLOAD_FAB_MARGIN_PX, bottom: UPLOAD_FAB_MARGIN_PX }
      : { left: UPLOAD_FAB_MARGIN_PX, bottom: UPLOAD_FAB_MARGIN_PX };

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid="upload-fab"
      aria-label={label}
      onClick={handleClick}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      style={style}
      className="absolute z-40 w-12 h-12 rounded-full bg-white/80 dark:bg-[#2a2b2f]/80 text-gray-900 dark:text-white shadow-xl flex items-center justify-center touch-none select-none cursor-grab active:cursor-grabbing hover:shadow-2xl transition-shadow"
    >
      <Upload className="w-5 h-5 pointer-events-none" strokeWidth={2} />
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
