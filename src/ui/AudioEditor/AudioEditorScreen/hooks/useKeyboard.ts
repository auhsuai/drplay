import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { Edl, UndoStack } from "../../../../audioEditor/edl";
import {
  changePitch,
  copySelection,
  cutSelection,
  deleteSelection,
  duplicateSelection,
  joinCheck,
  joinClips,
  pasteClipboard,
  renameClip,
  renameTrack,
  rippleDeleteSelection,
  selectAllClips,
  silenceSelection,
  splitAtFrames,
  trimToSelection,
  type EdlClipboard,
} from "../../../../audioEditor/editing";
import { matchEditorShortcut } from "../../../../audioEditor/shortcuts";
import type {
  Frame,
  FrameTimelineView,
} from "../../../../audioEditor/timeline";
import { showErrorToast } from "../../../../utils/simpleToast";
import type { WaveformSelection } from "../../WaveformLanes";
import {
  hasSelectionForEdit,
  isEditableTarget,
  resolvePitchSpeedTarget,
  resolveRenameClipTarget,
  zoomViewForShortcut,
  type PitchSpeedTarget,
} from "../editorModel";
import type {
  RenameTarget,
  ResampleTrackTarget,
  TrackRenameTarget,
} from "./types";

export interface UseKeyboardInput {
  isDashboardOpen: boolean;
  isSettingsOpen: boolean;
  renameTarget: RenameTarget | null;
  pitchSpeedTarget: PitchSpeedTarget | null;
  trackRenameTarget: TrackRenameTarget | null;
  resampleTrackTarget: ResampleTrackTarget | null;
  edlRef: { current: Edl };
  selectionRef: { current: WaveformSelection | null };
  clipboardRef: { current: EdlClipboard };
  playheadRef: { current: Frame };
  viewportWidthRef: { current: number };
  isPlayingRef: { current: boolean };
  reimportBlockingRef: { current: boolean };
  undoStack: UndoStack;
  setIsDashboardOpen: Dispatch<SetStateAction<boolean>>;
  setView: Dispatch<SetStateAction<FrameTimelineView>>;
  setEdl: Dispatch<SetStateAction<Edl>>;
  setSelection: Dispatch<SetStateAction<WaveformSelection | null>>;
  setSplitToolActive: Dispatch<SetStateAction<boolean>>;
  setPitchSpeedTarget: Dispatch<SetStateAction<PitchSpeedTarget | null>>;
  setRenameTarget: Dispatch<SetStateAction<RenameTarget | null>>;
  setTrackRenameTarget: Dispatch<SetStateAction<TrackRenameTarget | null>>;
  runExport: () => Promise<void>;
  togglePlayback: () => void;
  pauseRealPlayback: () => Promise<void>;
  startRealPlayback: () => Promise<void>;
  syncEpisodeStatusForEdl: (next: Edl) => void;
  applyEdit: (label: string, transform: (edl: Edl) => Edl) => void;
  getPlayheadFrame: () => Frame;
  clearTimeSelection: () => void;
}

