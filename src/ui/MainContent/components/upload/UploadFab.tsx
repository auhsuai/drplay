import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Upload } from "lucide-react";
import { useFabPointerDrag } from "../../../../hooks/useFabPointerDrag";
import {
  UPLOAD_FAB_MARGIN_PX,
  UPLOAD_FAB_SIZE_PX,
  effectiveUploadFabCorner,
  loadUploadFabCorner,
  saveUploadFabCorner,
  snapUploadFabCorner,
  uploadFabCornerPosition,
  type UploadFabBehavior,
  type UploadFabCorner,
} from "../../../../utils/uploadFabPosition";

/**
 * Floating upload bubble (P7): the upload counterpart of `DownloadFab`.
 *
 * Dragging uses pointer capture with a 5px click threshold, clamped inside
 * the content area, and snaps to the nearest BOTTOM corner (bottom-left /
 * bottom-right, 16px margin). While dragging, the button stays anchored at
 * its corner and moves with an inline `translate3d` transform written
 * directly to the DOM node — no React render and no layout read per move.
 * The drop animates back to the snapped corner (unless reduced motion is
 * requested). The corner is persisted under its own storage key
 * (`drplay.uploadFab.corner`) so the upload and download bubbles never
 * restore shared coordinates.
 *
 * Visible only while a transfer needs attention (and while its panel is
 * closed), matching the download bubble's rule: no job, no button.
 */
interface UploadFabProps {
  visible: boolean;
  onClick: () => void;
  /** e.g. "3" — how many files still need attention. */
  badge?: string | undefined;
  /** Red badge when the queue only holds failures. */
  badgeTone?: "brand" | "danger" | undefined;
  /** Accessible label for the button. */
  label: string;
  /** Optional controlled corner; falls back to localStorage when omitted. */
  corner?: UploadFabCorner | undefined;
  onCornerChange?: ((corner: UploadFabCorner) => void) | undefined;
  /** Positioning mode; fixed modes disable dragging, "hidden" renders nothing. */
  behavior?: UploadFabBehavior | undefined;
}

const BRAND_BADGE_CLASS =
  "absolute -top-1.5 -right-1.5 rounded-full bg-brand-primary text-white text-[10px] leading-none font-semibold px-1.5 py-1 pointer-events-none";
const DANGER_BADGE_CLASS =
  "absolute -top-1.5 -right-1.5 rounded-full bg-red-600 text-white text-[10px] leading-none font-semibold px-1.5 py-1 pointer-events-none";

