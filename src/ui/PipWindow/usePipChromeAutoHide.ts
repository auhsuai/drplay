import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { isPipToggleChord, shouldPassPipSkipEnterKey } from "./pipSkipKeys";

/** Matches FULLSCREEN_CHROME_HIDE_MS (player/useFullscreenChrome):
 *  the two chrome surfaces are the same affordance on two windows, so they
 *  must disappear after the same idle window. A 2.5s hold here read as "PiP
 *  keeps its controls up" while fullscreen had already cleared. */
const CONTROLS_HIDE_MS = 1_000;
/** Below this viewport height the fixed-px overlays would cover most of the
 *  picture, so the PiP chrome switches to a single compact row. */
const COMPACT_HEIGHT_PX = 340;
/**
 * Marks the one chrome root in this document (the `pip-controls` node, which
 * owns `aria-hidden`/`inert`/the fade). The hide-time hit test resolves the
 * pointer against it, so the selector is a named constant — never a magic string
 * at a call site.
 */
const PIP_CHROME_SELECTOR = "[data-pip-chrome]";

/** Last known pointer position, in CSS px, relative to the viewport. */
interface PointerPoint {
  x: number;
  y: number;
}

/**
 * Is the recorded pointer position over the PiP chrome RIGHT NOW?
 *
 * WHY a hit test: while hidden the chrome root is `pointer-events-none` and
 * `inert`, so a flick that lands where the transport trio is hits the VIDEO and
 * reveals the chrome without ever firing a `pointerenter` on the trio. The
 * pointer then never moves again, and enter/leave (the fast path) can never
 * learn the truth. This is the authoritative check at fire time.
 *
 * When the chrome is hidden the hit test resolves to the video (the root takes
 * no pointer events), so this fallback can never pin a hidden chrome open; and
 * with no recorded point (never moved, or the pointer left the document) it
 * answers "no evidence" rather than "hovered".
 */
function isPointOnPipChrome(point: PointerPoint | null): boolean {
  if (point === null) return false;
  // Belt and braces: jsdom (and any environment without hit testing) has no
  // `elementFromPoint`; "no hit test" must degrade to "no evidence".
  if (typeof document.elementFromPoint !== "function") return false;
  const hit = document.elementFromPoint(point.x, point.y);
  return hit instanceof Element && hit.closest(PIP_CHROME_SELECTOR) !== null;
}

export interface PipChromeAutoHide {
  /** Attach to the view's root element: the idle countdown refuses to hide the
   *  chrome while keyboard focus is inside it. Owned here so the callbacks
   *  below can stay dependency-free. */
  rootRef: RefObject<HTMLDivElement | null>;
  controlsVisible: boolean;
  compact: boolean;
  revealControls: () => void;
  scheduleHide: () => void;
  cancelHide: () => void;
}

/**
 * Owns everything about the PiP chrome's visibility: the idle countdown, the
 * reveal triggers, the compact-layout flag, and the two document-level blocks
 * that must live as long as the window does.
 *
 * Callback identities are deliberately stable (empty deps): the keydown
 * listeners below are re-registered whenever `revealControls` changes, and
 * `pip-state` arrives several times a second while playing — a dependency on
 * state here would churn listeners at that rate. `rootRef` is a stable ref
 * object owned by this hook, so reading it never needs a dependency.
 */
