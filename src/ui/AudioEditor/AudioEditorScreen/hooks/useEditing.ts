import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { Edl, EdlCommand, UndoStack } from "../../../../audioEditor/edl";
import {
  applyPitchAndSpeed,
  applyTrackSetup,
  deleteTrack,
  duplicateTrack,
  editCommand,
  isStretchOutOfQualityRange,
  setClipSelection,
  setTrackSampleFormat,
  setTrackSampleRate,
  type ClipPitchSpeedSettings,
  type EditTransform,
} from "../../../../audioEditor/editing";
import { dispatchEpisodeStatus } from "../../../../audioEditor/episodeStatus";
import type { DashboardSettings } from "../../../../audioEditor/settings";
import { captureError } from "../../../../utils/errorLog";
import { showErrorToast, showInfoToast } from "../../../../utils/simpleToast";
import type { WaveformSelection } from "../../WaveformLanes";
import {
  editableContentSignature,
  errorMessage,
  trackSetupFromSettings,
  type PitchSpeedTarget,
} from "../editorModel";
import type {
  ExportBaseline,
  ResampleTrackTarget,
  TrackRenameTarget,
} from "./types";

export interface UseEditingInput {
  edlRef: { current: Edl };
  selectionRef: { current: WaveformSelection | null };
  undoStack: UndoStack;
  reimportBlockingRef: { current: boolean };
  isPlayingRef: { current: boolean };
  episodeNumberRef: { current: number | null };
  exportBaselineRef: { current: ExportBaseline | null };
  dashboardSettingsRef: { current: DashboardSettings };
  setEdl: Dispatch<SetStateAction<Edl>>;
  setSelection: Dispatch<SetStateAction<WaveformSelection | null>>;
  setTrackRenameTarget: Dispatch<SetStateAction<TrackRenameTarget | null>>;
  setResampleTrackTarget: Dispatch<SetStateAction<ResampleTrackTarget | null>>;
  setPitchSpeedTarget: Dispatch<SetStateAction<PitchSpeedTarget | null>>;
  pauseRealPlayback: () => Promise<void>;
  pitchSpeedTarget: PitchSpeedTarget | null;
  resampleTrackTarget: ResampleTrackTarget | null;
}

