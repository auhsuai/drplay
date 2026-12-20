import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Edl } from "../../../audioEditor/edl";
import {
  secondsToFrames,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import { projectDurationFrames } from "../../../audioEditor/project";
import {
  SCROLLBAR_KEY_STEP_RATIO,
  SCROLLBAR_PAGE_STEP_RATIO,
  clampViewStartFrame,
  computeEditorScrollMetrics,
  scrollViewToRatio,
  scrollViewToScrollX,
} from "../scrollMetrics";

const SCROLLBAR_VIEWPORT_FALLBACK = 900;

interface UseWorkspaceScrollParams {
  edl: Edl;
  hasRealClips: boolean;
  view: FrameTimelineView;
  viewRef: { current: FrameTimelineView };
  onViewChange: (view: FrameTimelineView) => void;
  onViewportWidthChange?: ((width: number) => void) | undefined;
}

export function useWorkspaceScroll({
  edl,
  hasRealClips,
  view,
  viewRef,
  onViewChange,
  onViewportWidthChange,
}: UseWorkspaceScrollParams) {
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const scrollbarRef = useRef<HTMLDivElement | null>(null);
  const scrollDragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startScrollX: number;
    contentWidth: number;
    trackWidth: number;
  } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(
    SCROLLBAR_VIEWPORT_FALLBACK,
  );

  useEffect(() => {
    const element = timelineRef.current;
    if (!element) return;
    const update = () => {
      const width = Math.max(
        1,
        Math.round(element.getBoundingClientRect().width),
      );
      setViewportWidth((prev) => (prev === width ? prev : width));
    };
    update();
    onViewportWidthChange?.(viewportWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [onViewportWidthChange, viewportWidth]);

  const contentFrames = useMemo(() => {
    if (!hasRealClips) {
      return secondsToFrames(20, edl.sampleRate);
    }
    const duration = Number(projectDurationFrames(edl));
    return BigInt(Math.max(duration + edl.sampleRate * 2, edl.sampleRate * 10));
  }, [edl, hasRealClips]);
  const scrollMetrics = computeEditorScrollMetrics(
    view,
    contentFrames,
    viewportWidth,
  );

  // One clamping gate for every scroll path (wheel, drag, keys): zoom changes
  // (framesPerPixel differs) pass through untouched; scroll updates clamp the
  // start frame so the timeline can never go negative or past its end.
  const handleViewChange = useCallback(
    (next: FrameTimelineView) => {
      if (next.framesPerPixel !== viewRef.current.framesPerPixel) {
        onViewChange(next);
        return;
      }
      const clampedStart = clampViewStartFrame(
        next.viewStartFrame,
        contentFrames,
        viewportWidth,
        next.framesPerPixel,
      );
      onViewChange(
        clampedStart === next.viewStartFrame
          ? next
          : {
              framesPerPixel: next.framesPerPixel,
              viewStartFrame: clampedStart,
            },
      );
    },
    [contentFrames, onViewChange, viewportWidth, viewRef],
  );

  const handleThumbPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0 || scrollMetrics.maxScroll <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    const track = scrollbarRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    scrollDragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startScrollX: scrollMetrics.scrollX,
      contentWidth: scrollMetrics.contentWidth,
      trackWidth: rect.width,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture unavailable in synthetic/jsdom events.
    }
  };

  const handleThumbPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    const drag = scrollDragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    const deltaScrollPx =
      ((event.clientX - drag.startClientX) * drag.contentWidth) /
      Math.max(1, drag.trackWidth);
    const nextScrollX = Math.min(
      scrollMetrics.maxScroll,
      Math.max(0, drag.startScrollX + deltaScrollPx),
    );
    handleViewChange(
      scrollViewToScrollX(view, contentFrames, viewportWidth, nextScrollX),
    );
  };

  const finishThumbDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = scrollDragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    scrollDragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // Pointer capture release is best-effort.
    }
  };

  const handleThumbLostPointerCapture = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (scrollDragRef.current?.pointerId === event.pointerId) {
      scrollDragRef.current = null;
    }
  };

  const handleScrollbarTrackPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0 || scrollMetrics.maxScroll <= 0) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const thumbWidthPx = rect.width * (scrollMetrics.thumbWidthPct / 100);
    const travelPx = Math.max(1, rect.width - thumbWidthPx);
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left - thumbWidthPx / 2) / travelPx),
    );
    handleViewChange(
      scrollViewToRatio(view, contentFrames, viewportWidth, ratio),
    );
  };

  const handleScrollbarKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    if (scrollMetrics.maxScroll <= 0) return;
    const keyStepPx = Math.max(1, viewportWidth * SCROLLBAR_KEY_STEP_RATIO);
    const pageStepPx = Math.max(1, viewportWidth * SCROLLBAR_PAGE_STEP_RATIO);
    let nextScrollX: number;
    switch (event.key) {
      case "ArrowLeft":
        nextScrollX = scrollMetrics.scrollX - keyStepPx;
        break;
      case "ArrowRight":
        nextScrollX = scrollMetrics.scrollX + keyStepPx;
        break;
      case "PageUp":
        nextScrollX = scrollMetrics.scrollX - pageStepPx;
        break;
      case "PageDown":
        nextScrollX = scrollMetrics.scrollX + pageStepPx;
        break;
      case "Home":
        nextScrollX = 0;
        break;
      case "End":
        nextScrollX = scrollMetrics.maxScroll;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    handleViewChange(
      scrollViewToScrollX(view, contentFrames, viewportWidth, nextScrollX),
    );
  };

  return {
    timelineRef,
    scrollbarRef,
    viewportWidth,
    scrollMetrics,
    handleViewChange,
    handleThumbPointerDown,
    handleThumbPointerMove,
    finishThumbDrag,
    handleThumbLostPointerCapture,
    handleScrollbarTrackPointerDown,
    handleScrollbarKeyDown,
  };
}