const SNAP_ANIMATION_MS = 180;

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function UploadFab({
  visible,
  onClick,
  badge,
  badgeTone = "brand",
  label,
  corner: controlledCorner,
  onCornerChange,
  behavior = "free",
}: UploadFabProps) {
  const [innerCorner, setInnerCorner] = useState<UploadFabCorner>(() =>
    loadUploadFabCorner(),
  );
  const corner = effectiveUploadFabCorner(
    behavior,
    controlledCorner ?? innerCorner,
  );
  const isFree = behavior === "free";

  const snapFrameRef = useRef<number | null>(null);
  const snapTimerRef = useRef<number | null>(null);
  const clearSnapAnimation = () => {
    if (snapFrameRef.current !== null) {
      window.cancelAnimationFrame(snapFrameRef.current);
      snapFrameRef.current = null;
    }
    if (snapTimerRef.current !== null) {
      window.clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  };

  const {
    buttonRef,
    handleClick,
    handlePointerDown: dragPointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  } = useFabPointerDrag({
    size: UPLOAD_FAB_SIZE_PX,
    margin: UPLOAD_FAB_MARGIN_PX,
    onClick,
    dragMode: "transform",
    enabled: visible && isFree,
    getOrigin: (_container, rect) =>
      uploadFabCornerPosition(corner, rect.width, rect.height),
    onDragEnd: (position, container) => {
      const snapped = snapUploadFabCorner(
        position,
        container.width,
        container.height,
      );
      clearSnapAnimation();
      const button = buttonRef.current;
      if (button) {
        // Keep the visual position across the corner change: express the
        // dropped point relative to the NEW anchor, then animate to zero.
        const offsetX = position.x - snapped.position.x;
        const offsetY = position.y - snapped.position.y;
        button.style.transition = "none";
        button.style.transform = `translate3d(${String(offsetX)}px, ${String(offsetY)}px, 0)`;
        if (prefersReducedMotion()) {
          button.style.transition = "";
          button.style.transform = "";
        } else {
          snapFrameRef.current = window.requestAnimationFrame(() => {
            snapFrameRef.current = null;
            const current = buttonRef.current;
            if (!current) return;
            current.style.transition = `transform ${String(SNAP_ANIMATION_MS)}ms cubic-bezier(0.2, 0, 0, 1)`;
            current.style.transform = "translate3d(0px, 0px, 0)";
            snapTimerRef.current = window.setTimeout(() => {
              snapTimerRef.current = null;
              const settled = buttonRef.current;
              if (!settled) return;
              settled.style.transition = "";
              settled.style.transform = "";
            }, SNAP_ANIMATION_MS + 60);
          });
        }
      }
      if (controlledCorner === undefined) setInnerCorner(snapped.corner);
      onCornerChange?.(snapped.corner);
      saveUploadFabCorner(snapped.corner);
    },
    onDragCancel: () => {
      clearSnapAnimation();
      const button = buttonRef.current;
      if (button) {
        button.style.transition = "";
        button.style.transform = "";
      }
    },
    suppressClickAfterDrag: true,
  });

  const handlePointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    clearSnapAnimation();
    dragPointerDown(e);
  };

  // Hiding the bubble aborts transient drag/snap motion so the next show
  // starts from the persisted corner (the hidden button node is unmounted, so
  // its inline transform disappears with it).
  useEffect(() => {
    if (visible) return;
    if (snapFrameRef.current !== null) {
      window.cancelAnimationFrame(snapFrameRef.current);
      snapFrameRef.current = null;
    }
    if (snapTimerRef.current !== null) {
      window.clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  }, [visible]);

  useEffect(
    () => () => {
      if (snapFrameRef.current !== null) {
        window.cancelAnimationFrame(snapFrameRef.current);
      }
      if (snapTimerRef.current !== null) {
        window.clearTimeout(snapTimerRef.current);
      }
    },
    [],
  );

  if (!visible || behavior === "hidden") return null;

  // Anchoring on the bottom/left/right CSS edges keeps the button pinned to
  // its chosen corner when the content area is resized; dragging only adds a
  // transform on top.
  const style =
    corner === "bottom-right"
      ? { right: UPLOAD_FAB_MARGIN_PX, bottom: UPLOAD_FAB_MARGIN_PX }
      : { left: UPLOAD_FAB_MARGIN_PX, bottom: UPLOAD_FAB_MARGIN_PX };

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid="upload-fab"
      aria-label={label}
      title={label}
      onClick={isFree ? handleClick : onClick}
      onPointerDown={isFree ? handlePointerDown : undefined}
      onPointerMove={isFree ? handlePointerMove : undefined}
      onPointerUp={isFree ? handlePointerUp : undefined}
      onPointerCancel={isFree ? handlePointerCancel : undefined}
      onLostPointerCapture={isFree ? handlePointerCancel : undefined}
      style={style}
      className={`absolute z-40 w-12 h-12 rounded-full bg-white/80 dark:bg-[#2a2b2f]/80 text-gray-900 dark:text-white shadow-xl flex items-center justify-center ${
        isFree
          ? "touch-none select-none cursor-grab active:cursor-grabbing"
          : "cursor-pointer"
      } hover:shadow-2xl transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/50 will-change-transform`}
    >
      <Upload className="w-5 h-5 pointer-events-none" strokeWidth={2} />
      {badge !== undefined && (
        <span
          aria-hidden="true"
          className={
            badgeTone === "danger" ? DANGER_BADGE_CLASS : BRAND_BADGE_CLASS
          }
        >
          {badge}
        </span>
      )}
    </button>
  );
}