export function useEditing({
  edlRef,
  selectionRef,
  undoStack,
  reimportBlockingRef,
  isPlayingRef,
  episodeNumberRef,
  exportBaselineRef,
  dashboardSettingsRef,
  setEdl,
  setSelection,
  setTrackRenameTarget,
  setResampleTrackTarget,
  setPitchSpeedTarget,
  pauseRealPlayback,
  pitchSpeedTarget,
  resampleTrackTarget,
}: UseEditingInput) {
  const syncEpisodeStatusForEdl = useCallback(
    (next: Edl) => {
      const episode = episodeNumberRef.current;
      if (episode === null) return;
      const baseline = exportBaselineRef.current;
      if (
        baseline !== null &&
        editableContentSignature(next) === baseline.signature
      ) {
        if (baseline.clean) dispatchEpisodeStatus(episode, "REVERT");
        return;
      }
      dispatchEpisodeStatus(episode, "EDIT");
    },
    [episodeNumberRef, exportBaselineRef],
  );

  const runCommand = useCallback(
    (command: EdlCommand, countsAsEdit: boolean = true) => {
      if (reimportBlockingRef.current) return;
      try {
        const next = undoStack.execute(edlRef.current, command);
        edlRef.current = next;
        setEdl(next);
        if (countsAsEdit) syncEpisodeStatusForEdl(next);
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorEdit",
          message: `command-failed: ${errorMessage(err)}`,
        });
        showErrorToast("Edit failed: invalid edit state");
      }
    },
    [syncEpisodeStatusForEdl, undoStack, edlRef, reimportBlockingRef, setEdl],
  );

  const applyEdit = useCallback(
    (label: string, transform: EditTransform) => {
      if (reimportBlockingRef.current) return;
      if (isPlayingRef.current) {
        void pauseRealPlayback();
      }
      try {
        const command = editCommand(`edit:${label}`, label, transform);
        const next = undoStack.execute(edlRef.current, command);
        edlRef.current = next;
        setEdl(next);
        syncEpisodeStatusForEdl(next);
        if (
          (label === "Stretch clip" || label === "Pitch and speed") &&
          next.clips.some(
            (clip) =>
              Math.abs((clip.stretch ?? 1) - 1) > 1e-6 &&
              isStretchOutOfQualityRange(clip),
          )
        ) {
          showInfoToast("Stretch outside 0.5×–2× may reduce audio quality");
        }
      } catch (err) {
        void captureError({
          level: "warn",
          source: "audioEditorEdit",
          message: `edit-failed: ${label}: ${errorMessage(err)}`,
        });
        showErrorToast("Edit failed: invalid edit state");
      }
    },
    [
      pauseRealPlayback,
      syncEpisodeStatusForEdl,
      undoStack,
      edlRef,
      isPlayingRef,
      reimportBlockingRef,
      setEdl,
    ],
  );

  const handleSelectClips = useCallback(
    (clipIds: string[], trackId?: string) => {
      if (reimportBlockingRef.current) return;
      if (clipIds.length > 0 && selectionRef.current !== null) {
        selectionRef.current = null;
        setSelection(null);
      }
      const next = setClipSelection(edlRef.current, clipIds, trackId);
      edlRef.current = next;
      setEdl(next);
    },
    [edlRef, reimportBlockingRef, selectionRef, setEdl, setSelection],
  );

  const handleSelectionChange = useCallback(
    (next: WaveformSelection | null) => {
      if (reimportBlockingRef.current) return;
      selectionRef.current = next;
      setSelection(next);
    },
    [reimportBlockingRef, selectionRef, setSelection],
  );

  const clearTimeSelection = useCallback(() => {
    if (selectionRef.current === null) return;
    selectionRef.current = null;
    setSelection(null);
  }, [selectionRef, setSelection]);

  const handleRenameTrack = useCallback(
    (trackId: string) => {
      const track = edlRef.current.tracks.find((item) => item.id === trackId);
      if (!track) return;
      setTrackRenameTarget({ trackId, value: track.name });
    },
    [edlRef, setTrackRenameTarget],
  );

  const handleDuplicateTrack = useCallback(
    (trackId: string) => {
      applyEdit("Duplicate track", (state) => duplicateTrack(state, trackId));
    },
    [applyEdit],
  );

  const handleDeleteTrack = useCallback(
    (trackId: string) => {
      applyEdit("Delete track", (state) => deleteTrack(state, trackId));
    },
    [applyEdit],
  );

  const handleTrackFormat = useCallback(
    (trackId: string, bitDepth: 16 | 24 | 32) => {
      applyEdit("Track format", (state) =>
        setTrackSampleFormat(state, trackId, bitDepth),
      );
    },
    [applyEdit],
  );

  const handleTrackRate = useCallback(
    (trackId: string, sampleRate: number) => {
      applyEdit("Track rate", (state) =>
        setTrackSampleRate(state, trackId, sampleRate),
      );
    },
    [applyEdit],
  );

  const handleResampleTrack = useCallback(
    (trackId: string) => {
      const current = edlRef.current;
      const track = current.tracks.find((item) => item.id === trackId);
      if (!track) return;
      setResampleTrackTarget({
        trackId,
        trackName: track.name,
        currentRate: track.format?.sampleRate ?? current.sampleRate,
      });
    },
    [edlRef, setResampleTrackTarget],
  );

  const handleApplySetup = useCallback(
    (trackId: string) => {
      const setup = trackSetupFromSettings(dashboardSettingsRef.current);
      applyEdit("Apply setup", (state) =>
        applyTrackSetup(state, trackId, setup),
      );
    },
    [applyEdit, dashboardSettingsRef],
  );

  const applyPitchSpeed = (values: ClipPitchSpeedSettings) => {
    const target = pitchSpeedTarget;
    if (!target) return;
    setPitchSpeedTarget(null);
    applyEdit("Pitch and speed", (state) =>
      applyPitchAndSpeed(state, target.clipIds, values),
    );
  };

  const commitResampleTrack = (sampleRate: number) => {
    if (!resampleTrackTarget) return;
    const trackId = resampleTrackTarget.trackId;
    setResampleTrackTarget(null);
    applyEdit("Resample track", (state) =>
      setTrackSampleRate(state, trackId, sampleRate),
    );
  };

  return {
    syncEpisodeStatusForEdl,
    runCommand,
    applyEdit,
    handleSelectClips,
    handleSelectionChange,
    clearTimeSelection,
    handleRenameTrack,
    handleDuplicateTrack,
    handleDeleteTrack,
    handleTrackFormat,
    handleTrackRate,
    handleResampleTrack,
    handleApplySetup,
    applyPitchSpeed,
    commitResampleTrack,
  };
}
