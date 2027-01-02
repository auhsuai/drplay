// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast:
    vi.fn<(message: string, options?: { actions?: unknown[] }) => void>(),
}));
const handlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);
const unlistenMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: listenMock.mockImplementation(
    (event: string, handler: (payload: { payload: unknown }) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(unlistenMock);
    },
  ),
}));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../utils/simpleToast", () => toastMocks);
vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: Record<string, unknown>) =>
      options === undefined ? key : `${key}:${JSON.stringify(options)}`,
  },
}));

import { useSportsRecordingStore } from "../store/sportsRecordingStore";
import { useSportsScheduleStore } from "../store/sportsScheduleStore";
import { usePlayerStore } from "../store/playerStore";
import { SPORTS_RECORDING_EVENT } from "../utils/sportsRecording";
import { SPORTS_RECORDING_SCHEDULE_EVENT } from "../utils/sportsSchedule";
import { useSportsRecordingBridge } from "./useSportsRecordingBridge";

function eventHandler(): (event: { payload: unknown }) => void {
  const handler = handlers.get(SPORTS_RECORDING_EVENT);
  if (handler === undefined) throw new Error("missing recording event handler");
  return handler;
}

function rawRecording(overrides: Record<string, unknown> = {}) {
  return {
    recordingId: "rec_1",
    matchId: "m1",
    matchName: "Man Utd vs Arsenal",
    sourceId: "ss_a",
    sourceName: "VN-GaVang",
    language: "vi",
    elapsedMs: 65_000,
    size: 2 * 1024 * 1024,
    status: "recording",
    diskLow: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ =
    {};
  useSportsRecordingStore.setState({ recordings: [] });
  useSportsScheduleStore.setState({ schedules: [] });
  usePlayerStore.setState({ currentTrack: null });
  invokeMock.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

describe("useSportsRecordingBridge", () => {
  it("hydrates active recordings, listens for events, and unlistens on unmount", async () => {
    invokeMock.mockResolvedValueOnce([rawRecording()]);
    const { unmount } = renderHook(() => {
      useSportsRecordingBridge();
    });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("sports_recordings_list", {});
    });
    await waitFor(() => {
      expect(useSportsRecordingStore.getState().recordings).toHaveLength(1);
    });
    expect(listenMock).toHaveBeenCalledWith(
      SPORTS_RECORDING_EVENT,
      expect.any(Function),
    );
    await waitFor(() => {
      expect(handlers.get(SPORTS_RECORDING_EVENT)).toBeDefined();
    });
    const handler = eventHandler();
    act(() => {
      handler({
        payload: {
          kind: "progress",
          recordings: [
            rawRecording({ elapsedMs: 130_000, size: 4 * 1024 * 1024 }),
          ],
        },
      });
    });
    expect(useSportsRecordingStore.getState().recordings[0]).toMatchObject({
      elapsedMs: 130_000,
      size: 4 * 1024 * 1024,
    });
    unmount();
    await waitFor(() => {
      expect(unlistenMock).toHaveBeenCalled();
    });
    act(() => {
      handler({
        payload: {
          kind: "progress",
          recordings: [rawRecording({ elapsedMs: 999_000 })],
        },
      });
    });
    expect(useSportsRecordingStore.getState().recordings[0]?.elapsedMs).toBe(
      130_000,
    );
  });

  it("keeps recording across player track changes and shows event toasts", async () => {
    invokeMock.mockResolvedValueOnce([rawRecording()]);
    renderHook(() => {
      useSportsRecordingBridge();
    });
    await waitFor(() => {
      expect(handlers.get(SPORTS_RECORDING_EVENT)).toBeDefined();
    });
    const handler = eventHandler();
    act(() => {
      usePlayerStore.setState({
        currentTrack: {
          id: "video-other",
          title: "Another video",
          artist: "artist",
          streamUrl: "http://127.0.0.1/other.mp4",
        },
      });
    });
    act(() => {
      handler({
        payload: {
          kind: "switched",
          recordingId: "rec_1",
          matchId: "m1",
          matchName: "Man Utd vs Arsenal",
          fromSourceName: "VN A",
          toSourceName: "VN B",
          sourceId: "ss_b",
          language: "vi",
          elapsedMs: 70_000,
          size: 2 * 1024 * 1024,
        },
      });
    });
    expect(useSportsRecordingStore.getState().recordings).toHaveLength(1);
    expect(useSportsRecordingStore.getState().recordings[0]?.sourceName).toBe(
      "VN B",
    );
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.recording.switched"),
    );
    act(() => {
      handler({
        payload: {
          kind: "stopped",
          recordingId: "rec_1",
          matchId: "m1",
          matchName: "Man Utd vs Arsenal",
          path: "C:/recordings/match.ts",
          size: 2 * 1024 * 1024,
          reason: "stopRequested",
          elapsedMs: 70_000,
        },
      });
    });
    expect(useSportsRecordingStore.getState().recordings).toEqual([]);
    const stoppedCall = toastMocks.showSuccessToast.mock.calls[0];
    expect(stoppedCall?.[0]).toContain("sports.recording.stopped");
    expect(stoppedCall?.[1]?.actions?.length).toBeGreaterThan(0);
  });

  it("does nothing outside the Tauri runtime", async () => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
    renderHook(() => {
      useSportsRecordingBridge();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(invokeMock).not.toHaveBeenCalled();
    expect(listenMock).not.toHaveBeenCalled();
  });

  it("hydrates schedules and handles schedule events with toasts", async () => {
    const schedule = {
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      kickoffUtc: "2027-01-02T19:30:00Z",
      kickoffEpoch: 1_799_000_000,
      status: "scheduled",
      createdAtEpoch: 1_798_000_000,
      updatedAtEpoch: 1_798_000_000,
    };
    invokeMock.mockImplementation((command: string) =>
      Promise.resolve(
        command === "sports_recording_schedules_list" ? [schedule] : [],
      ),
    );
    renderHook(() => {
      useSportsRecordingBridge();
    });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "sports_recording_schedules_list",
        {},
      );
    });
    await waitFor(() => {
      expect(useSportsScheduleStore.getState().schedules).toHaveLength(1);
    });
    await waitFor(() => {
      expect(handlers.get(SPORTS_RECORDING_SCHEDULE_EVENT)).toBeDefined();
    });
    const handler = handlers.get(SPORTS_RECORDING_SCHEDULE_EVENT);
    if (handler === undefined) throw new Error("missing schedule handler");
    act(() => {
      handler({
        payload: {
          kind: "started",
          schedule: { ...schedule, status: "recording", recordingId: "rec_1" },
          recordingId: "rec_1",
        },
      });
    });
    expect(useSportsScheduleStore.getState().schedules[0]?.status).toBe(
      "recording",
    );
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.schedule.started"),
    );
    act(() => {
      handler({ payload: { kind: "nonsense" } });
    });
  });

  it("ignores malformed event payloads without throwing", async () => {
    renderHook(() => {
      useSportsRecordingBridge();
    });
    await waitFor(() => {
      expect(handlers.get(SPORTS_RECORDING_EVENT)).toBeDefined();
    });
    const handler = eventHandler();
    expect(() => {
      act(() => {
        handler({ payload: { kind: "nonsense" } });
      });
    }).not.toThrow();
    expect(useSportsRecordingStore.getState().recordings).toEqual([]);
  });
});
