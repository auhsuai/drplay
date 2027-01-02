// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./simpleToast", () => toastMocks);
vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: Record<string, unknown>) =>
      options === undefined ? key : `${key}:${JSON.stringify(options)}`,
  },
}));

import {
  __resetSportsRecordingStoreForTests,
  useSportsRecordingStore,
} from "../store/sportsRecordingStore";
import {
  handleSportsRecordingEvent,
  stopSportsRecordingWithFeedback,
  undoSportsRecordingStop,
} from "./sportsRecording";
import {
  SPORTS_PLAY_TRACK_EVENT,
  type SportsPlayTrackDetail,
} from "./sportsPlayTrack";

function info(overrides: Record<string, unknown> = {}) {
  return {
    recordingId: "rec_1",
    matchId: "m1",
    matchName: "Man Utd vs Arsenal",
    sourceId: "ss_a",
    sourceName: "VN-GaVang",
    language: "vi" as const,
    elapsedMs: 65_000,
    size: 2 * 1024 * 1024,
    status: "recording" as const,
    diskLow: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetSportsRecordingStoreForTests();
});

describe("sports recording undo stop", () => {
  it("stops with a real Undo toast action that calls the undo command", async () => {
    useSportsRecordingStore.setState({ recordings: [info()] });
    invokeMock.mockResolvedValue(undefined);
    const ok = await stopSportsRecordingWithFeedback("rec_1");
    expect(ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("sports_recording_stop", {
      recordingId: "rec_1",
    });
    expect(useSportsRecordingStore.getState().recordings[0]?.status).toBe(
      "stopping",
    );
    const call = toastMocks.showInfoToast.mock.calls[0];
    expect(call?.[0]).toContain("sports.recording.stop_undo");
    const actions =
      (call?.[1] as { actions?: { label: string; onClick: () => void }[] })
        .actions ?? [];
    expect(actions).toHaveLength(1);
    expect(actions[0]?.label).toBe("sports.recording.undo");

    invokeMock.mockResolvedValueOnce(undefined);
    actions[0]?.onClick();
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("sports_recording_undo_stop", {
        recordingId: "rec_1",
      });
    });
    await vi.waitFor(() => {
      expect(useSportsRecordingStore.getState().recordings[0]?.status).toBe(
        "recording",
      );
    });
  });

  it("undoSportsRecordingStop marks the recording live again", async () => {
    useSportsRecordingStore.setState({
      recordings: [info({ status: "stopping" })],
    });
    invokeMock.mockResolvedValueOnce(undefined);
    await undoSportsRecordingStop("rec_1");
    expect(useSportsRecordingStore.getState().recordings[0]?.status).toBe(
      "recording",
    );
  });

  it("stopped event offers Watch now and Open folder actions", async () => {
    useSportsRecordingStore.setState({ recordings: [info()] });
    handleSportsRecordingEvent({
      kind: "stopped",
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      path: "C:/recordings/match.ts",
      size: 2048,
      reason: "stopRequested",
      elapsedMs: 65_000,
    });
    expect(useSportsRecordingStore.getState().recordings).toEqual([]);
    const call = toastMocks.showSuccessToast.mock.calls[0];
    expect(call?.[0]).toContain("sports.recording.stopped");
    const actions =
      (call?.[1] as { actions?: { label: string; onClick: () => void }[] })
        .actions ?? [];
    expect(actions.map((action) => action.label)).toEqual([
      "sports.recording.watch_now",
      "sports.recording.open_folder",
    ]);

    const events: SportsPlayTrackDetail[] = [];
    const listener = (event: Event) => {
      events.push((event as CustomEvent<SportsPlayTrackDetail>).detail);
    };
    window.addEventListener(SPORTS_PLAY_TRACK_EVENT, listener);
    try {
      invokeMock.mockImplementation((command: string) => {
        if (command === "sports_recordings_saved_list") {
          return Promise.resolve({
            recordings: [
              {
                path: "C:/recordings/match.ts",
                fileName: "match.ts",
                displayName: "Man Utd vs Arsenal",
                matchName: "Man Utd vs Arsenal",
                homeTeam: "Man Utd",
                awayTeam: "Arsenal",
                leagueName: "Premier League",
                scoreHome: 2,
                scoreAway: 1,
                sourceName: "VN-GaVang",
                language: "vi",
                date: "2027-01-02",
                year: 2027,
                durationMs: 65_000,
                sizeBytes: 2048,
                incomplete: false,
              },
            ],
            totalSizeBytes: 2048,
            directory: "C:/recordings",
            freeBytes: 1000,
          });
        }
        return Promise.resolve(undefined);
      });
      actions[0]?.onClick();
      await vi.waitFor(() => {
        expect(events).toHaveLength(1);
      });
      expect(events[0]?.track).toMatchObject({
        streamUrl: "C:/recordings/match.ts",
        title: "Man Utd vs Arsenal",
      });
      expect(events[0]?.track.sports).toBeUndefined();

      actions[1]?.onClick();
      await vi.waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          "sports_recordings_open_folder",
          {},
        );
      });
    } finally {
      window.removeEventListener(SPORTS_PLAY_TRACK_EVENT, listener);
    }
  });

  it("disk-full stopped event reports a clear error toast with the saved actions", () => {
    useSportsRecordingStore.setState({ recordings: [info()] });
    handleSportsRecordingEvent({
      kind: "stopped",
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      path: "C:/recordings/match.ts",
      size: 2048,
      reason: "diskSpaceLow",
      elapsedMs: 65_000,
    });
    const call = toastMocks.showErrorToast.mock.calls[0];
    expect(call?.[0]).toContain("sports.recording.disk_full_stopped");
    const options = call?.[1] as { actions?: unknown[] } | undefined;
    expect(options?.actions).toHaveLength(2);
  });
});
