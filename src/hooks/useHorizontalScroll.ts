import { useEffect, useRef } from "react";
import { captureError } from "../utils/errorLog";

const HORIZONTAL_SCROLL_MODULE = "useHorizontalScroll";
const DRAG_THRESHOLD_PX = 5;
const PRIMARY_POINTER_BUTTON = 0;

export interface HorizontalScrollOptions {
  // Auto-scroll to the trailing edge whenever this value changes identity
  // (compared with Object.is, exactly like React's own dependency check).
  // The breadcrumbs pass their current path here: entering a subfolder and
  // going back both change it, so the deepest crumb stays visible at the
  // right edge. Optional — call sites that only need wheel + drag keep the
  // single-argument signature.
  scrollToEndKey?: unknown;
}

// Shared wheel + pointer-drag horizontal scrolling for an overflow-x-auto
// container whose scrollbar is hidden (App.css hides every scrollbar). Single
// source of truth for the breadcrumbs (TopNavigationBar + FolderBreadcrumb):
// - mouse wheel emits deltaY, which overflow-x-auto does not map to
//   scrollLeft, so the wheel handler feeds deltaY + deltaX into scrollLeft.
// - React 19 attaches wheel passively at the root where preventDefault would
//   be ignored, hence a native non-passive listener.
export function useHorizontalScroll<T extends HTMLElement = HTMLDivElement>(
  enabled = true,
  options: HorizontalScrollOptions = {},
) {
  const ref = useRef<T | null>(null);
  const { scrollToEndKey } = options;
  const dragStartRef = useRef<{
    pointerId: number;
    startX: number;
    startScrollLeft: number;
  } | null>(null);
  const isDraggingRef = useRef(false);
  // Set once a gesture crosses DRAG_THRESHOLD_PX so the trailing click on a
  // crumb button is swallowed instead of navigating. Reset on the next
  // pointerdown (and consumed by the first click capture).
  const suppressClickRef = useRef(false);

  // Auto-scroll to the trailing edge on mount and whenever the caller's key
  // changes. Assigning scrollWidth (instead of scrollWidth - clientWidth) lets
  // the browser clamp to the real maximum. Its own effect (not combined with
  // the listener one) so a key change never re-binds the wheel/pointer
  // handlers mid-gesture.
  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
  }, [enabled, scrollToEndKey]);

  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      el.scrollLeft += e.deltaY + e.deltaX;
    };

    // Why: capture only starts once the pointer actually moves beyond
    // DRAG_THRESHOLD_PX. Capturing on pointerdown would retarget pointerup
    // (and the subsequent click) to this container, so a plain click on a
    // crumb button would never fire its onClick.
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== PRIMARY_POINTER_BUTTON) return;
      // A second finger/pointer must not hijack an in-flight gesture.
      if (dragStartRef.current) return;
      suppressClickRef.current = false;
      dragStartRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startScrollLeft: el.scrollLeft,
      };
    };

    const onPointerMove = (e: PointerEvent) => {
      const drag = dragStartRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (!isDraggingRef.current) {
        if (Math.abs(e.clientX - drag.startX) <= DRAG_THRESHOLD_PX) return;
        isDraggingRef.current = true;
        try {
          el.setPointerCapture(e.pointerId);
        } catch (err) {
          void captureError({
            level: "warn",
            source: HORIZONTAL_SCROLL_MODULE,
            message: `set-pointer-capture-failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      el.scrollLeft = drag.startScrollLeft - (e.clientX - drag.startX);
    };

    const endDrag = (e: PointerEvent) => {
      const drag = dragStartRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      const didDrag = isDraggingRef.current;
      isDraggingRef.current = false;
      if (didDrag) {
        suppressClickRef.current = true;
        try {
          if (el.hasPointerCapture(e.pointerId)) {
            el.releasePointerCapture(e.pointerId);
          }
        } catch (err) {
          void captureError({
            level: "warn",
            source: HORIZONTAL_SCROLL_MODULE,
            message: `release-pointer-capture-failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      dragStartRef.current = null;
    };

    // Capture phase: runs before React's delegated click handler (and before
    // the crumb's own bubble handler), so a drag that ends over a button can
    // never trigger navigation. A plain click never sets suppressClickRef.
    const onClickCapture = (e: MouseEvent) => {
      if (!suppressClickRef.current) return;
      suppressClickRef.current = false;
      e.preventDefault();
      e.stopPropagation();
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("click", onClickCapture, true);
    // Track the gesture on window (capture phase) so the drag keeps working
    // when the pointer leaves the container before/after crossing the
    // threshold, and pointerup/pointercancel are never missed.
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", endDrag, true);
    window.addEventListener("pointercancel", endDrag, true);
    return () => {
      dragStartRef.current = null;
      isDraggingRef.current = false;
      suppressClickRef.current = false;
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", endDrag, true);
      window.removeEventListener("pointercancel", endDrag, true);
    };
  }, [enabled]);

  return ref;
}
