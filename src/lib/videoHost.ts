/**
 * React side of the native video host (VIDEO-EMBEDDING-ARCHITECTURE.md,
 * Slice 2). The pixels come from a Win32 child HWND that Rust creates and
 * positions; this module owns the three IPC calls plus the pure geometry /
 * visibility decisions, so both the engine (ordering) and the surface
 * (rect + visibility) share one source of truth.
 *
 * NOT a <video> element and never one: the HWND paints above the WebView2
 * surface, so React cannot draw over it and must never overlap the rect.
 */

import { invoke } from "@tauri-apps/api/core";
import { captureError } from "../utils/errorLog";

export const VIDEO_HOST_COMMANDS = {
  acquire: "video_host_acquire",
  setRect: "video_host_set_rect",
  setVisible: "video_host_set_visible",
  firstFramePresented: "video_host_first_frame_presented",
  slideStart: "video_host_slide_start",
  slideEnd: "video_host_slide_end",
} as const;

export type VideoHostSlideDirection = "open" | "close";

/** idle: no slide; pending: start IPC in flight; native: composition host owns
 *  the slide (freeze per-frame rect tracking); fallback: windowed / host
 *  refused (keep Phase 2 per-frame rect tracking). */
export type VideoHostSlideMode = "idle" | "pending" | "native" | "fallback";

/** Fired on window when the slide mode changes (fallback must re-arm tracking). */
export const VIDEO_SLIDE_MODE_EVENT = "drplay:video-slide-mode-changed";

let slideMode: VideoHostSlideMode = "idle";
let slideGeneration = 0;
/** Settled boolean of a start handle once its IPC answered (WeakMap: no leak). */
const resolvedSlideHandles = new WeakMap<Promise<boolean>, boolean>();
let settleResendPending = false;

/** Fired when a native slide snap actually ran, so the geometry settles once. */
export const VIDEO_HOST_SETTLE_EVENT = "drplay:video-host-settle";

/** Test/geometry hook: consume the one forced settle re-publish request. */
export function consumeVideoHostSettleResend(): boolean {
  const pending = settleResendPending;
  settleResendPending = false;
  return pending;
}

function markSettleResend(): void {
  settleResendPending = true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(VIDEO_HOST_SETTLE_EVENT));
  }
}

export function getVideoHostSlideMode(): VideoHostSlideMode {
  return slideMode;
}

function setSlideMode(mode: VideoHostSlideMode): void {
  if (slideMode === mode) return;
  slideMode = mode;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(VIDEO_SLIDE_MODE_EVENT));
  }
}

/** Test helper: reset module-level slide state between cases. */
export function resetVideoHostSlideState(): void {
  slideGeneration += 1;
  slideMode = "idle";
  settleResendPending = false;
}

function reportSlideError(message: string, kind: string): void {
  void captureError({
    level: "warn",
    source: LOGGER_SOURCE,
    message,
    kind,
  });
}

/**
 * S4: start the native DComp slide of the composition host's `slide_parent`
 * (one IPC at slide start; composition-hosted main only). Resolves true when
 * the host handled it; false for windowed fallback / PiP / failure, in which
 * case the geometry hook keeps per-frame rect tracking. A newer start or
 * finish invalidates an older pending resolution.
 */
export function startVideoHostSlide(request: {
  direction: VideoHostSlideDirection;
  fromDip: number;
  toDip: number;
  durationMs: number;
  /** Shared wall-clock deadline (epoch ms) the native slide must start on. */
  beginTimeEpochMs: number;
}): Promise<boolean> {
  slideGeneration += 1;
  const generation = slideGeneration;
  setSlideMode("pending");
  const handle = invoke<boolean>(VIDEO_HOST_COMMANDS.slideStart, {
    direction: request.direction,
    fromDip: request.fromDip,
    toDip: request.toDip,
    durationMs: request.durationMs,
    beginTimeEpochMs: request.beginTimeEpochMs,
  })
    .catch((e: unknown) => {
      reportSlideError(
        `slide-start-failed: ${e instanceof Error ? e.message : String(e)}`,
        "video-host-slide-start-failed",
      );
      return false;
    })
    .then((handled) => {
      if (generation === slideGeneration && slideMode === "pending") {
        setSlideMode(handled ? "native" : "fallback");
      }
      resolvedSlideHandles.set(handle, handled);
      return handled;
    });
  return handle;
}

function sendSlideEnd(offsetDip: number): void {
  void invoke(VIDEO_HOST_COMMANDS.slideEnd, { offsetDip }).catch(
    (e: unknown) => {
      reportSlideError(
        `slide-end-failed: ${String(offsetDip)} / ${e instanceof Error ? e.message : String(e)}`,
        "video-host-slide-end-failed",
      );
    },
  );
}

