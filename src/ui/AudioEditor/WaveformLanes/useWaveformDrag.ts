import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { Edl } from "../../../audioEditor/edl";
import {
  pixelToFrameInView,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  collectSnapCandidates,
  snapFrameInView,
} from "../../../audioEditor/snap";
import {
  moveClip,
  selectClipRange,
  splitClipAtFrame,
  stretchClipEdge,
  toggleClipSelection,
  trimClipEdge,
  type EditTransform,
} from "../../../audioEditor/editing";
import { hitTestClipAt } from "../waveformDrawing";
import {
  isFrameInsideSelection,
  stretchBadgeHitAt,
  type WaveformSelection,
} from "./laneGeometry";
import type { useStretchBadgeEdit } from "./useStretchBadgeEdit";

const MOVE_DRAG_THRESHOLD_PX = 3;

type DragKind =
  | "select"
  | "move"
  | "trim-left"
  | "trim-right"
  | "stretch-left"
  | "stretch-right";

interface DragState {
  kind: DragKind;
  pointerId: number;
  startX: number;
  startY: number;
  startFrameRaw: Frame;
  startTrackIndex: number;
  currentTrackIndex: number;
  moved: boolean;
  baseEdl: Edl;
  clipId: string | null;
  previewEdl: Edl | null;
}

export interface UseWaveformDragParams {
  edl: Edl;
  view: FrameTimelineView;
  trackHeight: number;
  splitToolActive: boolean;
  selection: WaveformSelection | null;
  getPlayheadFrame: () => Frame;
  measureBadgeText: (text: string) => number;
  onSelectionChange: (selection: WaveformSelection | null) => void;
  onSeek: (frame: Frame) => void;
  onSelectTrack: (trackId: string) => void;
  onSelectClips: (clipIds: string[], trackId?: string) => void;
  onApplyEdit: (label: string, transform: EditTransform) => void;
  badge: ReturnType<typeof useStretchBadgeEdit>;
}

