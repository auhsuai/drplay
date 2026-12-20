import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";

export const EDITOR_TAB_TRANSITION_MS = 300;
export const EDITOR_TAB_TRANSITION_EASING = "cubic-bezier(0.42, 0, 0.58, 1)";
export const PLAYERBAR_HEIGHT_PX = 98;
export const EDITOR_HIDDEN_TRANSLATE_Y_PX = 12;

// Shared by every non-editor tab panel and loading transition so they reuse the
// editor's exact duration/easing/offset instead of inventing per-surface motion.
export const EDITOR_FADE_SLIDE_CLASS = "editor-fade-slide-in";
export const EDITOR_FADE_SLIDE_STYLE = {
  "--editor-transition-ms": `${String(EDITOR_TAB_TRANSITION_MS)}ms`,
  "--editor-transition-easing": EDITOR_TAB_TRANSITION_EASING,
  "--editor-enter-translate-y": `${String(EDITOR_HIDDEN_TRANSLATE_Y_PX)}px`,
} as CSSProperties;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function cubicBezierCoordinate(t: number, p1: number, p2: number): number {
  const inv = 1 - t;
  return 3 * inv * inv * t * p1 + 3 * inv * t * t * p2 + t * t * t;
}

/** CSS `ease-in-out` = cubic-bezier(0.42, 0, 0.58, 1), evaluated in JS. */
export function easeInOutEditorTab(progress: number): number {
  const t = Math.min(1, Math.max(0, progress));
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    if (cubicBezierCoordinate(mid, 0.42, 0.58) < t) low = mid;
    else high = mid;
  }
  const s = (low + high) / 2;
  return cubicBezierCoordinate(s, 0, 1);
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  // jsdom (and any host without matchMedia) cannot report a motion preference;
  // fall back to no motion so tests/snapshots do not depend on real rAF timers.
  if (typeof window.matchMedia !== "function") return true;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function formatNumber(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

export interface EditorTabTransitionController {
  getProgress(): number;
  getTarget(): 0 | 1;
  setTarget(active: boolean): void;
  setPlayerbarSlot(element: HTMLElement | null): void;
  setPlayerbarSlide(element: HTMLElement | null): void;
  setEditorElement(element: HTMLElement | null): void;
  cancel(): void;
}

/**
 * Single rAF controller driving both the playerbar slot/slide and the editor
 * layer from one progress value p (0 = editor hidden/playerbar visible,
 * 1 = editor visible/playerbar hidden). Reversing mid-flight restarts from
 * the current p, so nothing jumps.
 */
export function createEditorTabTransitionController(
  initialActive: boolean,
): EditorTabTransitionController {
  let target: 0 | 1 = initialActive ? 1 : 0;
  let progress: number = target;
  let rafId: number | null = null;
  let transitionStart: number | null = null;
  let transitionFrom = progress;
  let slotElement: HTMLElement | null = null;
  let slideElement: HTMLElement | null = null;
  let editorElement: HTMLElement | null = null;

  const applySlot = () => {
    if (!slotElement) return;
    slotElement.style.height = `${formatNumber(
      PLAYERBAR_HEIGHT_PX * (1 - progress),
    )}px`;
  };
  const applySlide = () => {
    if (!slideElement) return;
    slideElement.style.transform = `translateY(${formatNumber(
      100 * progress,
    )}%)`;
  };
  const applyEditor = () => {
    if (!editorElement) return;
    editorElement.style.opacity = formatNumber(progress);
    const y = (progress - 1) * EDITOR_HIDDEN_TRANSLATE_Y_PX;
    editorElement.style.transform = `translate3d(0, ${formatNumber(y)}px, 0)`;
    editorElement.style.visibility =
      progress <= 0 && target === 0 ? "hidden" : "visible";
    editorElement.style.pointerEvents =
      target === 1 && progress > 0 ? "auto" : "none";
  };
  const applyAll = () => {
    applySlot();
    applySlide();
    applyEditor();
  };

  const cancel = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    transitionStart = null;
  };

  const tick = (timestamp: number) => {
    rafId = null;
    if (transitionStart === null) transitionStart = timestamp;
    const elapsed = Math.max(0, timestamp - transitionStart);
    const t = Math.min(1, elapsed / EDITOR_TAB_TRANSITION_MS);
    const eased = easeInOutEditorTab(t);
    progress =
      t >= 1 ? target : transitionFrom + (target - transitionFrom) * eased;
    applyAll();
    if (t >= 1) {
      transitionStart = null;
    } else {
      rafId = requestAnimationFrame(tick);
    }
  };

  const setTarget = (active: boolean) => {
    const next: 0 | 1 = active ? 1 : 0;
    if (next === target) {
      if (progress === next) return;
      if (prefersReducedMotion()) {
        cancel();
        progress = next;
        applyAll();
        return;
      }
      if (rafId === null) {
        transitionFrom = progress;
        transitionStart = null;
        rafId = requestAnimationFrame(tick);
      }
      return;
    }
    target = next;
    if (progress === next) {
      cancel();
      applyAll();
      return;
    }
    if (prefersReducedMotion()) {
      cancel();
      progress = next;
      applyAll();
      return;
    }
    transitionFrom = progress;
    transitionStart = null;
    if (rafId === null) {
      rafId = requestAnimationFrame(tick);
    }
  };

  return {
    getProgress: () => progress,
    getTarget: () => target,
    setTarget,
    setPlayerbarSlot(element) {
      slotElement = element;
      applySlot();
    },
    setPlayerbarSlide(element) {
      slideElement = element;
      applySlide();
    },
    setEditorElement(element) {
      editorElement = element;
      applyEditor();
    },
    cancel,
  };
}

export const EditorTabTransitionContext =
  createContext<EditorTabTransitionController | null>(null);

export function useEditorTabTransitionController(
  active: boolean,
): EditorTabTransitionController {
  const [controller] = useState<EditorTabTransitionController>(() =>
    createEditorTabTransitionController(active),
  );
  const previousActiveRef = useRef(active);
  useLayoutEffect(() => {
    if (previousActiveRef.current === active) return;
    previousActiveRef.current = active;
    controller.setTarget(active);
  }, [active, controller]);
  useLayoutEffect(() => {
    return () => {
      controller.cancel();
    };
  }, [controller]);
  return controller;
}

export function useEditorTabTransitionContext(): EditorTabTransitionController | null {
  return useContext(EditorTabTransitionContext);
}
