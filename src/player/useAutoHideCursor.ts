import { useCallback, useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { describeError } from "../lib/mpvProtocol";
import { captureError } from "../utils/errorLog";

export const CURSOR_IDLE_HIDE_MS = 2000;

/** Marks the volume rail (a non-button control) for the rest-time hit test. */
const CURSOR_CONTROL_SELECTOR =
  "button, [role='slider'], [data-cursor-control]";

export interface UseAutoHideCursorParams {
  /** Cursor auto-hide is active only while the NowPlaying video overlay is open. */
  enabled: boolean;
  /** Suspends hiding while a menu/dialog is open. */
  suspended: boolean;
  /** Suspends hiding while playback is paused. */
  paused?: boolean;
}

export interface UseAutoHideCursorResult {
  /** Reveal the cursor and restart the idle countdown (stable identity). */
  revealCursor: () => void;
}

const CURSOR_HIDDEN_CLASS = "drplay-cursor-hidden";

/** Last known pointer position, in CSS px, relative to the viewport. */
interface PointerPoint {
  x: number;
  y: number;
}

/**
 * Is the recorded pointer position over an interactive control RIGHT NOW?
 * Resting on a control emits no activity, so only a hide-time hit test can
 * keep the cursor visible there. Blank bar space and the video surface are
 * deliberately not controls: the cursor may still auto-hide over them.
 */
function isPointOverCursorControl(point: PointerPoint | null): boolean {
  if (point === null) return false;
  if (typeof document.elementFromPoint !== "function") return false;
  const hit = document.elementFromPoint(point.x, point.y);
  return (
    hit instanceof Element && hit.closest(CURSOR_CONTROL_SELECTOR) !== null
  );
}

export function useAutoHideCursor({
  enabled,
  suspended,
  paused = false,
}: UseAutoHideCursorParams): UseAutoHideCursorResult {
  const enabledRef = useRef(enabled);
  const suspendedRef = useRef(suspended);
  const pausedRef = useRef(paused);
  const desiredVisibleRef = useRef(true);
  const visibilityRequestRef = useRef(0);
  const hideTimerRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);
  const pressedRef = useRef(false);
  const pointerPointRef = useRef<PointerPoint | null>(null);
  const armTimerRef = useRef<() => void>(() => {});

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    suspendedRef.current = suspended;
  }, [suspended]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current === null) return;
    window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = null;
  }, []);

  const applyVisibility = useCallback((visible: boolean) => {
    // Keep the CSS state in sync even for no-op native calls.
    document.documentElement.classList.toggle(CURSOR_HIDDEN_CLASS, !visible);

    if (desiredVisibleRef.current === visible) return;

    const previousVisible = desiredVisibleRef.current;
    desiredVisibleRef.current = visible;
    const requestId = ++visibilityRequestRef.current;

    let win: ReturnType<typeof getCurrentWindow>;
    try {
      win = getCurrentWindow();
    } catch (e: unknown) {
      if (requestId !== visibilityRequestRef.current) return;
      void captureError({
        level: "warn",
        source: "useAutoHideCursor",
        message: `set-cursor-visible-failed: ${describeError(e)}`,
        kind: "set-cursor-visible-failed",
      });
      desiredVisibleRef.current = previousVisible;
      document.documentElement.classList.toggle(
        CURSOR_HIDDEN_CLASS,
        !previousVisible,
      );
      return;
    }

    void win.setCursorVisible(visible).then(
      () => {
        // Success: a newer request supersedes this one; do nothing stale.
      },
      (e: unknown) => {
        if (requestId !== visibilityRequestRef.current) return;
        void captureError({
          level: "warn",
          source: "useAutoHideCursor",
          message: `set-cursor-visible-failed: ${describeError(e)}`,
          kind: "set-cursor-visible-failed",
        });
        desiredVisibleRef.current = previousVisible;
        document.documentElement.classList.toggle(
          CURSOR_HIDDEN_CLASS,
          !previousVisible,
        );
      },
    );
  }, []);

  const armTimer = useCallback(() => {
    clearHideTimer();
    if (
      !enabledRef.current ||
      suspendedRef.current ||
      pausedRef.current ||
      pressedRef.current
    ) {
      return;
    }
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      if (isPointOverCursorControl(pointerPointRef.current)) {
        applyVisibility(true);
        armTimerRef.current();
        return;
      }
      applyVisibility(false);
    }, CURSOR_IDLE_HIDE_MS);
  }, [clearHideTimer, applyVisibility]);

  useEffect(() => {
    armTimerRef.current = armTimer;
  }, [armTimer]);

  const revealCursor = useCallback(() => {
    applyVisibility(true);
    if (enabledRef.current) armTimer();
  }, [applyVisibility, armTimer]);

  // enabled transitions
  useEffect(() => {
    enabledRef.current = enabled;
    if (!enabled) {
      clearHideTimer();
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      applyVisibility(true);
      return;
    }
    applyVisibility(true);
    armTimer();
    return () => {
      clearHideTimer();
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      applyVisibility(true);
    };
  }, [enabled, clearHideTimer, applyVisibility, armTimer]);

  // suspended transitions
  useEffect(() => {
    suspendedRef.current = suspended;
    if (!enabled) return;
    if (suspended) {
      clearHideTimer();
      applyVisibility(true);
    } else {
      applyVisibility(true);
      armTimer();
    }
  }, [suspended, enabled, clearHideTimer, applyVisibility, armTimer]);

  // paused transitions
  useEffect(() => {
    if (!enabled) return;
    if (paused) {
      clearHideTimer();
      applyVisibility(true);
    } else {
      applyVisibility(true);
      armTimer();
    }
  }, [paused, enabled, clearHideTimer, applyVisibility, armTimer]);

  // pointer activity (attached only while enabled)
  useEffect(() => {
    if (!enabled) return;

    const onActivity = (): void => {
      if (frameRef.current !== null) return;
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null;
        revealCursor();
      });
    };

    const onPointerMove = (event: PointerEvent): void => {
      pointerPointRef.current = { x: event.clientX, y: event.clientY };
      onActivity();
    };

    const onPointerDown = (event: PointerEvent): void => {
      pointerPointRef.current = { x: event.clientX, y: event.clientY };
      pressedRef.current = true;
      clearHideTimer();
      applyVisibility(true);
    };

    const onPointerUp = (event: PointerEvent): void => {
      pointerPointRef.current = { x: event.clientX, y: event.clientY };
      if (!pressedRef.current) return;
      pressedRef.current = false;
      revealCursor();
    };

    const onLeaveDocument = (): void => {
      pointerPointRef.current = null;
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    document.documentElement.addEventListener("pointerleave", onLeaveDocument);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      document.documentElement.removeEventListener(
        "pointerleave",
        onLeaveDocument,
      );
      pressedRef.current = false;
      pointerPointRef.current = null;
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      clearHideTimer();
    };
  }, [enabled, revealCursor, clearHideTimer, applyVisibility]);

  // window blur/focus
  useEffect(() => {
    if (!enabled) return;

    const onBlur = (): void => {
      pressedRef.current = false;
      clearHideTimer();
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      applyVisibility(true);
    };
    const onFocus = (): void => {
      if (!enabledRef.current) return;
      applyVisibility(true);
      if (!suspendedRef.current) armTimer();
    };

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, clearHideTimer, applyVisibility, armTimer]);

  return { revealCursor };
}
