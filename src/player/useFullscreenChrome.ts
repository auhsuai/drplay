import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * Inactivity window before the fullscreen player bar hides itself. Named
 * constant (Luật 4): the ONLY place a fullscreen-chrome delay is written down.
 */
export const FULLSCREEN_CHROME_HIDE_MS = 1000;

/**
 * Marks every control that floats over the fullscreen picture (the floating bar
 * root, the collapse chevron). A hide-time hit test resolves the pointer against
 * this attribute, so the selector lives here as a named constant — never as a
 * magic string at a call site.
 */
const CHROME_SURFACE_SELECTOR = "[data-chrome-surface]";

/** Last known pointer position, in CSS px, relative to the viewport. */
interface PointerPoint {
  x: number;
  y: number;
}

/**
 * Is the recorded pointer position over a chrome surface RIGHT NOW?
 *
 * WHY a hit test instead of only enter/leave: while the chrome is hidden the bar
 * is `pointer-events-none`, so it cannot receive a `pointerenter`. A fast flick
 * that lands inside the bar's box therefore hits the PICTURE, reveals the chrome
 * and produces no enter on the bar — after which the pointer never moves again.
 * Enter/leave is the fast path; this is the authoritative check at fire time.
 *
 * No recorded point (the pointer never moved, or it left the document) is NOT
 * evidence of a hover: the countdown keeps its normal behaviour instead of
 * pinning the chrome open forever.
 */
function isPointOverChromeSurface(point: PointerPoint | null): boolean {
  if (point === null) return false;
  // Belt and braces: jsdom (and any environment without hit testing) has no
  // `elementFromPoint`; "no hit test" must degrade to "no evidence".
  if (typeof document.elementFromPoint !== "function") return false;
  const hit = document.elementFromPoint(point.x, point.y);
  return (
    hit instanceof Element && hit.closest(CHROME_SURFACE_SELECTOR) !== null
  );
}

/**
 * Pointer handlers for ONE interactive chrome control (the floating bar root,
 * the collapse chevron). A pointer RESTING on a control produces no activity
 * events at all, so activity alone cannot keep the chrome up — these are the
 * "the pointer is on a control" signal.
 *
 * Both handlers are stable for the life of the hook and the object identity is
 * stable too (it is spread onto React elements on every render).
 */
