import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import {
  consumeVideoHostSettleResend,
  getVideoHostOwner,
  getVideoHostSlideMode,
  sameRect,
  setVideoHostRect,
  toPhysicalRect,
  VIDEO_HOST_SETTLE_EVENT,
  VIDEO_SLIDE_MODE_EVENT,
  type PhysicalRect,
} from "../../../lib/videoHost";
import {
  clearHoleRect,
  publishHoleRectFromPhysical,
} from "../components/videoHostHole";

/** Longest transition in the app is `duration-1000`; the tracker never runs
 *  longer than this even if its end event is lost. */
export const TRANSITION_TRACK_CAP_MS = 1400;

export interface UseVideoSurfaceGeometryOptions {
  /** Which window owns the native surface; must equal getVideoHostOwner() to act. */
  owner: "main" | "pip";
  /** Native host currently shown; gates the per-frame transition tracker. */
  active: boolean;
}

export interface VideoSurfaceGeometry {
  /** Drop the physical-rect dedupe and measure now (owner changed / retarget). */
  resendRect: () => void;
}

/**
 * Owns the ONE rect measurement pipeline for the native video host: the
 * rAF-coalesced send, the ResizeObserver / window resize / DPI triggers and the
 * per-frame transition tracker. The component only supplies its box ref and may
 * only ask for a re-measure via `resendRect`, so there is never a second
 * scheduler or listener.
 */
