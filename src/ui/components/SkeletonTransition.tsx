import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  EDITOR_HIDDEN_TRANSLATE_Y_PX,
  EDITOR_TAB_TRANSITION_MS,
  easeInOutEditorTab,
  prefersReducedMotion,
} from "../layouts/editorTabTransition";

export type SkeletonTransitionPhase =
  "loading" | "transitioning" | "entering" | "ready";

// Wait briefly before showing the first-load skeleton so fast loads never
// flash, then keep it on screen long enough to avoid a visible blip.
export const SKELETON_SHOW_DELAY_MS = 300;
export const SKELETON_MIN_VISIBLE_MS = 300;
// A load still pending after 10s gets a small "Still loading…" hint; after 30s
// it is treated as a failed load with a retry action.
export const SKELETON_SLOW_LOADING_MS = 10_000;
export const SKELETON_TIMEOUT_MS = 30_000;

function formatNumber(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function applyProgress(
  content: HTMLElement | null,
  skeleton: HTMLElement | null,
  progress: number,
): void {
  if (content) {
    content.style.opacity = formatNumber(progress);
    content.style.transform = `translate3d(0, ${formatNumber(
      (progress - 1) * EDITOR_HIDDEN_TRANSLATE_Y_PX,
    )}px, 0)`;
  }
  if (skeleton) {
    skeleton.style.opacity = formatNumber(1 - progress);
  }
}

export interface SkeletonTransitionProps {
  loading: boolean;
  skeleton: ReactNode;
  children: ReactNode;
  /**
   * Optional identity of the rendered content (e.g. the open folder id). When
   * it changes while no loading transition is running, the already-mounted
   * content replays the same fade/slide without remounting children (cached /
   * virtual-root navigation has no skeleton to crossfade from).
   */
  contentKey?: string | number | undefined;
  className?: string;
  contentClassName?: string;
  skeletonClassName?: string;
  "data-testid"?: string;
  /**
   * True when data from an earlier load is already on screen. Subsequent
   * loading/refresh phases stay silent (no skeleton, hint or timeout error).
   */
  hasData?: boolean;
  /** Retry action offered with the slow hint and the timeout error. */
  onRetry?: () => void;
  /** Error copy for the >30s timeout state; defaults to the generic error title. */
  timeoutErrorMessage?: string;
}

/**
 * Crossfades a loading skeleton out while the real content fades/slides in
 * using the audio editor tab transition's exact timing (300ms ease-in-out,
 * 12px translate, reduced-motion snap). Both layers stay mounted during the
 * transition (skeleton as a pointer-events-none overlay) so there is never a
 * frame with neither; the scroll container outside stays untouched.
 */
export function SkeletonTransition({
  loading,
  skeleton,
  children,
  contentKey,
  className = "",
  contentClassName = "",
  skeletonClassName = "",
  "data-testid": testId,
  hasData = false,
  onRetry,
  timeoutErrorMessage,
}: SkeletonTransitionProps): React.JSX.Element {
  const { t } = useTranslation();
  const effectiveLoading = loading && !hasData;
  const [phase, setPhase] = useState<SkeletonTransitionPhase>(
    effectiveLoading ? "loading" : "ready",
  );
  const [prevLoading, setPrevLoading] = useState(effectiveLoading);
  const [prevContentKey, setPrevContentKey] = useState(contentKey);
  const [revealed, setRevealed] = useState(false);
  const [minVisibleElapsed, setMinVisibleElapsed] = useState(false);
  const [holding, setHolding] = useState(false);
  const [slow, setSlow] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const rafRef = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const skeletonRef = useRef<HTMLDivElement>(null);

  // Adjust transition state while rendering when `loading` flips or the
  // content identity changes without a loading phase (React's "adjust state
  // when a prop changes" pattern). The next render commits the right layer
  // state before paint; the effects below only run timers/rAF.
  if (prevLoading !== effectiveLoading) {
    setPrevLoading(effectiveLoading);
    setPrevContentKey(contentKey);
    if (effectiveLoading) {
      setPhase("loading");
      setRevealed(false);
      setMinVisibleElapsed(false);
      setHolding(false);
      setSlow(false);
      setTimedOut(false);
    } else {
      setSlow(false);
      setTimedOut(false);
      if (prefersReducedMotion() || !revealed) {
        setPhase("ready");
        setHolding(false);
      } else if (!minVisibleElapsed) {
        // Keep the skeleton up until the minimum visible window ends; the
        // timer effect flips to transitioning/ready when it elapses.
        setHolding(true);
      } else {
        setPhase("transitioning");
        setHolding(false);
      }
    }
  } else if (holding && minVisibleElapsed) {
    setHolding(false);
    setPhase(prefersReducedMotion() ? "ready" : "transitioning");
  } else if (contentKey !== prevContentKey) {
    setPrevContentKey(contentKey);
    if (!effectiveLoading && (phase === "ready" || phase === "entering")) {
      setPhase(prefersReducedMotion() ? "ready" : "entering");
    }
  }

  useEffect(() => {
    if (!effectiveLoading) return;
    const revealTimer = setTimeout(() => {
      setRevealed(true);
    }, SKELETON_SHOW_DELAY_MS);
    const slowTimer = setTimeout(() => {
      setSlow(true);
    }, SKELETON_SLOW_LOADING_MS);
    const timeoutTimer = setTimeout(() => {
      setTimedOut(true);
    }, SKELETON_TIMEOUT_MS);
    return () => {
      clearTimeout(revealTimer);
      clearTimeout(slowTimer);
      clearTimeout(timeoutTimer);
    };
  }, [effectiveLoading]);

  useEffect(() => {
    if (!revealed) return;
    const minVisibleTimer = setTimeout(() => {
      setMinVisibleElapsed(true);
    }, SKELETON_MIN_VISIBLE_MS);
    return () => {
      clearTimeout(minVisibleTimer);
    };
  }, [revealed]);

  // Derived so a loading=true render immediately hides the previous content
  // without waiting for a second commit (no content flash on re-load).
  const blockingLoading = effectiveLoading || holding;
  const resolvedPhase: SkeletonTransitionPhase = blockingLoading
    ? "loading"
    : phase;
  const isTransitioning = resolvedPhase === "transitioning";
  const contentAnimating =
    resolvedPhase === "transitioning" || resolvedPhase === "entering";
  const timedOutNow = effectiveLoading && timedOut;
  const showSkeleton =
    (resolvedPhase === "loading" || resolvedPhase === "transitioning") &&
    (isTransitioning || revealed) &&
    !timedOutNow;
  const showSlowLoading = showSkeleton && slow && effectiveLoading;
  const showContent = resolvedPhase !== "loading";

  useLayoutEffect(() => {
    if (!contentAnimating) return;
    applyProgress(contentRef.current, skeletonRef.current, 0);
    let start: number | null = null;
    const tick = (timestamp: number) => {
      if (start === null) start = timestamp;
      const elapsed = Math.max(0, timestamp - start);
      const t = Math.min(1, elapsed / EDITOR_TAB_TRANSITION_MS);
      applyProgress(
        contentRef.current,
        skeletonRef.current,
        easeInOutEditorTab(t),
      );
      if (t >= 1) {
        rafRef.current = null;
        setPhase("ready");
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [contentAnimating, resolvedPhase, contentKey]);

  return (
    <div
      className={`relative ${className}`}
      data-testid={testId}
      data-transition-phase={resolvedPhase}
    >
      {showContent && (
        <div
          ref={contentRef}
          data-transition-content="true"
          className={contentClassName}
          style={
            contentAnimating
              ? {
                  opacity: 0,
                  transform: `translate3d(0, ${String(-EDITOR_HIDDEN_TRANSLATE_Y_PX)}px, 0)`,
                }
              : undefined
          }
        >
          {children}
        </div>
      )}
      {showSkeleton && (
        <div
          ref={skeletonRef}
          data-transition-skeleton="true"
          className={
            isTransitioning
              ? `absolute inset-0 pointer-events-none ${skeletonClassName}`
              : skeletonClassName
          }
          aria-hidden={isTransitioning ? "true" : undefined}
          style={isTransitioning ? { opacity: 1 } : undefined}
        >
          {skeleton}
          {showSlowLoading ? (
            <p
              data-testid="skeleton-slow-loading"
              role="status"
              className="mt-3 flex flex-wrap items-center justify-center gap-2 text-xs text-gray-500 dark:text-gray-400"
            >
              {t("common.slow_loading")}
              {onRetry ? (
                <button
                  type="button"
                  data-testid="skeleton-retry"
                  onClick={onRetry}
                  className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
                >
                  {t("common.retry")}
                </button>
              ) : null}
            </p>
          ) : null}
        </div>
      )}
      {timedOutNow && resolvedPhase === "loading" ? (
        <div
          data-testid="skeleton-timeout-error"
          role="status"
          className="flex flex-wrap items-center justify-center gap-2 py-2 text-sm text-red-500"
        >
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          <span>{timeoutErrorMessage ?? t("error.title")}</span>
          {onRetry ? (
            <button
              type="button"
              data-testid="skeleton-retry"
              onClick={onRetry}
              className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
            >
              {t("common.retry")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
