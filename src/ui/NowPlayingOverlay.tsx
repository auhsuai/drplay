import {
  useCallback,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { NowPlayingView } from "./NowPlaying/NowPlayingView";
import {
  finishVideoHostSlide,
  snapVideoHostSlide,
  startVideoHostSlide,
} from "../lib/videoHost";
import { syncWindowBackdropColor } from "../lib/windowBackdrop";
import { SeekLabelHostContext } from "./components/seekLabelPlacement";
import type { PlayMode, Track } from "../types";
import type { MenuSection } from "../player/menuModel";
import type { VideoMenuAnchor } from "../player/useVideoMenu";
import type { ChromeHoverHandlers } from "../player/useFullscreenChrome";

interface NowPlayingOverlayProps {
  isOpen: boolean;
  currentTrack: Track | null;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onNextTrack: () => void;
  onPrevTrack: () => void;
  playMode: PlayMode;
  onTogglePlayMode: () => void;
  onBack: () => void;
  token: string | null;
  isShellLocked: boolean;
  /** Player fullscreen — a refinement of this overlay, never a second surface. */
  isFullscreen?: boolean;
  onToggleFullscreen?: (() => void) | undefined;
  /** Video playerbar More button: open the DrPlay video menu (Slice 2). */
  onOpenPlayerMenu?:
    ((section: MenuSection, anchor: VideoMenuAnchor) => void) | undefined;
  /** Right-click on the video area opens the same menu at the pointer. */
  onOpenVideoMenuAt?: ((x: number, y: number) => void) | undefined;
  /** Fullscreen chrome visibility, owned by App's useFullscreenChrome. */
  chromeVisible?: boolean | undefined;
  /** Player activity inside the video area reveals the chrome. */
  onRevealChrome?: (() => void) | undefined;
  /**
   * "The pointer is resting on a chrome control" seam, owned by the same hook.
   * Suspends the auto-hide so the control under the cursor stays clickable.
   */
  chromeHoverHandlers?: ChromeHoverHandlers | undefined;
  /** The PiP window owns the native video surface (see NowPlayingView). */
  isPipActive?: boolean;
}

/** Shared by the WAAPI slide and the tracker cap. */
export const OVERLAY_SLIDE_DURATION_MS = 280;
/** Lead before the slide: ~2 frames at 60Hz so the IPC reaches the native
 *  composition host before the shared begin time (late IPC still catches up). */
export const OVERLAY_SLIDE_LEAD_FRAMES = 2;
const NOMINAL_FRAME_MS = 1000 / 60;
export const OVERLAY_SLIDE_LEAD_MS =
  OVERLAY_SLIDE_LEAD_FRAMES * NOMINAL_FRAME_MS;
const OVERLAY_CLOSE_HIDE_MARGIN_MS = 80;
/** Close-slide fallback if the animation end event is ever lost. */
export const OVERLAY_CLOSE_HIDE_FALLBACK_MS =
  OVERLAY_SLIDE_LEAD_MS +
  OVERLAY_SLIDE_DURATION_MS +
  OVERLAY_CLOSE_HIDE_MARGIN_MS;
/** Upper bound for the curtain rAF loop if a WAAPI finish/cancel is lost. */
const OVERLAY_CURTAIN_TRACK_CAP_MS = OVERLAY_CLOSE_HIDE_FALLBACK_MS;

/**
 * One absolute schedule shared by the native DComp slide, the panel WAAPI and
 * the curtain WAAPI. The native side receives `beginTimeEpochMs` (wall-clock
 * epoch ms, mapped to QPC there); the DOM timeline starts at the same instant
 * because `timeOrigin + startTimeMs === beginTimeEpochMs`.
 */
export function slideBeginSchedule(
  nowEpochMs: number,
  timeOriginMs: number,
  leadMs: number,
): { beginTimeEpochMs: number; startTimeMs: number } {
  const beginTimeEpochMs = nowEpochMs + leadMs;
  return {
    beginTimeEpochMs,
    startTimeMs: beginTimeEpochMs - timeOriginMs,
  };
}

/** CSS custom property read by App.css to clip the Home shell (curtain). */
const CURTAIN_TOP_VAR = "--drplay-curtain-top";
const CURTAIN_SHELL_SELECTOR = ".drplay-curtain-shell";

function formatCssNumber(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/** 0 = Home fully visible (panel closed/below), 1 = Home fully covered. */
function curtainCoverFraction(topDip: number, viewportHeight: number): number {
  if (!(viewportHeight > 0) || !Number.isFinite(viewportHeight)) return 0;
  const raw = Number.isFinite(topDip) ? topDip : viewportHeight;
  const clamped = Math.min(Math.max(raw, 0), viewportHeight);
  return Math.min(1, Math.max(0, 1 - clamped / viewportHeight));
}

/** Curtain clip keyframe in percent (of the shell height): bottom inset =
 *  column below the moving panel top. Percentages avoid the Chromium
 *  composited clip-path px under-scaling desync with the sibling translate. */
function curtainClipKeyframe(topDip: number, viewportHeight: number): string {
  return `inset(0 0 ${formatCssNumber(curtainCoverFraction(topDip, viewportHeight) * 100)}% 0)`;
}

/**
 * Publish the curtain boundary (CSS px = DIP, 0..viewport height) for the Home
 * shell clip. 0 = fully open (Home clipped away), viewport height = closed
 * (full Home).
 */
function publishCurtainTop(topDip: number, viewportHeight: number): void {
  if (typeof document === "undefined") return;
  const height =
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  const raw = Number.isFinite(topDip) ? topDip : height;
  const clamped = Math.min(Math.max(raw, 0), height);
  document.documentElement.style.setProperty(
    CURTAIN_TOP_VAR,
    `${String(clamped)}px`,
  );
}

/** Parse the computed CSS `translate` value into a Y offset in CSS px (DIP).
 *  Percentages resolve against the overlay height (fixed inset-0 panel). */
export function parseTranslateYDip(
  translate: string,
  referenceHeight: number,
): number | null {
  const tokens = translate.trim().split(/\s+/);
  if (tokens.length < 2 || tokens[0] === "none") return null;
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(px|%)$/.exec(tokens[1] ?? "");
  if (!match) return null;
  const value = Number(match[1] ?? "");
  if (!Number.isFinite(value)) return null;
  return match[2] === "%" ? (value / 100) * referenceHeight : value;
}

function overlayViewportHeight(element: HTMLElement): number {
  const height = element.getBoundingClientRect().height;
  if (Number.isFinite(height) && height > 0) return height;
  return typeof window !== "undefined" && Number.isFinite(window.innerHeight)
    ? window.innerHeight
    : 0;
}

interface ActiveSlide {
  toOffsetDip: number;
  superseded: boolean;
}

export function NowPlayingOverlay({
  isOpen,
  currentTrack,
  isPlaying,
  onTogglePlay,
  onNextTrack,
  onPrevTrack,
  playMode,
  onTogglePlayMode,
  onBack,
  token,
  isShellLocked,
  isFullscreen = false,
  onToggleFullscreen,
  onOpenPlayerMenu,
  onOpenVideoMenuAt,
  chromeVisible,
  onRevealChrome,
  chromeHoverHandlers,
  isPipActive = false,
}: NowPlayingOverlayProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const animRef = useRef<Animation | null>(null);
  const curtainAnimRef = useRef<Animation | null>(null);
  const activeSlideRef = useRef<ActiveSlide | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const curtainFrameRef = useRef<number | null>(null);
  const curtainViewportHeightRef = useRef(0);
  const didMountRef = useRef(false);
  const lastOpenRef = useRef(isOpen);
  const intentOpenRef = useRef(isOpen);
  const initialOpenRef = useRef(isOpen);
  const mountedRef = useRef(false);
  const motionReduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const canAnimate =
    typeof Element !== "undefined" &&
    typeof Element.prototype.animate === "function";
  // Native video host lifetime: active from the open slide's start through the
  // close slide's end, then hidden. Decoupled from raw `isOpen`, which flips
  // immediately on close. Reduced motion / no WAAPI skip the close slide, so
  // the lifetime ends on the closing render itself.
  const [hostLifetimeActive, setHostLifetimeActive] = useState(isOpen);
  if (isOpen && !hostLifetimeActive) setHostLifetimeActive(true);
  if (!isOpen && hostLifetimeActive && (motionReduced || !canAnimate)) {
    setHostLifetimeActive(false);
  }
  const overlayActive = isOpen || hostLifetimeActive;

  // Rail labels (hover tooltip, skip prompt) portal into this overlay, not into
  // `document.body`. WHY: the overlay is a `z-[9999]` layer painting OVER the
  // body, so a body-level label would be hidden behind it — while INSIDE the
  // overlay the label still has to escape its own `overflow-hidden` /
  // `overflow-y-auto` content wrappers, which a `position: fixed` portal
  // achieves without leaving this stacking context. Held as STATE, not a ref:
  // the host element only exists after the first commit, and a ref read during
  // render would stay permanently `null` (the labels would fall back to the
  // body and be buried).
  const [labelHost, setLabelHost] = useState<HTMLDivElement | null>(null);
  const attachShell = useCallback((element: HTMLDivElement | null) => {
    shellRef.current = element;
    setLabelHost(element);
  }, []);
  const stopCurtainTracking = useCallback(() => {
    if (curtainFrameRef.current !== null) {
      window.cancelAnimationFrame(curtainFrameRef.current);
      curtainFrameRef.current = null;
    }
  }, []);

  // WAAPI on purpose: the CSS `transition-[translate]` entering transition
  // proved unreliable in WebView2 — the class flip and the first paint could
  // coalesce, so opening appeared instantly while closing animated. An
  // explicit animation always runs, whatever the paint timing.
  //
  // ONE property: `translate` (Tailwind v4's `transition-transform` expands to
  // transform/translate/scale/rotate and `transition-all` takes geometry too;
  // animating anything else makes the video look resized under the page).
  // 280ms, open ease-in-out (settles softly) / close ease-in (leaves
  // accelerating — the panel is already off-screen when it lands).
  // Reduced motion: no animation at all, the resting classes own both states.
  //
  // `useLayoutEffect` (not `useEffect`) so the animation is installed BEFORE
  // the browser paints the class flip; otherwise the open frame would flash at
  // its final position for one frame before the slide starts.
  useInsertionEffect(() => {
    intentOpenRef.current = isOpen;
    if (isOpen) syncWindowBackdropColor();
    // The initial state is already correct in the resting className — do not
    // animate mounting (the ref is written here, in the effect, never during
    // render: `react-hooks/refs`).
    if (!didMountRef.current) {
      didMountRef.current = true;
      lastOpenRef.current = isOpen;
      return;
    }
    // Only an actual open/close change starts a slide (an isPipActive change
    // while the overlay state is unchanged must not restart it).
    if (lastOpenRef.current === isOpen) return;
    lastOpenRef.current = isOpen;

    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }

    const el = shellRef.current;
    const fallbackViewportHeight =
      typeof window !== "undefined" && Number.isFinite(window.innerHeight)
        ? window.innerHeight
        : 0;
    const viewportHeight = el
      ? overlayViewportHeight(el)
      : fallbackViewportHeight;
    const toOffsetDip = isOpen ? 0 : viewportHeight;
    curtainViewportHeightRef.current = viewportHeight;

    if (!el) {
      // No shell to track: publish the resting final state so the curtain
      // never stays on a stale boundary.
      stopCurtainTracking();
      const previousCurtain = curtainAnimRef.current;
      curtainAnimRef.current = null;
      previousCurtain?.cancel();
      publishCurtainTop(toOffsetDip, viewportHeight);
      return;
    }

    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const canAnimate = typeof el.animate === "function" && !reducedMotion;

    // A rapid toggle supersedes the in-flight slide: its cancellation must not
    // snap/finish the native animation (the new start replaces it atomically).
    const previousSlide = activeSlideRef.current;
    const previousAnim = animRef.current;
    if (previousSlide) previousSlide.superseded = true;
    const cancelPrevious = (): void => {
      previousAnim?.oncancel?.(undefined as unknown as AnimationPlaybackEvent);
    };
    const cancelCurtain = (): void => {
      const previousCurtain = curtainAnimRef.current;
      curtainAnimRef.current = null;
      previousCurtain?.cancel();
    };

    if (!canAnimate) {
      // Reduced motion / no WAAPI: no DOM slide; snap the native slide_parent
      // to the final resting offset without animating. The curtain jumps to
      // the same final state with no rAF loop.
      cancelPrevious();
      cancelCurtain();
      animRef.current = null;
      activeSlideRef.current = null;
      stopCurtainTracking();
      publishCurtainTop(toOffsetDip, viewportHeight);
      snapVideoHostSlide(toOffsetDip);
      return;
    }

    // Continue from wherever the panel actually is mid-flight (rapid toggle);
    // after the class flip the computed value is already the DESTINATION, so
    // only a live animation is a trustworthy source. Otherwise the resting
    // class of the OPPOSITE state is the start.
    const inFlight = previousAnim;
    const computedTranslate = inFlight ? getComputedStyle(el).translate : "";
    const hasComputed = !!(computedTranslate && computedTranslate !== "none");
    const fromTranslate =
      inFlight && hasComputed ? computedTranslate : isOpen ? "0 100%" : "0 0";
    const toTranslate = isOpen ? "0 0" : "0 100%";
    const parsedFrom =
      inFlight && hasComputed
        ? parseTranslateYDip(computedTranslate, viewportHeight)
        : null;
    const fromOffsetDip = parsedFrom ?? (isOpen ? viewportHeight : 0);

    // Same clock instant for native DComp, panel WAAPI and curtain WAAPI:
    // epoch wall-clock for the IPC payload (native maps it to QPC) and the
    // equivalent document-timeline startTime for both WAAPI animations.
    const perfNow =
      typeof performance !== "undefined" && Number.isFinite(performance.now())
        ? performance.now()
        : 0;
    const timeOrigin =
      typeof performance !== "undefined" &&
      Number.isFinite(performance.timeOrigin)
        ? performance.timeOrigin
        : Date.now() - perfNow;
    const { beginTimeEpochMs, startTimeMs } = slideBeginSchedule(
      timeOrigin + perfNow,
      timeOrigin,
      OVERLAY_SLIDE_LEAD_MS,
    );

    // S4: start the native DComp slide FIRST (pending state set synchronously)
    // then the DOM WAAPI, so both animations begin as close as the single IPC
    // round-trip allows. The composition host slides ONLY the video visual
    // (`slide_parent`); the DOM WAAPI slides the panel. PiP owns the video in
    // another window, so the main composition host has no video to slide.
    const handled = isPipActive
      ? Promise.resolve(false)
      : startVideoHostSlide({
          direction: isOpen ? "open" : "close",
          fromDip: fromOffsetDip,
          toDip: toOffsetDip,
          durationMs: OVERLAY_SLIDE_DURATION_MS,
          beginTimeEpochMs,
        });

    cancelPrevious();
    cancelCurtain();
    // Curtain starts from the panel's current offset; the rAF loop below then
    // follows the panel's actual top edge every frame for the hide variable.
    stopCurtainTracking();
    publishCurtainTop(fromOffsetDip, viewportHeight);

    const easing = isOpen
      ? "cubic-bezier(0.4, 0, 0.2, 1)"
      : "cubic-bezier(0.4, 0, 1, 1)";
    const anim = el.animate(
      [{ translate: fromTranslate }, { translate: toTranslate }],
      {
        duration: OVERLAY_SLIDE_DURATION_MS,
        easing,
        fill: "both",
      },
    );
    anim.startTime = startTimeMs;
    // Same insertion effect / same tick as the panel slide: the Home shell's
    // clip follows the panel top through WAAPI (percent keyframes) instead of
    // a lagging CSS custom property, killing the ghost header strip.
    const curtainEl =
      typeof document !== "undefined"
        ? document.querySelector<HTMLElement>(CURTAIN_SHELL_SELECTOR)
        : null;
    const curtainAnim = curtainEl
      ? curtainEl.animate(
          [
            { clipPath: curtainClipKeyframe(fromOffsetDip, viewportHeight) },
            { clipPath: curtainClipKeyframe(toOffsetDip, viewportHeight) },
          ],
          {
            duration: OVERLAY_SLIDE_DURATION_MS,
            easing,
            fill: "both",
          },
        )
      : null;
    if (curtainAnim) {
      curtainAnim.startTime = startTimeMs;
      curtainAnimRef.current = curtainAnim;
    }
    const slide: ActiveSlide = {
      toOffsetDip,
      superseded: false,
    };
    const isClosing = !isOpen;
    let finished = false;
    const finish = (type: "transitionend" | "transitioncancel") => {
      if (finished) return;
      finished = true;
      if (!slide.superseded) {
        // Stop the curtain loop and publish the final boundary before the
        // settled-rect measure (same ordering as finishVideoHostSlide).
        stopCurtainTracking();
        publishCurtainTop(slide.toOffsetDip, viewportHeight);
        // Drop the WAAPI clip so the CSS var rule / closed state owns the
        // final value (publish-before-cancel keeps a same-tick paint coherent).
        if (curtainAnim && curtainAnimRef.current === curtainAnim) {
          curtainAnimRef.current = null;
          curtainAnim.cancel();
        }
        // Mode returns to idle before transitionend is dispatched so the
        // geometry settle path measures the translated final DOM rect.
        finishVideoHostSlide(slide.toOffsetDip, handled);
      }
      window.dispatchEvent(
        new TransitionEvent(type, { propertyName: "translate", bubbles: true }),
      );
      anim.cancel();
      if (animRef.current === anim) animRef.current = null;
      if (activeSlideRef.current === slide) activeSlideRef.current = null;
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      // Only the close slide ends the host lifetime, and only while the
      // overlay is still closed: a rapid reopen cancels the old close
      // animation (intentOpenRef is already true) and must keep it alive.
      if (isClosing && !intentOpenRef.current && mountedRef.current) {
        setHostLifetimeActive(false);
      }
    };
    anim.onfinish = () => {
      finish("transitionend");
    };
    anim.oncancel = () => {
      finish("transitioncancel");
    };
    animRef.current = anim;
    activeSlideRef.current = slide;
    // Curtain: follow the panel's real top edge for the slide. One layout read
    // + CSS var update per frame (no IPC), separate from VideoSurface's
    // geometry tracker. Capped so a lost WAAPI finish/cancel cannot leave a
    // rAF loop running forever.
    const deadline = performance.now() + OVERLAY_CURTAIN_TRACK_CAP_MS;
    const trackCurtain = (): void => {
      curtainFrameRef.current = null;
      if (slide.superseded) return;
      if (performance.now() >= deadline) {
        publishCurtainTop(toOffsetDip, viewportHeight);
        return;
      }
      publishCurtainTop(el.getBoundingClientRect().top, viewportHeight);
      curtainFrameRef.current = window.requestAnimationFrame(trackCurtain);
    };
    curtainFrameRef.current = window.requestAnimationFrame(trackCurtain);
    if (isClosing) {
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        stopCurtainTracking();
        publishCurtainTop(toOffsetDip, viewportHeight);
        if (curtainAnim && curtainAnimRef.current === curtainAnim) {
          curtainAnimRef.current = null;
          curtainAnim.cancel();
        }
        // Best effort: WebView2/WAAPI cannot be frame-exact with the DComp
        // visual; this only bounds a lost WAAPI finish event.
        if (!intentOpenRef.current && mountedRef.current) {
          setHostLifetimeActive(false);
        }
      }, OVERLAY_CLOSE_HIDE_FALLBACK_MS);
    }
    // VideoSurface tracks the native host rect off CSS transition events; the
    // overlay now drives the slide through WAAPI, so mirror the lifecycle onto
    // window events it already listens for. Dispatching after the animation is
    // registered keeps the start frame from being missed.
    window.dispatchEvent(
      new TransitionEvent("transitionrun", {
        propertyName: "translate",
        bubbles: true,
      }),
    );
  }, [isOpen, isPipActive, stopCurtainTracking]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    // Resting curtain boundary before first paint: open -> Home clipped away
    // (a late video host can never reveal it through the hole); closed -> full
    // Home visible.
    const viewportHeight = shellRef.current
      ? overlayViewportHeight(shellRef.current)
      : typeof window !== "undefined" && Number.isFinite(window.innerHeight)
        ? window.innerHeight
        : 0;
    curtainViewportHeightRef.current = viewportHeight;
    publishCurtainTop(
      initialOpenRef.current ? 0 : viewportHeight,
      viewportHeight,
    );
    return () => {
      mountedRef.current = false;
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      const anim = animRef.current;
      animRef.current = null;
      activeSlideRef.current = null;
      anim?.oncancel?.(undefined as unknown as AnimationPlaybackEvent);
      const curtainAnim = curtainAnimRef.current;
      curtainAnimRef.current = null;
      curtainAnim?.cancel();
      stopCurtainTracking();
      const height =
        curtainViewportHeightRef.current > 0
          ? curtainViewportHeightRef.current
          : typeof window !== "undefined" && Number.isFinite(window.innerHeight)
            ? window.innerHeight
            : 0;
      publishCurtainTop(intentOpenRef.current ? 0 : height, height);
    };
  }, [stopCurtainTracking]);

  return (
    // drplay-host-clear (S4): redundant while NowPlayingView paints (it
    // always covers this shell), but must not paint over the host rect —
    // App.css drops it while the video host is visible.
    //
    // The resting classes are the end states (and the only fallback when the
    // Web Animations API is unavailable or reduced motion is requested). No
    // CSS transition classes: the slide is driven by the WAAPI effect above.
    <>
      <div
        ref={attachShell}
        data-testid="drplay-now-playing-shell"
        aria-hidden={!isOpen}
        inert={!isOpen}
        className={`drplay-host-clear fixed inset-0 z-[9999] bg-white dark:bg-[#121212] flex flex-col ${
          isOpen ? "translate-y-0" : "translate-y-full pointer-events-none"
        }`}
      >
        <SeekLabelHostContext.Provider
          value={{ element: labelHost, enabled: isOpen }}
        >
          <NowPlayingView
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            isOverlayActive={overlayActive}
            onTogglePlay={onTogglePlay}
            onNextTrack={onNextTrack}
            onPrevTrack={onPrevTrack}
            playMode={playMode}
            onTogglePlayMode={onTogglePlayMode}
            onBack={onBack}
            isOpen={isOpen}
            token={token}
            isShellLocked={isShellLocked}
            isFullscreen={isFullscreen}
            onToggleFullscreen={onToggleFullscreen}
            onOpenPlayerMenu={onOpenPlayerMenu}
            onOpenVideoMenuAt={onOpenVideoMenuAt}
            chromeVisible={chromeVisible}
            onRevealChrome={onRevealChrome}
            chromeHoverHandlers={chromeHoverHandlers}
            isPipActive={isPipActive}
          />
        </SeekLabelHostContext.Provider>
      </div>
    </>
  );
}
