import { useCallback, useEffect, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

/** The only button that starts a native window move. A right/middle press never
 *  does, so treating one as a drag would leave the window stuck in `grabbing`
 *  with nothing left to end it. */
const PRIMARY_BUTTON = 0;

export interface PipDragCursor {
  isDragging: boolean;
  handlePointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
}

/**
 * Tracks the native drag of the PiP top bar, so the pointer can read `grabbing`
 * for as long as the window is being moved.
 *
 * WHY the flag is shared with the view root and not kept on the bar: the move
 * is performed by the window, not by the bar, so the pointer leaves the bar the
 * moment the drag starts. The bar switches grab → grabbing for the instant the
 * press is on it, and the ROOT carries the same state afterwards — a cursor on
 * the bar wins over a cursor on the root, so only the pair covers the whole
 * gesture.
 */
export function usePipDragCursor(): PipDragCursor {
  const [isDragging, setDragging] = useState(false);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== PRIMARY_BUTTON) return;
      // The icons in the bar are affordances, not part of the handle: Tauri's
      // own drag script skips clickable elements, and a press on one of them is
      // a click — entering `grabbing` there would advertise a move the user is
      // not performing.
      const target = event.target;
      if (target instanceof Element && target.closest("button") !== null) {
        return;
      }
      setDragging(true);
    },
    [],
  );

  useEffect(() => {
    if (!isDragging) return;

    const endDrag = (): void => {
      setDragging(false);
    };
    // The native move loop owns the pointer and can swallow the release
    // (tauri#10767), so a move with no button held is the second way out:
    // without it the cursor would stay `grabbing` after the user let go.
    const endDragIfReleased = (event: MouseEvent): void => {
      if (event.buttons === 0) endDrag();
    };

    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    window.addEventListener("mouseup", endDrag);
    window.addEventListener("mousemove", endDragIfReleased);
    return () => {
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
      window.removeEventListener("mouseup", endDrag);
      window.removeEventListener("mousemove", endDragIfReleased);
    };
  }, [isDragging]);

  return { isDragging, handlePointerDown };
}