export function usePipChromeAutoHide(): PipChromeAutoHide {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [compact, setCompact] = useState(
    () => window.innerHeight <= COMPACT_HEIGHT_PX,
  );
  const hideTimerRef = useRef<number | null>(null);
  // Last pointer position, read only by the hide-time hit test.
  const pointerPointRef = useRef<PointerPoint | null>(null);

  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
    }
    const run = (): void => {
      hideTimerRef.current = null;
      // THE hide decision: the trio's enter/leave is only the fast path, because
      // the chrome can become hittable under a pointer that never moves again
      // (`inert` + `pointer-events-none` while hidden means the flick lands on
      // the video and fires no enter). Still on the chrome => keep a full window
      // running instead of fading the control out under the cursor.
      if (isPointOnPipChrome(pointerPointRef.current)) {
        hideTimerRef.current = window.setTimeout(run, CONTROLS_HIDE_MS);
        return;
      }
      const active = document.activeElement;
      const focusInside =
        active instanceof HTMLElement &&
        active !== rootRef.current &&
        rootRef.current?.contains(active) === true &&
        active.matches(":focus-visible");
      if (focusInside) {
        hideTimerRef.current = window.setTimeout(run, CONTROLS_HIDE_MS);
        return;
      }
      setControlsVisible(false);
    };
    hideTimerRef.current = window.setTimeout(run, CONTROLS_HIDE_MS);
  }, []);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  const cancelHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    scheduleHide();
    return () => {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
  }, [scheduleHide]);

  // Where the pointer is, for the hide-time hit test above. Mount-scoped, like
  // every other listener in this hook: removed with the view, and the recorded
  // point is cleared on teardown so a stale one can never survive into a later
  // chrome lifecycle. Leaving the document clears the point too — after that the
  // window has no pointer position to answer from.
  useEffect(() => {
    const onPointerMove = (event: PointerEvent): void => {
      pointerPointRef.current = { x: event.clientX, y: event.clientY };
    };
    const onLeaveDocument = (): void => {
      pointerPointRef.current = null;
    };
    window.addEventListener("pointermove", onPointerMove);
    document.documentElement.addEventListener("pointerleave", onLeaveDocument);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener(
        "pointerleave",
        onLeaveDocument,
      );
      pointerPointRef.current = null;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (): void => {
      revealControls();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [revealControls]);

  // The PiP document is a bare video surface: NO shortcut may reach the app
  // from here, not even the app's own transport keys (Space, arrows, M/P/N/F,
  // ...), which are bound on `window` in the main document. A capture-phase
  // listener on `window` is the earliest stop on the propagation path, so
  // every bubble-phase handler — this view's reveal listener above and any
  // future shortcut handler — receives the event already default-prevented and
  // stops acting on it.
  //
  // The PiP toggle is the ONE exception: the toggle listener in the window
  // bridge turns it into the "return" action, so it is deliberately left
  // untouched here. WHICH chord that is comes from the registry, so a rebound
  // toggle keeps its exception and every other chord — including modifier
  // variants of the toggle — is swallowed without an action.
  //
  // `Enter` is the ONE other exception, and only while a prompt is on offer.
  // The PiP window has no prompt of its own: the main window publishes one, and
  // Enter is swallowed here like every other key. It must pass through ONLY
  // while a prompt is actually being offered, otherwise a stray Enter would do
  // nothing (at best) or reach a surface that should stay inert. The flag is
  // read at event time from module scope, so this listener keeps a stable
  // identity and is never re-registered by incoming state.
  useEffect(() => {
    const blockPipShortcuts = (event: KeyboardEvent): void => {
      // Reveal first: blocking a key must not also cost the user the chrome.
      revealControls();
      if (isPipToggleChord(event)) return;
      if (shouldPassPipSkipEnterKey(event)) return;
      // Composing events are blocked too: this document has no text input, so
      // cancelling them cannot break a composition, and letting them through
      // would leave one path by which a shortcut could reach the app.
      event.preventDefault();
    };
    window.addEventListener("keydown", blockPipShortcuts, { capture: true });
    return () => {
      // The options object must match the one above, otherwise the removal
      // silently misses and the block outlives the view.
      window.removeEventListener("keydown", blockPipShortcuts, {
        capture: true,
      });
    };
  }, [revealControls]);

  useEffect(() => {
    const onResize = (): void => {
      setCompact(window.innerHeight <= COMPACT_HEIGHT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, []);

  // The main window blocks the context menu in `useAppGlobalEvents`, but that
  // hook only mounts inside `App` — this document renders `PipWindowView`
  // instead, so WebView2 would otherwise offer reload / save as / inspect /
  // print inside the floating player. Install the same blanket block here,
  // scoped to this document and removed with the view.
  useEffect(() => {
    const blockContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
    };
    document.addEventListener("contextmenu", blockContextMenu);
    return () => {
      document.removeEventListener("contextmenu", blockContextMenu);
    };
  }, []);

  return {
    rootRef,
    controlsVisible,
    compact,
    revealControls,
    scheduleHide,
    cancelHide,
  };
}