export interface ChromeHoverHandlers {
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

export interface FullscreenChrome {
  /** Whether the controls should be painted. */
  chromeVisible: boolean;
  /** User activity: show + restart the countdown. */
  revealChrome: () => void;
  /** Suspends the auto-hide while a menu is open; closing resumes a fresh count. */
  setMenuOpen: (open: boolean) => void;
  /** Suspends the auto-hide while the pointer rests on a chrome control. */
  chromeHoverHandlers: ChromeHoverHandlers;
}

export interface UseFullscreenChromeParams {
  /**
   * Auto-hide applies ONLY here. Outside fullscreen the windowed layout is
   * unchanged (the bar is a layout row and always painted), so this hook is
   * inert and attaches no listeners at all.
   */
  isFullscreen: boolean;
  /** Keeps the controls visible while playback is paused. */
  paused?: boolean;
}

/**
 * The SINGLE owner of the fullscreen player-bar visibility policy: one state,
 * one timer. App owns it because App owns `isPlayerFullscreen` and the player
 * command context, so the keyboard path and the window-fullscreen path reach
 * the same instance.
 *
 * Why it exists at all: in fullscreen the bar floats OVER the video, so it has
 * to get out of the way or the picture is permanently covered.
 *
 * Invariants this enforces:
 *  - ONE timer, always cleared before a new one is armed (no racing timers
 *    across fullscreen transitions).
 *  - The hide runs only in fullscreen, so the windowed layout is untouched.
 *  - A menu suspends it; closing the menu restarts a fresh full countdown
 *    (never resumes the remainder of a stale one).
 *  - A paused video and a held pointer (seek/volume drag) suspend it too;
 *    releasing starts a fresh full countdown.
 *  - Pointer activity is coalesced through ONE rAF, so a 50-event mouse sweep
 *    produces at most one state update, and the listener exists only while
 *    fullscreen (enter/exit/unmount all leave zero listeners and zero timers).
 */
export function useFullscreenChrome({
  isFullscreen,
  paused = false,
}: UseFullscreenChromeParams): FullscreenChrome {
  // The state is the NEGATIVE ("hidden") on purpose. The windowed layout must
  // show the bar unconditionally, so `chromeVisible` is DERIVED:
  // not fullscreen -> always visible, no state write needed on exit. That
  // keeps the exit path free of a cascading setState and makes the invariant
  // impossible to violate.
  const [hidden, setHidden] = useState(false);
  const chromeVisible = !isFullscreen || !hidden;

  // Refs, not state, for everything a stable callback must read: `revealChrome`
  // and `setMenuOpen` are handed to React event props and to the command
  // context, so their identity must never change.
  const hideTimerRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);
  const menuOpenRef = useRef(false);
  // TRUE while the pointer rests on a chrome control. A SECOND term in the same
  // suspension check (never a second timer): the bar must not hide under the
  // cursor, and a resting pointer emits no activity to restart anything.
  // Deliberately NOT reset on fullscreen exit: the pointer can still be on the
  // bar when the user leaves and re-enters, which is the same true hover.
  const chromeHoveredRef = useRef(false);
  // TRUE while a pointer is held down (seek/volume drag): the countdown must
  // not run out from under a drag, and release starts a fresh full window.
  const pressedRef = useRef(false);
  const pausedRef = useRef(paused);
  // The last pointer position, recorded by the fullscreen-only activity effect.
  // Read ONLY by the hide-time hit test; null when the pointer never moved or
  // has left the document (a stale point must never pin the chrome open).
  const pointerPointRef = useRef<PointerPoint | null>(null);
  // Lets the hide tick re-arm itself. A `useCallback` cannot reference its own
  // const (react-hooks/refs: "accessed before it is declared"), so the arming
  // callback is mirrored into this ref — the same pattern as `isFullscreenRef`
  // below, and just as safe: the tick only ever runs from a timer, i.e. after
  // the mirror effect has committed.
  const armHideTimerRef = useRef<() => void>(() => {
    /* replaced by the mirror effect before any timer can fire */
  });
  const isFullscreenRef = useRef(isFullscreen);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current === null) return;
    window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = null;
  }, []);

  /**
   * The ONE suspend/resume pair both suspension sources share (an open menu and
   * a hovered control): stop the countdown and paint the chrome now.
   */
  const suspendHide = useCallback(() => {
    clearHideTimer();
    setHidden(false);
  }, [clearHideTimer]);

  /** Arms the single idle timer, whose tick is the ONLY place that hides. */
  const armHideTimer = useCallback(() => {
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      // THE hide decision: enter/leave is only the fast path, because a surface
      // can become hittable under a pointer that never moves again (while hidden
      // the bar is `pointer-events-none`, so that flick hits the picture and
      // fires no enter). Ask where the pointer actually is; still on a control
      // => keep a full window running instead of hiding under the cursor.
      if (isPointOverChromeSurface(pointerPointRef.current)) {
        armHideTimerRef.current();
        return;
      }
      setHidden(true);
    }, FULLSCREEN_CHROME_HIDE_MS);
  }, []);

  const startHideTimer = useCallback(() => {
    clearHideTimer();
    // Suspended outside fullscreen (nothing to hide in the windowed layout),
    // while a menu is up (hiding under an open menu strands the user) and while
    // the pointer rests on a control (hiding under the cursor eats the click).
    if (
      !isFullscreenRef.current ||
      menuOpenRef.current ||
      chromeHoveredRef.current ||
      pausedRef.current ||
      pressedRef.current
    ) {
      return;
    }
    armHideTimer();
  }, [armHideTimer, clearHideTimer]);

  const revealChrome = useCallback(() => {
    setHidden(false);
    startHideTimer();
  }, [startHideTimer]);

  const setMenuOpen = useCallback(
    (open: boolean) => {
      menuOpenRef.current = open;
      if (open) {
        suspendHide();
        return;
      }
      // Fresh full countdown after the menu closes, never the remainder — and
      // refused entirely while the pointer is still resting on a control.
      startHideTimer();
    },
    [startHideTimer, suspendHide],
  );

  const hoverEnter = useCallback(() => {
    chromeHoveredRef.current = true;
    // Recorded outside fullscreen too (no timer exists there): entering
    // fullscreen FROM the bar's own button leaves the pointer on the bar, and
    // that must not start a countdown under the cursor.
    suspendHide();
  }, [suspendHide]);

  const hoverLeave = useCallback(() => {
    chromeHoveredRef.current = false;
    // Fresh full window from the leave, never the remainder of a stale one.
    startHideTimer();
  }, [startHideTimer]);

  const chromeHoverHandlers = useMemo<ChromeHoverHandlers>(
    () => ({ onPointerEnter: hoverEnter, onPointerLeave: hoverLeave }),
    [hoverEnter, hoverLeave],
  );

  // Mirror the props the stable callbacks read into refs, in an effect (a ref
  // write during render is not allowed by the compiler lint rules). Both
  // callbacks only ever run from an event handler or a timer — i.e. after
  // commit — so the mirror is never stale when they read it.
  useEffect(() => {
    isFullscreenRef.current = isFullscreen;
  }, [isFullscreen]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  // Same mirror for the timer-arming callback: the hide tick re-arms through it
  // instead of referencing itself. `armHideTimer` is stable (empty deps), so in
  // practice this writes once.
  useEffect(() => {
    armHideTimerRef.current = armHideTimer;
  }, [armHideTimer]);

  // Reset the hidden flag on the fullscreen ENTRY and when playback pauses,
  // using React's documented "adjust state while rendering" pattern (state,
  // not refs, so the compiler lint rules accept it): entering fullscreen or
  // pausing must always start from a visible bar. Doing it in an effect would
  // instead cascade an extra render and would show one frame of a stale hidden
  // bar.
  const [prevIsFullscreen, setPrevIsFullscreen] = useState(isFullscreen);
  const [prevPaused, setPrevPaused] = useState(paused);
  if (prevIsFullscreen !== isFullscreen || prevPaused !== paused) {
    setPrevIsFullscreen(isFullscreen);
    setPrevPaused(paused);
    if (isFullscreen && (prevIsFullscreen !== isFullscreen || paused)) {
      setHidden(false);
    }
  }

  // Fullscreen / pause transitions. Entering (while playing) arms the
  // countdown; leaving or pausing cancels it (and `chromeVisible` is already
  // derived back to true outside fullscreen). Idempotent: the cleanup runs on
  // every change AND on unmount, so repeated toggles cannot accumulate timers.
  useEffect(() => {
    if (!isFullscreen || paused) {
      clearHideTimer();
      return;
    }
    startHideTimer();
    return clearHideTimer;
  }, [isFullscreen, paused, clearHideTimer, startHideTimer]);

  // Pointer activity. Attached ONLY while fullscreen — outside it the hook has
  // no listeners at all, and the rAF guard means a full-window sweep costs one
  // state update per frame instead of one per event. The same listener also
  // records WHERE the pointer is: that is what the hide-time hit test reads, and
  // it is the only evidence available when the pointer rests on a control.
  useEffect(() => {
    if (!isFullscreen) return;

    const onActivity = (): void => {
      if (frameRef.current !== null) return;
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null;
        revealChrome();
      });
    };

    const onPointerMove = (event: PointerEvent): void => {
      // Recorded BEFORE the rAF coalescing guard: every move updates the
      // position, only the state update is throttled.
      pointerPointRef.current = { x: event.clientX, y: event.clientY };
      onActivity();
    };

    const onPointerDown = (event: PointerEvent): void => {
      pointerPointRef.current = { x: event.clientX, y: event.clientY };
      pressedRef.current = true;
      clearHideTimer();
      setHidden(false);
    };

    const onPointerUp = (event: PointerEvent): void => {
      pointerPointRef.current = { x: event.clientX, y: event.clientY };
      if (!pressedRef.current) return;
      pressedRef.current = false;
      startHideTimer();
    };

    const onBlur = (): void => {
      if (!pressedRef.current) return;
      pressedRef.current = false;
      startHideTimer();
    };

    // The pointer left the document: no position is known any more, so the hit
    // test must not answer from a stale point (that would pin the chrome open).
    const onLeaveDocument = (): void => {
      pointerPointRef.current = null;
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("blur", onBlur);
    // Keyboard users Tab into hidden controls otherwise: focusing any
    // element inside the fullscreen surface must reveal the chrome too.
    window.addEventListener("focusin", onActivity);
    document.documentElement.addEventListener("pointerleave", onLeaveDocument);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focusin", onActivity);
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
  }, [isFullscreen, revealChrome, clearHideTimer, startHideTimer]);

  return { chromeVisible, revealChrome, setMenuOpen, chromeHoverHandlers };
}
