import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast:
    vi.fn<(message: string, options?: { actions?: unknown[] }) => void>(),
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
  SPORTS_RECORDING_EVENT,
  formatRecordingElapsed,
  formatRecordingSize,
  handleSportsRecordingEvent,
  listSportsRecordings,
  normalizeSportsRecordingEvent,
  normalizeSportsRecordingInfo,
  startSportsRecording,
  stopSportsRecording,
  stopSportsRecordingWithFeedback,
} from "./sportsRecording";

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

function info(overrides: Record<string, unknown> = {}) {
  const value = normalizeSportsRecordingInfo(rawRecording(overrides));
  if (value === null) throw new Error("invalid recording fixture");
  return value;
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetSportsRecordingStoreForTests();
});

describe("sportsRecording formatting", () => {
  it("formats elapsed from milliseconds and size via formatBytes", () => {
    expect(formatRecordingElapsed(0)).toBe("0:00");
    expect(formatRecordingElapsed(65_000)).toBe("1:05");
    expect(formatRecordingElapsed(3_725_000)).toBe("1:02:05");
    expect(formatRecordingElapsed(-5)).toBe("0:00");
    expect(formatRecordingSize(0)).toBe("0 B");
    expect(formatRecordingSize(2 * 1024 * 1024)).toBe("2 MB");
  });
});

describe("sportsRecording normalization", () => {
  it("normalizes recording info and rejects malformed payloads", () => {
    expect(normalizeSportsRecordingInfo(rawRecording())).toEqual({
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
    });
    expect(
      normalizeSportsRecordingInfo(
        rawRecording({ language: null, diskLow: true }),
      ),
    ).toMatchObject({ language: null, diskLow: true });
    expect(
      normalizeSportsRecordingInfo(rawRecording({ recordingId: "" })),
    ).toBeNull();
    expect(normalizeSportsRecordingInfo(rawRecording({ size: -1 }))).toBeNull();
    expect(
      normalizeSportsRecordingInfo(rawRecording({ status: "weird" })),
    ).toBeNull();
  });

  it("normalizes every event kind without upstream URL fields", () => {
    expect(
      normalizeSportsRecordingEvent({
        kind: "progress",
        recordings: [rawRecording()],
      }),
    ).toMatchObject({ kind: "progress" });
    expect(
      normalizeSportsRecordingEvent({
        kind: "started",
        recording: rawRecording(),
      }),
    ).toMatchObject({ kind: "started" });
    expect(
      normalizeSportsRecordingEvent({
        kind: "switched",
        recordingId: "rec_1",
        matchId: "m1",
        matchName: "Man Utd vs Arsenal",
        fromSourceName: "VN A",
        toSourceName: "VN B",
        sourceId: "ss_b",
        language: "vi",
        elapsedMs: 1000,
        size: 2048,
      }),
    ).toMatchObject({ kind: "switched", toSourceName: "VN B" });
    expect(
      normalizeSportsRecordingEvent({
        kind: "diskLow",
        recordingId: "rec_1",
        matchId: "m1",
        matchName: "Man Utd vs Arsenal",
        freeBytes: 1024,
        size: 2048,
        stopping: false,
      }),
    ).toMatchObject({ kind: "diskLow", freeBytes: 1024 });
    expect(
      normalizeSportsRecordingEvent({
        kind: "stopped",
        recordingId: "rec_1",
        matchId: "m1",
        matchName: "Man Utd vs Arsenal",
        path: "C:/recordings/match.ts",
        size: 2048,
        reason: "stopRequested",
        elapsedMs: 5000,
      }),
    ).toMatchObject({ kind: "stopped", reason: "stopRequested" });
    expect(
      normalizeSportsRecordingEvent({
        kind: "failed",
        recordingId: "rec_1",
        matchId: "m1",
        matchName: "Man Utd vs Arsenal",
        code: "http_status",
        detail: "playlist request returned HTTP 403",
        size: 2048,
        elapsedMs: 5000,
      }),
    ).toMatchObject({ kind: "failed", code: "http_status" });
    expect(normalizeSportsRecordingEvent({ kind: "unknown" })).toBeNull();
    expect(normalizeSportsRecordingEvent(null)).toBeNull();
    expect(SPORTS_RECORDING_EVENT).toBe("sports-recording-event");
  });
});

