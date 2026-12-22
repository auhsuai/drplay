import { useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import {
  clampFabPosition,
  type FabPosition,
} from "../utils/downloadFabPosition";

/**
 * Shared pointer-drag behaviour for the floating bubbles (download + upload).
 * A press shorter than 5px is a click; past that the button moves freely,
 * clamped inside the content area. The caller decides what to do with the
 * dropped position (keep it, or snap to a corner).
 *
 * Two move modes:
 * - "state" (default): calls `onDragMove` on every pointermove so the caller
 *   can position the button through React state (DownloadFab).
 * - "transform": writes `translate3d` straight to the button node, with the
 *   container rect cached at pointerdown. No React render and no layout read
 *   per move, which keeps dragging smooth in WebView2 (UploadFab).
 */
export const FAB_DRAG_CLICK_THRESHOLD_PX = 5;

export interface FabContainerSize {
  width: number;
  height: number;
}

interface DragSession {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  dragged: boolean;
  lastX: number;
  lastY: number;
  containerWidth: number;
  containerHeight: number;
}

export interface UseFabPointerDragOptions {
  /** Square bounding box of the button, used for clamping (px). */
  size: number;
  /** Inner gap to the content-area edges (px). */
  margin: number;
  onClick: () => void;
  /** Starting top-left in content-area coordinates for a new drag. */
  getOrigin: (container: HTMLElement, rect: DOMRect) => FabPosition;
  onDragMove?: (position: FabPosition) => void;
  onDragEnd: (position: FabPosition, container: FabContainerSize) => void;
  /** Called when pointercancel / lost capture aborts an active drag. */
  onDragCancel?: () => void;
  /** Ignore the browser's synthetic click right after a drag ends. */
  suppressClickAfterDrag?: boolean;
  /** See the header: React-state moves vs direct translate3d writes. */
  dragMode?: "state" | "transform";
  /** When false, any in-flight drag session is dropped (e.g. bubble hidden). */
  enabled?: boolean;
}

function describePointerError(error: unknown): string {
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return `${error.name}: ${error.message}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return "UnknownError";
}

export function useFabPointerDrag({
  size,
  margin,
  onClick,
  getOrigin,
  onDragMove,
  onDragEnd,
  onDragCancel,
  suppressClickAfterDrag = false,
  dragMode = "state",
  enabled = true,
}: UseFabPointerDragOptions) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const onClickRef = useRef(onClick);
  // Pointer click already fired onClickRef in handlePointerUp; the synthetic
  // click that follows must not fire it a second time.
  const pointerClickedRef = useRef(false);
  const suppressClickRef = useRef(false);
  // Sync outside render (react-hooks/refs): the pointer-up handler reads the
  // latest onClick without re-binding the drag handlers.
  useEffect(() => {
    onClickRef.current = onClick;
  });

  // An unmount mid-drag must not leave a stale drag session behind.
  useEffect(
    () => () => {
      dragRef.current = null;
    },
    [],
  );

  // Hiding the bubble aborts any in-flight drag.
  useEffect(() => {
    if (enabled) return;
    dragRef.current = null;
    suppressClickRef.current = false;
  }, [enabled]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    // Primary pointer only: right/middle clicks and secondary touches must
    // not start a drag or steal capture from a context menu.
    if (typeof e.button === "number" && e.button !== 0) return;
    const button = buttonRef.current;
    if (!button) return;
    const container = button.offsetParent as HTMLElement | null;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const origin = getOrigin(container, rect);
    suppressClickRef.current = false;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: origin.x,
      originY: origin.y,
      dragged: false,
      lastX: origin.x,
      lastY: origin.y,
      containerWidth: rect.width,
      containerHeight: rect.height,
    };
    if (dragMode === "transform") {
      // A new grab interrupts any in-flight snap transition.
      button.style.transition = "none";
      button.style.transform = "";
    }
    // jsdom has no active pointer to capture; a real browser does, so moves
    // outside the button still reach these handlers there.
    if (typeof button.setPointerCapture !== "function") return;
    try {
      button.setPointerCapture(e.pointerId);
    } catch (error) {
      // Capture is best-effort (events on the button still reach the drag
      // handlers). NotFoundError is the expected jsdom / pointer-released
      // case; anything else is logged with context.
      if (!(
        typeof DOMException !== "undefined" &&
        error instanceof DOMException &&
        error.name === "NotFoundError"
      )) {
        console.warn("[useFabPointerDrag] setPointerCapture failed", {
          pointerId: e.pointerId,
          reason: describePointerError(error),
        });
      }
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    const button = buttonRef.current;
    const container = button?.offsetParent as HTMLElement | null;
    if (!drag || !button || !container || e.pointerId !== drag.pointerId)
      return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.dragged && Math.hypot(dx, dy) < FAB_DRAG_CLICK_THRESHOLD_PX) {
      return;
    }
    drag.dragged = true;
    // Transform mode reuses the pointerdown rect: no layout read per move.
    const rect =
      dragMode === "transform"
        ? { width: drag.containerWidth, height: drag.containerHeight }
        : container.getBoundingClientRect();
    const clamped = clampFabPosition(
      drag.originX + dx,
      drag.originY + dy,
      rect.width,
      rect.height,
      size,
      margin,
    );
    drag.lastX = clamped.x;
    drag.lastY = clamped.y;
    drag.containerWidth = rect.width;
    drag.containerHeight = rect.height;
    if (dragMode === "transform") {
      const offsetX = clamped.x - drag.originX;
      const offsetY = clamped.y - drag.originY;
      button.style.transform = `translate3d(${String(offsetX)}px, ${String(offsetY)}px, 0)`;
    } else {
      onDragMove?.(clamped);
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (drag.dragged) {
      if (suppressClickAfterDrag) suppressClickRef.current = true;
      onDragEnd(
        { x: drag.lastX, y: drag.lastY },
        { width: drag.containerWidth, height: drag.containerHeight },
      );
      return;
    }
    pointerClickedRef.current = true;
    onClickRef.current();
  };

  const handlePointerCancel = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    suppressClickRef.current = false;
    if (dragMode === "transform") {
      const button = buttonRef.current;
      if (button) {
        button.style.transition = "";
        button.style.transform = "";
      }
    }
    onDragCancel?.();
  };

  const handleClick = () => {
    // Pointer drags already fire the click via handlePointerUp; a keyboard
    // Enter/Space has no pointer events, so it needs onClick. Guard against
    // double-firing after a pointer click, and ignore the synthetic click
    // that follows a drag when requested.
    if (pointerClickedRef.current) {
      pointerClickedRef.current = false;
      return;
    }
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onClickRef.current();
  };

  return {
    buttonRef,
    handleClick,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  };
}