export function useVideoSurfaceGeometry(
  boxRef: RefObject<HTMLDivElement | null>,
  { owner, active }: UseVideoSurfaceGeometryOptions,
): VideoSurfaceGeometry {
  const lastSentRef = useRef<PhysicalRect | null>(null);
  const activeRef = useRef(active);
  // One rAF is in flight at most; every trigger coalesces into it, so a
  // maximize drag or a cascade of resize events can never turn into a stream
  // of IPC calls. rAF (not a debounce) because the value we need is a LAYOUT
  // read: it must happen after style/layout for the frame is settled.
  const frameRef = useRef<number | null>(null);

  const sendRectInternal = useCallback(
    (force: boolean) => {
      frameRef.current = null;
      const box = boxRef.current;
      if (!box) return;
      if (owner !== getVideoHostOwner()) return;
      const domRect = box.getBoundingClientRect();
      // S4 composition mode: during a native DComp slide `slide_parent` moves
      // the video visual, so the render-thread base rect must stay at its
      // RESTING position instead of the translated DOM rect. <main> fills the
      // fixed inset-0 overlay (resting origin 0,0), so box - main origin is
      // exactly the resting viewport rect and is invariant under the ancestor
      // slide transform. Windowed fallback keeps the translated viewport rect.
      const slideMode = getVideoHostSlideMode();
      let targetRect = domRect;
      let relativeToMain = false;
      if (slideMode === "native" || slideMode === "pending") {
        const main = box.closest("main");
        if (main) {
          const origin = main.getBoundingClientRect();
          targetRect = {
            left: domRect.left - origin.left,
            top: domRect.top - origin.top,
            width: domRect.width,
            height: domRect.height,
          } as DOMRect;
          relativeToMain = true;
        }
      }
      const dpr = window.devicePixelRatio;
      const rect = toPhysicalRect(targetRect, dpr);
      // S4: the CSS hole is published from the SAME rounded physical-pixel
      // rect the DComp visual displays, so both edges agree exactly at settle.
      // Published on every measured frame, even one the dedupe below drops.
      publishHoleRectFromPhysical(box, rect, dpr, relativeToMain);
      // A collapsed rect (minimized window, pre-layout read) is not a window:
      // skip it rather than asking Rust to clamp a zero size.
      if (rect === null) return;
      if (!force && sameRect(lastSentRef.current, rect)) return;
      lastSentRef.current = rect;
      setVideoHostRect(rect);
    },
    [boxRef, owner],
  );

  const sendRect = useCallback(() => {
    sendRectInternal(false);
  }, [sendRectInternal]);

  const scheduleRect = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(sendRect);
  }, [sendRect]);

  /** Owner changed / retargeted: the old rect may be identical in physical
   *  pixels but belong to another window, so drop the dedupe and measure. */
  const resendRect = useCallback(() => {
    lastSentRef.current = null;
    sendRectInternal(true);
  }, [sendRectInternal]);

  // Rect triggers. Every path a box can move or a scale can change:
  //  1. first mount with a real size (also the react-commit measure)
  //  2. the element resizing  -> ResizeObserver
  //  3. window resize / maximize / restore / minimize -> resize event
  //     (minimize collapses the box, which sendRect drops; restore resizes it)
  //  4. devicePixelRatio changing (DPI / monitor move). A ResizeObserver does
  //     NOT fire on a pure scale change, so it needs its own trigger:
  //     matchMedia on the RESOLVED ratio (`(resolution: 1.5dppx)`) flips
  //     exactly when the DPR changes, and we re-arm it after each change.
  //     Tauri's own `onScaleChanged` event exists but is not reachable from
  //     this component's dependency set, and matchMedia needs no IPC.
  useEffect(() => {
    sendRect();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(scheduleRect);
      if (boxRef.current) observer.observe(boxRef.current);
    }

    const onResize = (): void => {
      scheduleRect();
    };
    window.addEventListener("resize", onResize);

    let mql: MediaQueryList | null = null;
    const onScaleChange = (): void => {
      scheduleRect();
      armScaleQuery();
    };
    const armScaleQuery = (): void => {
      // jsdom does not implement matchMedia (verified on jsdom 29) — the same
      // guard useResponsiveItems.ts uses. Without it the surface still syncs
      // on mount, resize and element-resize.
      if (typeof window.matchMedia !== "function") return;
      mql?.removeEventListener("change", onScaleChange);
      mql = window.matchMedia(
        `(resolution: ${String(window.devicePixelRatio)}dppx)`,
      );
      mql.addEventListener("change", onScaleChange);
    };
    armScaleQuery();

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      mql?.removeEventListener("change", onScaleChange);
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      // S4: no consumer survives this component, so the published hole would
      // only be stale state for a later mount.
      clearHoleRect();
    };
  }, [boxRef, scheduleRect, sendRect]);

  // Transform-based movement — the Now Playing overlay slides with WAAPI
  // `translate` — changes the box's POSITION without changing its size, so
  // none of the triggers above fire: ResizeObserver reports layout size (not
  // transforms), no `resize`, no DPR change. Without this the host would keep
  // the rect from before the slide until some unrelated event.
  //
  // The listeners stay registered for the WHOLE surface mount, not only while
  // `active`: the overlay's WAAPI `transitionrun` is dispatched from
  // `useInsertionEffect` (before this component's passive effects run), so a
  // listener registered only when `active` flips would miss the open slide's
  // start. The loop itself is gated on `active` (which follows the overlay's
  // host lifetime through open AND close slides): a transition while the host
  // is genuinely hidden costs no layout read and no IPC.
  useEffect(() => {
    let rafId: number | null = null;
    let deadline = 0;
    let settleForced = false;
    const track = (): void => {
      rafId = null;
      if (!activeRef.current) return;
      // S4 composition slide: the native DComp animation moves the visual and
      // the resting base rect was already sent; no per-frame layout/IPC churn.
      // Pending: wait for the start IPC answer (mode event) before deciding.
      const slideMode = getVideoHostSlideMode();
      if (slideMode === "native" || slideMode === "pending") return;
      sendRect();
      if (performance.now() >= deadline) {
        rafId = window.requestAnimationFrame(settle);
        return;
      }
      rafId = window.requestAnimationFrame(track);
    };
    // The frame AFTER the loop stopped. Stopping the loop is NOT the same as
    // having SENT the settled rect: the last in-loop frame can read a
    // mid-transition position (an end event cancels the remaining motion, so
    // the box only reaches its resting place on the frames that follow), and
    // the slide changed position without changing size — no ResizeObserver, no
    // resize, no DPI change — so no other trigger would ever correct it. The
    // host would stay parked at the intermediate rect, off-screen, until
    // something unrelated moved the box again (observed live: ~970px below the
    // surface after a fullscreen toggle). Reading one frame later guarantees
    // the browser has applied the final transform first.
    //
    // Exactly one such frame, never a poll: only `track`'s cap branch and the
    // end-event handler arm it, at most one frame is in flight, and it
    // re-enters the loop only when a new transition extended the deadline in
    // the meantime.
    const settle = (): void => {
      rafId = null;
      // Send the final settled rect even when the host went inactive in the
      // same commit (close slide end): the base rect then matches the final
      // DOM position and any real size change is synced exactly once. A native
      // slide's snap marks one forced re-publish (bypasses the dedupe once) so
      // the base rect, stage hole and snapped slide_parent converge together.
      const force = settleForced || consumeVideoHostSettleResend();
      settleForced = false;
      sendRectInternal(force);
      if (activeRef.current && performance.now() < deadline) {
        rafId = window.requestAnimationFrame(track);
      }
    };
    // Tailwind v4 emits `translate-y-*` as the CSS `translate` property (not
    // `transform`), so the event that matters here is propertyName
    // "translate" — verified against the live app's computed transition
    // property list: "transform, translate, scale, rotate".
    const isMovement = (e: TransitionEvent): boolean =>
      e.propertyName === "translate" ||
      e.propertyName === "transform" ||
      e.propertyName === "all";
    const onTransitionRun = (e: TransitionEvent): void => {
      if (!isMovement(e)) return;
      deadline = performance.now() + TRANSITION_TRACK_CAP_MS;
      // S4: a pending/native composition slide is driven by DComp; do not arm
      // the per-frame tracker (the mode event arms it if the host refuses).
      const slideMode = getVideoHostSlideMode();
      if (slideMode === "native" || slideMode === "pending") return;
      if (rafId !== null) return;
      // Arm even if `activeRef` is still false: on the open commit the
      // overlay's insertion-effect `transitionrun` arrives before this
      // component's passive effect flips the ref. `track` re-checks the ref
      // before doing any work, so a genuinely hidden surface stops there.
      rafId = window.requestAnimationFrame(track);
    };
    const onSlideModeChange = (): void => {
      const slideMode = getVideoHostSlideMode();
      if (slideMode === "native") {
        // One resting-rect measure at slide start (dedupe suppresses IPC when
        // the resting rect was already sent).
        sendRect();
        return;
      }
      if (slideMode === "fallback" && performance.now() < deadline) {
        // Windowed / host refused: resume Phase 2 per-frame tracking from the
        // translated DOM rect, then track until the deadline.
        if (activeRef.current) sendRect();
        if (rafId === null) rafId = window.requestAnimationFrame(track);
      }
    };
    const onTransitionEnd = (e: TransitionEvent): void => {
      if (!isMovement(e)) return;
      // Read the settled position on the next frame, then stop. The loop may
      // already have spent its cap, leaving NO frame in flight: setting the
      // deadline alone would arm nothing and the settled rect would never be
      // sent, so the settle read is armed here too (it is a no-op frame when a
      // frame is already pending — that one covers it).
      deadline = performance.now();
      if (rafId === null) rafId = window.requestAnimationFrame(settle);
    };
    // A native slide snap (sync for boolean handles / resolved start, or on
    // resolution of a pending one) requests one forced settle re-publish. If
    // the settle frame is not armed yet (or already ran because the snap
    // resolved late), arm it here.
    const onSettleSnap = (): void => {
      if (!consumeVideoHostSettleResend()) return;
      settleForced = true;
      if (rafId === null) rafId = window.requestAnimationFrame(settle);
    };
    window.addEventListener("transitionrun", onTransitionRun);
    window.addEventListener("transitionstart", onTransitionRun);
    window.addEventListener("transitionend", onTransitionEnd);
    window.addEventListener("transitioncancel", onTransitionEnd);
    window.addEventListener(VIDEO_SLIDE_MODE_EVENT, onSlideModeChange);
    window.addEventListener(VIDEO_HOST_SETTLE_EVENT, onSettleSnap);
    return () => {
      window.removeEventListener("transitionrun", onTransitionRun);
      window.removeEventListener("transitionstart", onTransitionRun);
      window.removeEventListener("transitionend", onTransitionEnd);
      window.removeEventListener("transitioncancel", onTransitionEnd);
      window.removeEventListener(VIDEO_SLIDE_MODE_EVENT, onSlideModeChange);
      window.removeEventListener(VIDEO_HOST_SETTLE_EVENT, onSettleSnap);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }, [sendRect, sendRectInternal]);

  // Follow `active`: publish the current rect once on the way back in (it may
  // have moved while hidden; dedupe above makes an unmoved box a no-op) and
  // let the mounted tracker above gate its per-frame work on the ref.
  useEffect(() => {
    activeRef.current = active;
    if (!active) return;
    sendRect();
  }, [active, sendRect]);

  return { resendRect };
}