/**
 * S4: end/finish/cancel of the slide: immediately leave native/pending mode so
 * the geometry settle path measures the final settled rect, and snap the
 * native `slide_parent` offset to the slide's final offset when the native
 * start reported handled. Rapid toggle supersedes the old slide without calling
 * this; the new start replaces the native animation.
 */
export function finishVideoHostSlide(
  finalOffsetDip: number,
  handled: boolean | Promise<boolean>,
): void {
  slideGeneration += 1;
  setSlideMode("idle");
  if (handled === false) return;
  const snap = (): void => {
    sendSlideEnd(finalOffsetDip);
    // The panel just settled: force one rect+hole re-publish on the settle
    // frame (bypassing the physical-rect dedupe) so base rect / hole / snapped
    // slide_parent converge on the exact same frame.
    markSettleResend();
  };
  if (typeof handled === "boolean") {
    // `handled === false` returned above, so this is `true`.
    snap();
    return;
  }
  const settled = resolvedSlideHandles.get(handled);
  if (settled !== undefined) {
    if (settled) snap();
    return;
  }
  void handled.then((ok) => {
    if (ok) snap();
  });
}

/** S4: reduced motion / no WAAPI — snap the native offset without animating
 *  (safe no-op when no composition host exists). */
export function snapVideoHostSlide(finalOffsetDip: number): void {
  slideGeneration += 1;
  setSlideMode("idle");
  sendSlideEnd(finalOffsetDip);
}

const LOGGER_SOURCE = "videoHost";

/** Physical-pixel rect, relative to the Tauri window's CLIENT area. */
export interface PhysicalRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Shared acquire attempt. `null` = not started, so a failure can be retried;
 *  a resolved handle memoizes for the whole session (Rust acquire is
 *  idempotent, but one IPC per session is still one IPC less). */
let acquireInFlight: Promise<number> | null = null;

/**
 * Create-or-reuse the host HWND. MUST complete before the first `mpv_spawn`:
 * mpv reads `--wid` only at spawn, so a spawn that wins the race renders into
 * mpv's own top-level window for that whole engine session. The engine awaits
 * this immediately before spawning (mpvAudio.startEngine); App also calls it on
 * startup so the host exists even in a session that never plays video.
 *
 * Resolves 0 when the host is unavailable — a missing host degrades to mpv's
 * own window (the pre-Slice-1 behavior), never to a thrown error that would
 * take playback down with it.
 */
export function ensureVideoHostAcquired(): Promise<number> {
  acquireInFlight ??= invoke<number>(VIDEO_HOST_COMMANDS.acquire)
    .then((hwnd) => (typeof hwnd === "number" ? hwnd : 0))
    .catch((e: unknown) => {
      void captureError({
        level: "warn",
        source: LOGGER_SOURCE,
        message: `acquire-failed: ${e instanceof Error ? e.message : String(e)}`,
        kind: "video-host-acquire-failed",
      });
      return 0;
    })
    .then((hwnd) => {
      // A 0 must not be memoized forever: the window may not have been ready.
      if (hwnd === 0) acquireInFlight = null;
      return hwnd;
    });
  return acquireInFlight;
}

/** Move/resize the host. Fire-and-forget: a failed rect call must never break
 *  a render, and Rust logs the real cause. */
export function setVideoHostRect(rect: PhysicalRect): void {
  void invoke(VIDEO_HOST_COMMANDS.setRect, {
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
  }).catch((e: unknown) => {
    void captureError({
      level: "warn",
      source: LOGGER_SOURCE,
      message: `set-rect-failed: ${e instanceof Error ? e.message : String(e)}`,
      kind: "video-host-set-rect-failed",
    });
  });
}

/** Show/hide the host. Idempotent on the Rust side, so this is safe to send on
 *  every transition. */
export function setVideoHostVisible(visible: boolean): void {
  void invoke(VIDEO_HOST_COMMANDS.setVisible, { visible }).catch(
    (e: unknown) => {
      void captureError({
        level: "warn",
        source: LOGGER_SOURCE,
        message: `set-visible-failed: ${String(visible)} / ${e instanceof Error ? e.message : String(e)}`,
        kind: "video-host-set-visible-failed",
      });
    },
  );
}

/**
 * Pull complement to the one-shot `video-first-frame` event: has the render
 * thread already handed a frame of the CURRENT media load to the composition
 * surface? The event has no replay, so a listener that (re)registered after
 * the emit — page reload while the engine kept playing, a warm-engine media
 * switch — asks this instead and recovers the signal.
 *
 * Resolves false on any failure (legacy engine, no engine, IPC error): "no
 * frame yet" is the safe answer, and the push event remains the fast path.
 */
