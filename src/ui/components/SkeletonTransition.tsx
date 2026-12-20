import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  EDITOR_HIDDEN_TRANSLATE_Y_PX,
  EDITOR_TAB_TRANSITION_MS,
  easeInOutEditorTab,
  prefersReducedMotion,
} from "../layouts/editorTabTransition";

export type SkeletonTransitionPhase =
  "loading" | "transitioning" | "entering" | "ready";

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
}: SkeletonTransitionProps): React.JSX.Element {
  const [phase, setPhase] = useState<SkeletonTransitionPhase>(
    loading ? "loading" : "ready",
  );
  const [prevLoading, setPrevLoading] = useState(loading);
  const [prevContentKey, setPrevContentKey] = useState(contentKey);
  const rafRef = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const skeletonRef = useRef<HTMLDivElement>(null);

  // Adjust transition state while rendering when `loading` flips or the
  // content identity changes without a loading phase (React's "adjust state
  // when a prop changes" pattern). The next render commits the right layer
  // state before paint; the effect below only runs rAF.
  if (prevLoading !== loading) {
    setPrevLoading(loading);
    setPrevContentKey(contentKey);
    if (loading) {
      setPhase("loading");
    } else if (prefersReducedMotion()) {
      setPhase("ready");
    } else {
      setPhase("transitioning");
    }
  } else if (contentKey !== prevContentKey) {
    setPrevContentKey(contentKey);
    if (!loading && (phase === "ready" || phase === "entering")) {
      setPhase(prefersReducedMotion() ? "ready" : "entering");
    }
  }

  // Derived so a loading=true render immediately switches to the skeleton
  // without waiting for a second commit (no content flash on re-load).
  const resolvedPhase: SkeletonTransitionPhase = loading ? "loading" : phase;
  const isTransitioning = resolvedPhase === "transitioning";
  const contentAnimating =
    resolvedPhase === "transitioning" || resolvedPhase === "entering";
  const showSkeleton =
    resolvedPhase === "loading" || resolvedPhase === "transitioning";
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
        </div>
      )}
    </div>
  );
}