describe("sportsRecording API", () => {
  it("starts a recording, updates the store, and sends camelCase args", async () => {
    invokeMock.mockResolvedValueOnce(rawRecording());
    const info = await startSportsRecording({
      matchId: " m1 ",
      sourceId: "ss_a",
      matchName: "Man Utd vs Arsenal",
    });
    expect(invokeMock).toHaveBeenCalledWith("sports_recording_start", {
      matchId: "m1",
      sourceId: "ss_a",
      matchName: "Man Utd vs Arsenal",
    });
    expect(info.recordingId).toBe("rec_1");
    expect(useSportsRecordingStore.getState().recordings).toHaveLength(1);
  });

  it("starts with best source when sourceId is omitted", async () => {
    invokeMock.mockResolvedValueOnce(rawRecording());
    await startSportsRecording({ matchId: "m1", matchName: "Match" });
    expect(invokeMock).toHaveBeenCalledWith("sports_recording_start", {
      matchId: "m1",
      matchName: "Match",
    });
  });

  it("stops a recording and marks it stopping", async () => {
    useSportsRecordingStore.setState({ recordings: [info()] });
    invokeMock.mockResolvedValueOnce(undefined);
    await stopSportsRecording("rec_1");
    expect(invokeMock).toHaveBeenCalledWith("sports_recording_stop", {
      recordingId: "rec_1",
    });
    expect(useSportsRecordingStore.getState().recordings[0]?.status).toBe(
      "stopping",
    );
  });

  it("lists active recordings and hydrates the store", async () => {
    invokeMock.mockResolvedValueOnce([
      rawRecording(),
      rawRecording({ recordingId: "rec_2", matchId: "m2" }),
    ]);
    const list = await listSportsRecordings();
    expect(invokeMock).toHaveBeenCalledWith("sports_recordings_list", {});
    expect(list).toHaveLength(2);
    expect(useSportsRecordingStore.getState().recordings).toHaveLength(2);
  });

  it("classifies command failures and timeout without leaking raw errors", async () => {
    invokeMock.mockRejectedValueOnce(new Error("network secret https://x"));
    await expect(stopSportsRecording("rec_1")).rejects.toMatchObject({
      kind: "command",
      message: "sports_recording_stop failed (command)",
    });
    vi.useFakeTimers();
    try {
      invokeMock.mockReturnValueOnce(new Promise(() => undefined));
      const pending = stopSportsRecording("rec_1").catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await pending;
      expect(error).toMatchObject({ kind: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stopSportsRecordingWithFeedback surfaces a localized error toast", async () => {
    invokeMock.mockRejectedValueOnce(new Error("boom"));
    const ok = await stopSportsRecordingWithFeedback("rec_1");
    expect(ok).toBe(false);
    expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
      "sports.recording.stop_failed",
    );
  });
});

describe("sportsRecording event handling", () => {
  it("progress replaces active recordings; switched updates source and toasts", () => {
    useSportsRecordingStore.getState().setRecordings([info()]);
    handleSportsRecordingEvent({
      kind: "progress",
      recordings: [info({ elapsedMs: 125_000, size: 4096 })],
    });
    expect(useSportsRecordingStore.getState().recordings[0]).toMatchObject({
      elapsedMs: 125_000,
      size: 4096,
    });
    handleSportsRecordingEvent({
      kind: "switched",
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      fromSourceName: "VN A",
      toSourceName: "VN B",
      sourceId: "ss_b",
      language: "vi",
      elapsedMs: 130_000,
      size: 8192,
    });
    expect(useSportsRecordingStore.getState().recordings[0]).toMatchObject({
      sourceId: "ss_b",
      sourceName: "VN B",
      size: 8192,
    });
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.recording.switched"),
    );
  });

  it("diskLow sets warning flag and shows stopping/non-stopping toast", () => {
    useSportsRecordingStore.getState().setRecordings([info()]);
    handleSportsRecordingEvent({
      kind: "diskLow",
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      freeBytes: 1024,
      size: 2048,
      stopping: false,
    });
    expect(useSportsRecordingStore.getState().recordings[0]?.diskLow).toBe(
      true,
    );
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.recording.disk_low"),
    );
    handleSportsRecordingEvent({
      kind: "diskLow",
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      freeBytes: 128,
      size: 2048,
      stopping: true,
    });
    expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.recording.disk_stopping"),
    );
  });

  it("stopped/failed remove the recording and show success/error toasts", () => {
    useSportsRecordingStore
      .getState()
      .setRecordings([info(), info({ recordingId: "rec_2", matchId: "m2" })]);
    handleSportsRecordingEvent({
      kind: "stopped",
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      path: "C:/recordings/match.ts",
      size: 2 * 1024 * 1024,
      reason: "stopRequested",
      elapsedMs: 65_000,
    });
    expect(
      useSportsRecordingStore.getState().recordings.map((r) => r.recordingId),
    ).toEqual(["rec_2"]);
    const stoppedCall = toastMocks.showSuccessToast.mock.calls[0];
    expect(stoppedCall?.[0]).toContain("sports.recording.stopped");
    expect(stoppedCall?.[1]?.actions?.length).toBeGreaterThan(0);
    handleSportsRecordingEvent({
      kind: "failed",
      recordingId: "rec_2",
      matchId: "m2",
      matchName: "Other",
      code: "http_status",
      detail: "playlist request returned HTTP 403",
      size: 100,
      elapsedMs: 1000,
    });
    expect(useSportsRecordingStore.getState().recordings).toEqual([]);
    expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.recording.failed"),
    );
  });
});
