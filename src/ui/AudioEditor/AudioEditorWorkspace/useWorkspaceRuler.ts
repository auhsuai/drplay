import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Edl } from "../../../audioEditor/edl";
import {
  frameToPixelInView,
  pixelToFrameInView,
  secondsToFrames,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import { projectDurationFrames } from "../../../audioEditor/project";
import type { WaveformSelection } from "../WaveformLanes";
import {
  drawPlayheadHandleLayer,
  hitTestPlayheadHandle,
  selectionPixelSpan,
} from "../waveformDrawing";

const RULER_HEIGHT = 28;

interface UseWorkspaceRulerParams {
  edl: Edl;
  hasRealClips: boolean;
  view: FrameTimelineView;
  viewRef: { current: FrameTimelineView };
  viewportWidth: number;
  playheadFrame: Frame;
  getPlayheadFrame: () => Frame;
  selection: WaveformSelection | null;
  onSeek: (frame: Frame) => void;
  onSelectionChange: (selection: WaveformSelection | null) => void;
}

export function useWorkspaceRuler({
  edl,
  hasRealClips,
  view,
  viewRef,
  viewportWidth,
  playheadFrame,
  getPlayheadFrame,
  selection,
  onSeek,
  onSelectionChange,
}: UseWorkspaceRulerParams) {
  const rulerPlayheadCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const playheadDragRef = useRef<{
    pointerId: number;
    frame: Frame;
  } | null>(null);
  const draggingPlayheadRef = useRef<Frame | null>(null);
  const selectionRef = useRef(selection);
  const [draggingPlayheadFrame, setDraggingPlayheadFrame] =
    useState<Frame | null>(null);
  const [rulerCursor, setRulerCursor] = useState<
    "default" | "grab" | "grabbing"
  >("default");
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);

  const displayPlayheadFrame = draggingPlayheadFrame ?? playheadFrame;
  const getDisplayPlayheadFrame = useCallback((): Frame => {
    const dragging = draggingPlayheadRef.current;
    return dragging !== null ? dragging : getPlayheadFrame();
  }, [getPlayheadFrame]);
  const maxPlayheadFrame = useMemo(() => {
    if (!hasRealClips) return secondsToFrames(20, edl.sampleRate);
    return projectDurationFrames(edl);
  }, [edl, hasRealClips]);
  const clampPlayheadFrame = (frame: Frame): Frame =>
    frame < 0n ? 0n : frame > maxPlayheadFrame ? maxPlayheadFrame : frame;

  const isDraggingPlayhead = draggingPlayheadFrame !== null;
  useEffect(() => {
    if (!isDraggingPlayhead) return;
    const previousCursor = document.body.style.cursor;
    document.body.style.cursor = "grabbing";
    return () => {
      document.body.style.cursor = previousCursor;
    };
  }, [isDraggingPlayhead]);

  // Ruler handle overlay: ~60 fps RAF redraw reading the live playhead frame
  // (interpolated while playing, preview while dragging) without touching IPC.
  useEffect(() => {
    const canvas = rulerPlayheadCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    let raf = 0;
    let lastKey = "";
    const tick = () => {
      const frame = getDisplayPlayheadFrame();
      const currentView = viewRef.current;
      const currentSelection = selectionRef.current;
      const cssWidth = Math.max(1, viewportWidth);
      const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
      const pixelHeight = Math.max(1, Math.round(RULER_HEIGHT * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      const x = Math.round(frameToPixelInView(frame, currentView));
      const span = selectionPixelSpan(currentSelection, currentView, cssWidth);
      const key = `${String(x)}:${String(cssWidth)}:${
        span ? `${String(span.left)}:${String(span.right)}` : ""
      }`;
      if (key !== lastKey) {
        lastKey = key;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawPlayheadHandleLayer(
            ctx,
            cssWidth,
            RULER_HEIGHT,
            currentView,
            frame,
            currentSelection,
          );
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [getDisplayPlayheadFrame, viewportWidth, viewRef]);

  const handleRulerPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const livePlayheadFrame = getDisplayPlayheadFrame();
    if (!hitTestPlayheadHandle(x, y, livePlayheadFrame, view, RULER_HEIGHT)) {
      if (selection !== null) onSelectionChange(null);
      onSeek(clampPlayheadFrame(pixelToFrameInView(x, view)));
      return;
    }
    event.preventDefault();
    playheadDragRef.current = {
      pointerId: event.pointerId,
      frame: livePlayheadFrame,
    };
    draggingPlayheadRef.current = livePlayheadFrame;
    setDraggingPlayheadFrame(livePlayheadFrame);
    setRulerCursor("grabbing");
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture unavailable in synthetic/jsdom events.
    }
  };

  const handleRulerPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const drag = playheadDragRef.current;
    if (drag === null) {
      const y = event.clientY - rect.top;
      const overHandle = hitTestPlayheadHandle(
        x,
        y,
        getDisplayPlayheadFrame(),
        view,
        RULER_HEIGHT,
      );
      const nextCursor = overHandle ? "grab" : "default";
      setRulerCursor((prev) => (prev === nextCursor ? prev : nextCursor));
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    const frame = clampPlayheadFrame(pixelToFrameInView(x, view));
    drag.frame = frame;
    draggingPlayheadRef.current = frame;
    setDraggingPlayheadFrame(frame);
  };

  const finishRulerPointerDrag = (
    event: React.PointerEvent<HTMLDivElement>,
    commit: boolean,
  ) => {
    const drag = playheadDragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    playheadDragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // Pointer capture release is best-effort.
    }
    draggingPlayheadRef.current = null;
    setDraggingPlayheadFrame(null);
    if (commit) {
      onSeek(drag.frame);
      const rect = event.currentTarget.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      setRulerCursor(
        hitTestPlayheadHandle(x, y, drag.frame, view, RULER_HEIGHT)
          ? "grab"
          : "default",
      );
    } else {
      setRulerCursor("default");
    }
  };

  const handleRulerLostPointerCapture = () => {
    if (playheadDragRef.current === null) return;
    playheadDragRef.current = null;
    draggingPlayheadRef.current = null;
    setDraggingPlayheadFrame(null);
    setRulerCursor("default");
  };

  const handleRulerPointerLeave = () => {
    if (playheadDragRef.current === null) setRulerCursor("default");
  };

  return {
    rulerPlayheadCanvasRef,
    displayPlayheadFrame,
    isDraggingPlayhead,
    rulerCursor,
    getDisplayPlayheadFrame,
    handleRulerPointerDown,
    handleRulerPointerMove,
    finishRulerPointerDrag,
    handleRulerLostPointerCapture,
    handleRulerPointerLeave,
  };
}

export { RULER_HEIGHT };