export function useKeyboard({
  isDashboardOpen,
  isSettingsOpen,
  renameTarget,
  pitchSpeedTarget,
  trackRenameTarget,
  resampleTrackTarget,
  edlRef,
  selectionRef,
  clipboardRef,
  playheadRef,
  viewportWidthRef,
  isPlayingRef,
  reimportBlockingRef,
  undoStack,
  setIsDashboardOpen,
  setView,
  setEdl,
  setSelection,
  setSplitToolActive,
  setPitchSpeedTarget,
  setRenameTarget,
  setTrackRenameTarget,
  runExport,
  togglePlayback,
  pauseRealPlayback,
  startRealPlayback,
  syncEpisodeStatusForEdl,
  applyEdit,
  getPlayheadFrame,
  clearTimeSelection,
}: UseKeyboardInput) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (reimportBlockingRef.current) {
        if (event.key === "Escape" || matchEditorShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      const modalOpen =
        renameTarget !== null ||
        pitchSpeedTarget !== null ||
        trackRenameTarget !== null ||
        resampleTrackTarget !== null;
      if (event.key === "Escape") {
        if (
          isEditableTarget(event.target) ||
          isDashboardOpen ||
          isSettingsOpen ||
          modalOpen ||
          document.querySelector('[role="menu"], [role="dialog"]') !== null
        ) {
          return;
        }
        if (selectionRef.current === null) return;
        event.preventDefault();
        event.stopPropagation();
        clearTimeSelection();
        return;
      }
      const shortcut = matchEditorShortcut(event);
      if (!shortcut) return;
      const isGlobalEditorShortcut =
        shortcut === "toggle-dashboard" || shortcut === "export";
      if (isEditableTarget(event.target) && !isGlobalEditorShortcut) return;
      if (isDashboardOpen && !isGlobalEditorShortcut) return;
      if (modalOpen && !isGlobalEditorShortcut) return;

      event.preventDefault();
      event.stopPropagation();

      switch (shortcut) {
        case "toggle-dashboard":
          setIsDashboardOpen((open) => !open);
          break;
        case "export":
          void runExport();
          break;
        case "toggle-playback":
          togglePlayback();
          break;
        case "zoom-in":
        case "zoom-out": {
          setView((prev) =>
            zoomViewForShortcut(
              shortcut,
              prev,
              edlRef.current.sampleRate,
              playheadRef.current,
              viewportWidthRef.current,
            ),
          );
          break;
        }
        case "undo": {
          if (isPlayingRef.current) void pauseRealPlayback();
          const next = undoStack.undo(edlRef.current);
          edlRef.current = next;
          setEdl(next);
          syncEpisodeStatusForEdl(next);
          break;
        }
        case "redo": {
          if (isPlayingRef.current) void pauseRealPlayback();
          const next = undoStack.redo(edlRef.current);
          edlRef.current = next;
          setEdl(next);
          syncEpisodeStatusForEdl(next);
          break;
        }
        case "split-clip": {
          const sel = selectionRef.current;
          const frames: Frame[] = [];
          if (sel && sel.endFrame > sel.startFrame) {
            frames.push(sel.startFrame, sel.endFrame);
          } else {
            frames.push(getPlayheadFrame());
          }
          const current = edlRef.current;
          if (splitAtFrames(current, frames) !== current) {
            applyEdit("Split clip", (state) => splitAtFrames(state, frames));
          }
          break;
        }
        case "split-tool":
          setSplitToolActive((active) => !active);
          break;
        case "join-clips": {
          const current = edlRef.current;
          const ids = [...current.selectedClipIds];
          const check = joinCheck(current, ids);
          if (!check.ok) {
            showErrorToast(`Cannot join clips: ${check.reason}`);
            break;
          }
          applyEdit("Join clips", (state) => joinClips(state, ids));
          break;
        }
        case "pitch-up":
        case "pitch-down": {
          const ids = [...edlRef.current.selectedClipIds];
          if (ids.length === 0) break;
          const delta = shortcut === "pitch-up" ? 1 : -1;
          applyEdit(delta > 0 ? "Pitch up" : "Pitch down", (state) =>
            changePitch(state, ids, delta),
          );
          break;
        }
        case "pitch-speed": {
          const target = resolvePitchSpeedTarget(edlRef.current);
          if (!target) {
            showErrorToast("Select a clip first");
            break;
          }
          setPitchSpeedTarget(target);
          break;
        }
        case "copy": {
          const current = edlRef.current;
          const board = copySelection(
            current,
            selectionRef.current,
            current.selectedClipIds,
          );
          if (board.items.length > 0) clipboardRef.current = board;
          break;
        }
        case "cut": {
          const current = edlRef.current;
          const result = cutSelection(
            current,
            selectionRef.current,
            current.selectedClipIds,
          );
          if (result.clipboard.items.length === 0) break;
          clipboardRef.current = result.clipboard;
          const nextEdl = result.edl;
          applyEdit("Cut", () => nextEdl);
          clearTimeSelection();
          break;
        }
        case "paste": {
          const board = clipboardRef.current;
          if (board.items.length === 0) break;
          const startFrame = getPlayheadFrame();
          const targetTrackId = edlRef.current.selectedTrackId;
          applyEdit("Paste", (state) =>
            pasteClipboard(state, board, startFrame, targetTrackId),
          );
          break;
        }
        case "delete-selection": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!hasSelectionForEdit(sel, ids)) {
            break;
          }
          applyEdit("Delete", (state) => deleteSelection(state, sel, ids));
          clearTimeSelection();
          break;
        }
        case "ripple-delete": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!hasSelectionForEdit(sel, ids)) {
            break;
          }
          applyEdit("Ripple delete", (state) =>
            rippleDeleteSelection(state, sel, ids),
          );
          clearTimeSelection();
          break;
        }
        case "duplicate": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!hasSelectionForEdit(sel, ids)) {
            break;
          }
          applyEdit("Duplicate", (state) =>
            duplicateSelection(state, sel, ids),
          );
          break;
        }
        case "silence-selection": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!hasSelectionForEdit(sel, ids)) {
            break;
          }
          applyEdit("Silence selection", (state) =>
            silenceSelection(state, sel, ids),
          );
          clearTimeSelection();
          break;
        }
        case "trim": {
          const current = edlRef.current;
          const sel = selectionRef.current;
          const ids = [...current.selectedClipIds];
          if (!hasSelectionForEdit(sel, ids)) {
            break;
          }
          applyEdit("Trim to selection", (state) =>
            trimToSelection(state, sel, ids),
          );
          break;
        }
        case "select-all": {
          const { edl: next } = selectAllClips(edlRef.current);
          edlRef.current = next;
          setEdl(next);
          selectionRef.current = null;
          setSelection(null);
          break;
        }
        case "rename-clip": {
          const target = resolveRenameClipTarget(edlRef.current);
          if (target) setRenameTarget(target);
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [
    isDashboardOpen,
    isSettingsOpen,
    renameTarget,
    pitchSpeedTarget,
    trackRenameTarget,
    resampleTrackTarget,
    runExport,
    undoStack,
    syncEpisodeStatusForEdl,
    togglePlayback,
    pauseRealPlayback,
    startRealPlayback,
    applyEdit,
    getPlayheadFrame,
    clearTimeSelection,
    clipboardRef,
    edlRef,
    isPlayingRef,
    playheadRef,
    reimportBlockingRef,
    selectionRef,
    setEdl,
    setIsDashboardOpen,
    setPitchSpeedTarget,
    setRenameTarget,
    setSelection,
    setSplitToolActive,
    setView,
    viewportWidthRef,
  ]);

  const handleViewportWidthChange = useCallback(
    (width: number) => {
      viewportWidthRef.current = width;
    },
    [viewportWidthRef],
  );

  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameClipId = renameTarget?.clipId ?? null;
  useEffect(() => {
    if (renameClipId !== null) renameInputRef.current?.focus();
  }, [renameClipId]);

  const commitRename = () => {
    if (!renameTarget) return;
    const { clipId, value } = renameTarget;
    setRenameTarget(null);
    const trimmed = value.trim();
    if (!trimmed) return;
    applyEdit("Rename clip", (state) => renameClip(state, clipId, trimmed));
  };

  const trackRenameInputRef = useRef<HTMLInputElement | null>(null);
  const trackRenameId = trackRenameTarget?.trackId ?? null;
  useEffect(() => {
    if (trackRenameId !== null) trackRenameInputRef.current?.focus();
  }, [trackRenameId]);

  const commitTrackRename = () => {
    if (!trackRenameTarget) return;
    const { trackId, value } = trackRenameTarget;
    setTrackRenameTarget(null);
    const trimmed = value.trim();
    if (!trimmed) return;
    applyEdit("Rename track", (state) => renameTrack(state, trackId, trimmed));
  };

  return {
    handleViewportWidthChange,
    renameInputRef,
    commitRename,
    trackRenameInputRef,
    commitTrackRename,
  };
}