export function firstFramePresented(): Promise<boolean> {
  return invoke<boolean>(VIDEO_HOST_COMMANDS.firstFramePresented).catch(
    (e: unknown) => {
      void captureError({
        level: "warn",
        source: LOGGER_SOURCE,
        message: `first-frame-pull-failed: ${e instanceof Error ? e.message : String(e)}`,
        kind: "video-host-first-frame-pull-failed",
      });
      return false;
    },
  );
}

/**
 * CSS px (from getBoundingClientRect, viewport-relative) -> physical px
 * (relative to the window's client area).
 *
 * The multiply by devicePixelRatio is exact for this app: tao puts the process
 * in PER_MONITOR_AWARE_V2 mode, so GetClientRect returns PHYSICAL pixels with
 * no DPI virtualization, and wry sizes the WebView2 child window to exactly
 * that client rect at client origin (0,0) — see the report for the code
 * evidence. So `physical = css * devicePixelRatio` with zero offset.
 *
 * Returns null for a collapsed box (minimized window, or a rect read before
 * first layout): a zero/negative size is not a window, so it must never reach
 * Rust.
 */
export function toPhysicalRect(
  rect: { left: number; top: number; width: number; height: number },
  devicePixelRatio: number,
): PhysicalRect | null {
  if (
    !Number.isFinite(devicePixelRatio) ||
    devicePixelRatio <= 0 ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return null;
  }
  const x = Math.round(rect.left * devicePixelRatio);
  const y = Math.round(rect.top * devicePixelRatio);
  const w = Math.round(rect.width * devicePixelRatio);
  const h = Math.round(rect.height * devicePixelRatio);
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

export function sameRect(a: PhysicalRect | null, b: PhysicalRect): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export interface VideoHostVisibilityInput {
  /** A track is loaded (nothing to show before the first one). */
  hasTrack: boolean;
  /** The loaded track is a VIDEO, per classifyMediaKind. */
  isVideo: boolean;
  /** The Now Playing overlay is open — video lives in that surface only. */
  isOpen: boolean;
  /** A full-screen modal covers the shell (login / folder selection). */
  isShellLocked: boolean;
  /** The current track errored. */
  hasError: boolean;
  /** mpv reported end-of-file for the current track. */
  hasEnded: boolean;
}

/**
 * The whole show/hide rule in one predicate — the SINGLE owner of host
 * visibility. Fullscreen is deliberately NOT a term here: it is a refinement
 * of the overlay, not a second surface, so it cannot change this decision.
 *
 * `hasError` hides the host deliberately: native child content cannot be
 * covered by CSS, so ErrorToast and the retry affordance would be painted
 * OVER by the host. Hiding is the only way to keep the error surface readable.
 *
 * `hasEnded` hides it for the same class of reason (the visible surface must
 * stay truthful), plus one more: after end-file there is no live frame, so
 * leaving the host up freezes the last frame on screen and it looks like it is
 * still playing while the queue advances underneath it.
 *
 * The Media Information dialog is deliberately NOT a term. It is a React
 * overlay (fixed inset-0, z-[10000]) and the DComp video composites BELOW the
 * webview, so the dialog simply draws on top of a still-rendering video. The
 * old hide-during-dialog term belonged to the native-child era (CSS could not
 * cover a native child HWND) and was removed with it.
 */
export type VideoHostOwner = "main" | "pip";

let videoHostOwner: VideoHostOwner = "main";

export function setVideoHostOwner(owner: VideoHostOwner): void {
  videoHostOwner = owner;
}

export function getVideoHostOwner(): VideoHostOwner {
  return videoHostOwner;
}

/**
 * Whether the native presentation pipeline is KNOWN to work.
 *
 * Deliberately NOT folded into `videoHostOwner`: the owner is the last
 * CONFIRMED owner of the surface, while this says whether a pipeline to that
 * owner is known to exist. The two can disagree on purpose — a retarget can
 * fail after tearing the old pipeline down (`detached`), leaving the owner
 * unchanged while the picture is gone; and a hand-off that never answered
 * (`unresolved`) tells us nothing about either. Collapsing them into one value
 * would make "who owns it" lie whenever the answer is "nobody knows".
 */
export type VideoPresentationStatus = "healthy" | "detached" | "unresolved";

let videoPresentationStatus: VideoPresentationStatus = "healthy";

export function setVideoPresentationStatus(
  status: VideoPresentationStatus,
): void {
  videoPresentationStatus = status;
}

export function getVideoPresentationStatus(): VideoPresentationStatus {
  return videoPresentationStatus;
}

export function shouldShowVideoHost(input: VideoHostVisibilityInput): boolean {
  return (
    input.hasTrack &&
    input.isVideo &&
    input.isOpen &&
    !input.isShellLocked &&
    !input.hasError &&
    !input.hasEnded
  );
}