export function useWaveformDrag({
  edl,
  view,
  trackHeight,
  splitToolActive,
  selection,
  getPlayheadFrame,
  measureBadgeText,
  onSelectionChange,
  onSeek,
  onSelectTrack,
  onSelectClips,
  onApplyEdit,
  badge,
}: UseWaveformDragParams) {
  const [previewEdl, setPreviewEdl] = useState<Edl | null>(null);
  const [snapFrame, setSnapFrame] = useState<Frame | null>(null);
  const [cursor, setCursor] = useState<string>("default");
  const getPlayheadRef = useRef(getPlayheadFrame);
  const snapFrameRef = useRef<Frame | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const selectionRef = useRef(selection);
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
  useEffect(() => {
    getPlayheadRef.current = getPlayheadFrame;
  }, [getPlayheadFrame]);

  const setSnapGuide = (frame: Frame | null): void => {
    if (snapFrameRef.current === frame) return;
    snapFrameRef.current = frame;
    setSnapFrame(frame);
  };

  const snapCandidatesWithoutClip = (
    baseEdl: Edl,
    excludeClipId: string | null,
  ): Frame[] => {
    const snapEdl =
      excludeClipId === null
        ? baseEdl
        : {
            ...baseEdl,
            clips: baseEdl.clips.filter((clip) => clip.id !== excludeClipId),
          };
    return collectSnapCandidates(
      snapEdl,
      getPlayheadRef.current(),
      selectionRef.current,
    );
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const frame = pixelToFrameInView(x, view);
    const rawTrackIndex = Math.floor(y / trackHeight);
    const trackIndexValid =
      rawTrackIndex >= 0 && rawTrackIndex < edl.tracks.length;
    const track = trackIndexValid ? edl.tracks[rawTrackIndex] : undefined;
    if (track) onSelectTrack(track.id);

    const badgeClipHit = splitToolActive
      ? null
      : stretchBadgeHitAt(edl, view, trackHeight, 0, x, y, measureBadgeText);
    if (badgeClipHit) {
      // Keep the browser's mousedown default from stealing focus from the
      // input that appears in this same gesture (would trigger blur/commit).
      event.preventDefault();
      badge.openBadgeEdit(badgeClipHit.clip, badgeClipHit.bounds);
      onSelectClips([badgeClipHit.clip.id], badgeClipHit.clip.trackId);
      return;
    }

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture unavailable in synthetic/jsdom events.
    }

    if (splitToolActive) {
      if (!track) return;
      const hit = hitTestClipAt(
        edl,
        view,
        trackHeight,
        0,
        x,
        y,
        edl.selectedClipIds,
      );
      if (!hit) return;
      const clip = hit.clip;
      const clipEnd = clip.startFrame + clip.durationFrames;
      if (frame > clip.startFrame && frame < clipEnd) {
        const clipId = clip.id;
        const cutFrame = frame;
        onApplyEdit("Split clip", (state) =>
          splitClipAtFrame(state, clipId, cutFrame),
        );
      }
      return;
    }

    const hit = hitTestClipAt(
      edl,
      view,
      trackHeight,
      0,
      x,
      y,
      edl.selectedClipIds,
    );
    if (hit) {
      const clip = hit.clip;
      if (event.shiftKey) {
        const existingOnTrack = edl.selectedClipIds.filter((id) => {
          const selected = edl.clips.find((c) => c.id === id);
          return selected?.trackId === clip.trackId;
        });
        const anchorId =
          existingOnTrack.length > 0
            ? (existingOnTrack[existingOnTrack.length - 1] ?? clip.id)
            : clip.id;
        const ids = selectClipRange(
          edl,
          clip.trackId,
          anchorId,
          clip.id,
          edl.selectedClipIds,
        );
        onSelectClips(ids, clip.trackId);
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        const toggled = toggleClipSelection(edl, clip.id);
        onSelectClips(
          toggled.selectedClipIds,
          toggled.selectedTrackId ?? undefined,
        );
        return;
      }
      if (
        hit.region === "trim-left" ||
        hit.region === "trim-right" ||
        hit.region === "stretch-left" ||
        hit.region === "stretch-right"
      ) {
        dragRef.current = {
          kind: hit.region,
          pointerId: event.pointerId,
          startX: x,
          startY: y,
          startFrameRaw: frame,
          startTrackIndex: rawTrackIndex,
          currentTrackIndex: rawTrackIndex,
          moved: false,
          baseEdl: edl,
          clipId: clip.id,
          previewEdl: null,
        };
        return;
      }
      if (hit.region === "header") {
        onSelectClips([clip.id], clip.trackId);
        dragRef.current = {
          kind: "move",
          pointerId: event.pointerId,
          startX: x,
          startY: y,
          startFrameRaw: frame,
          startTrackIndex: rawTrackIndex,
          currentTrackIndex: rawTrackIndex,
          moved: false,
          baseEdl: edl,
          clipId: clip.id,
          previewEdl: null,
        };
        return;
      }
      // Body: drag creates a time-range selection.
    }
    if (
      selectionRef.current !== null &&
      !isFrameInsideSelection(selectionRef.current, frame, track?.id)
    ) {
      selectionRef.current = null;
      onSelectionChange(null);
    }
    if (edl.selectedClipIds.length > 0) onSelectClips([]);
    if (edl.tracks.length === 0) return;
    const selectTrackIndex = Math.min(
      edl.tracks.length - 1,
      Math.max(0, rawTrackIndex),
    );
    dragRef.current = {
      kind: "select",
      pointerId: event.pointerId,
      startX: x,
      startY: y,
      startFrameRaw: frame,
      startTrackIndex: selectTrackIndex,
      currentTrackIndex: selectTrackIndex,
      moved: false,
      baseEdl: edl,
      clipId: null,
      previewEdl: null,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (!drag) {
      if (splitToolActive) {
        setCursor("crosshair");
        const candidates = snapCandidatesWithoutClip(edl, null);
        const target = pixelToFrameInView(Math.max(0, x), view);
        setSnapGuide(snapFrameInView(target, candidates, view.framesPerPixel));
        return;
      }
      const hit = hitTestClipAt(
        edl,
        view,
        trackHeight,
        0,
        x,
        y,
        edl.selectedClipIds,
      );
      if (hit) {
        if (
          hit.region === "trim-left" ||
          hit.region === "trim-right" ||
          hit.region === "stretch-left" ||
          hit.region === "stretch-right"
        ) {
          setCursor("ew-resize");
        } else if (hit.region === "header") {
          setCursor("grab");
        } else {
          setCursor("text");
        }
      } else {
        setCursor("default");
      }
      const candidates = snapCandidatesWithoutClip(edl, null);
      const target = pixelToFrameInView(Math.max(0, x), view);
      setSnapGuide(snapFrameInView(target, candidates, view.framesPerPixel));
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    if (
      !drag.moved &&
      (Math.abs(x - drag.startX) > MOVE_DRAG_THRESHOLD_PX ||
        Math.abs(y - drag.startY) > MOVE_DRAG_THRESHOLD_PX)
    ) {
      drag.moved = true;
    }
    if (!drag.moved) return;

    if (drag.kind === "select") {
      const rawFrame = pixelToFrameInView(Math.max(0, x), view);
      const candidates = snapCandidatesWithoutClip(drag.baseEdl, null);
      const startSnapped = snapFrameInView(
        drag.startFrameRaw,
        candidates,
        view.framesPerPixel,
      );
      const endSnapped = snapFrameInView(
        rawFrame,
        candidates,
        view.framesPerPixel,
      );
      let startFrame = startSnapped ?? drag.startFrameRaw;
      let endFrame = endSnapped ?? rawFrame;
      if (endFrame < startFrame) {
        const temp = startFrame;
        startFrame = endFrame;
        endFrame = temp;
      }
      setSnapGuide(endSnapped ?? startSnapped ?? null);
      const currentTrackIndex = Math.min(
        drag.baseEdl.tracks.length - 1,
        Math.max(0, Math.floor(y / trackHeight)),
      );
      drag.currentTrackIndex = currentTrackIndex;
      const lo = Math.min(drag.startTrackIndex, currentTrackIndex);
      const hi = Math.max(drag.startTrackIndex, currentTrackIndex);
      const trackIds = drag.baseEdl.tracks
        .slice(lo, hi + 1)
        .map((track) => track.id);
      if (endFrame > startFrame) {
        onSelectionChange({ startFrame, endFrame, trackIds });
      }
      return;
    }

    const clipId = drag.clipId;
    if (clipId === null) return;
    const clip = drag.baseEdl.clips.find((c) => c.id === clipId);
    if (!clip) return;

    if (drag.kind === "move") {
      const rawFrame = pixelToFrameInView(Math.max(0, x), view);
      let newStart = clip.startFrame + (rawFrame - drag.startFrameRaw);
      if (newStart < 0n) newStart = 0n;
      const trackIndexRaw = Math.floor(y / trackHeight);
      const targetTrackId =
        trackIndexRaw >= drag.baseEdl.tracks.length
          ? null
          : (drag.baseEdl.tracks[Math.max(0, trackIndexRaw)]?.id ?? null);
      const candidates = snapCandidatesWithoutClip(drag.baseEdl, clip.id);
      const leftSnap = snapFrameInView(
        newStart,
        candidates,
        view.framesPerPixel,
      );
      const rightSnap = snapFrameInView(
        newStart + clip.durationFrames,
        candidates,
        view.framesPerPixel,
      );
      let guide: Frame | null = null;
      if (leftSnap !== null && rightSnap !== null) {
        const leftDist = Math.abs(Number(leftSnap - newStart));
        const rightDist = Math.abs(
          Number(rightSnap - (newStart + clip.durationFrames)),
        );
        if (leftDist <= rightDist) {
          newStart = leftSnap;
          guide = leftSnap;
        } else {
          newStart += rightSnap - (newStart + clip.durationFrames);
          guide = rightSnap;
        }
      } else if (leftSnap !== null) {
        newStart = leftSnap;
        guide = leftSnap;
      } else if (rightSnap !== null) {
        newStart += rightSnap - (newStart + clip.durationFrames);
        guide = rightSnap;
      }
      if (newStart < 0n) {
        newStart = 0n;
        guide = null;
      }
      setSnapGuide(guide);
      const nextEdl = moveClip(drag.baseEdl, clip.id, newStart, targetTrackId);
      const changed = nextEdl !== drag.baseEdl;
      drag.previewEdl = changed ? nextEdl : null;
      setPreviewEdl(changed ? nextEdl : null);
      return;
    }

    // Trim / stretch handle drag (preview only, one command on release).
    const rawTarget = pixelToFrameInView(Math.max(0, x), view);
    const candidates = snapCandidatesWithoutClip(drag.baseEdl, clip.id);
    const snapped = snapFrameInView(rawTarget, candidates, view.framesPerPixel);
    const target = snapped ?? rawTarget;
    setSnapGuide(snapped);
    let nextEdl: Edl;
    if (drag.kind === "trim-left" || drag.kind === "trim-right") {
      nextEdl = trimClipEdge(
        drag.baseEdl,
        clip.id,
        drag.kind === "trim-left" ? "left" : "right",
        target,
      );
    } else {
      nextEdl = stretchClipEdge(
        drag.baseEdl,
        clip.id,
        drag.kind === "stretch-left" ? "left" : "right",
        target,
      );
    }
    const changed = nextEdl !== drag.baseEdl;
    drag.previewEdl = changed ? nextEdl : null;
    setPreviewEdl(changed ? nextEdl : null);
  };

  const finishPointerDrag = (
    event: ReactPointerEvent<HTMLDivElement>,
    commit: boolean,
  ) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // Pointer capture release is best-effort.
    }
    setSnapGuide(null);
    if (drag.kind === "select") {
      if (commit && !drag.moved) {
        onSeek(drag.startFrameRaw);
      }
      return;
    }
    if (commit && drag.previewEdl !== null) {
      const finalEdl = drag.previewEdl;
      const label =
        drag.kind === "move"
          ? "Move clip"
          : drag.kind.startsWith("trim")
            ? "Trim clip"
            : "Stretch clip";
      onApplyEdit(label, () => finalEdl);
    }
    setPreviewEdl(null);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishPointerDrag(event, true);
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishPointerDrag(event, false);
  };

  const handlePointerLeave = () => {
    if (!dragRef.current) {
      setSnapGuide(null);
      setCursor("default");
    }
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const hit = hitTestClipAt(
      edl,
      view,
      trackHeight,
      0,
      x,
      y,
      edl.selectedClipIds,
    );
    if (hit) {
      onSelectClips([hit.clip.id], hit.clip.trackId);
    }
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (selectionRef.current === null) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const rawTrackIndex = Math.floor(y / trackHeight);
    const track =
      rawTrackIndex >= 0 && rawTrackIndex < edl.tracks.length
        ? edl.tracks[rawTrackIndex]
        : undefined;
    const frame = pixelToFrameInView(x, view);
    if (!isFrameInsideSelection(selectionRef.current, frame, track?.id)) {
      selectionRef.current = null;
      onSelectionChange(null);
    }
    // Do not preventDefault: the native context menu must still open.
  };

  return {
    snapFrame,
    snapFrameRef,
    getPlayheadRef,
    previewEdl,
    cursor,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handlePointerLeave,
    handleDoubleClick,
    handleContextMenu,
  };
}
