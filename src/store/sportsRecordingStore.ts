import { create } from "zustand";

export type SportsRecordingStatus = "recording" | "stopping";
export type SportsRecordingLanguage = "vi" | "en" | null;

/** Active recording snapshot mirrored from the Rust recording manager. */
export interface SportsRecordingInfo {
  recordingId: string;
  matchId: string;
  matchName: string;
  sourceId: string;
  sourceName: string;
  language: SportsRecordingLanguage;
  elapsedMs: number;
  size: number;
  status: SportsRecordingStatus;
  diskLow: boolean;
}

interface SportsRecordingState {
  recordings: SportsRecordingInfo[];
  /** Bumped when saved recordings can change (stop/fail/delete/dir change). */
  savedRevision: number;
  setRecordings: (recordings: SportsRecordingInfo[]) => void;
  upsertRecording: (recording: SportsRecordingInfo) => void;
  updateRecording: (
    recordingId: string,
    patch: Partial<SportsRecordingInfo>,
  ) => void;
  removeRecording: (recordingId: string) => void;
  bumpSavedRevision: () => void;
}

/**
 * Global sports recording state. Kept outside components/tabs so starting a
 * recording survives unmount/navigation/track changes; Rust owns the actual
 * recording task.
 */
export const useSportsRecordingStore = create<SportsRecordingState>((set) => ({
  recordings: [],
  savedRevision: 0,
  setRecordings: (recordings) => {
    set({ recordings });
  },
  upsertRecording: (recording) => {
    set((state) => {
      const index = state.recordings.findIndex(
        (item) => item.recordingId === recording.recordingId,
      );
      if (index === -1) {
        return { recordings: [...state.recordings, recording] };
      }
      const next = state.recordings.slice();
      next[index] = recording;
      return { recordings: next };
    });
  },
  updateRecording: (recordingId, patch) => {
    set((state) => {
      const index = state.recordings.findIndex(
        (item) => item.recordingId === recordingId,
      );
      if (index === -1) return state;
      const next = state.recordings.slice();
      const current = next[index];
      if (current === undefined) return state;
      next[index] = { ...current, ...patch };
      return { recordings: next };
    });
  },
  removeRecording: (recordingId) => {
    set((state) => ({
      recordings: state.recordings.filter(
        (item) => item.recordingId !== recordingId,
      ),
    }));
  },
  bumpSavedRevision: () => {
    set((state) => ({ savedRevision: state.savedRevision + 1 }));
  },
}));

export function activeRecordingForMatch(
  recordings: readonly SportsRecordingInfo[],
  matchId: string,
): SportsRecordingInfo | undefined {
  return recordings.find((item) => item.matchId === matchId);
}

export function __resetSportsRecordingStoreForTests(): void {
  useSportsRecordingStore.setState({ recordings: [], savedRevision: 0 });
}
