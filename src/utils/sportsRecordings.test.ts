// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./simpleToast", () => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

import { buildTrackProxyStreamUrl } from "../lib/mpvProtocol";
import {
  __resetSportsRecordingStoreForTests,
  useSportsRecordingStore,
} from "../store/sportsRecordingStore";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "./mediaKind";
import { handleSportsRecordingEvent } from "./sportsRecording";
import {
  buildRecordingTrack,
  deleteSavedSportsRecording,
  getSportsRecordingSettings,
  isSportsRecordingTrack,
  listSavedSportsRecordings,
  normalizeSavedRecording,
  setSportsRecordingsDirectory,
  SportsRecordingsError,
} from "./sportsRecordings";
import { isSportsTrack } from "./sportsRoot";

function rawSaved(overrides: Record<string, unknown> = {}) {
  return {
    path: "D:\\Videos\\DrPlay Recordings\\2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts",
    fileName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts",
    displayName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang",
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
    durationMs: 5_400_000,
    sizeBytes: 4 * 1024 * 1024 * 1024,
    incomplete: false,
    ...overrides,
  };
}

function rawList(overrides: Record<string, unknown> = {}) {
  return {
    recordings: [rawSaved()],
    totalSizeBytes: 4 * 1024 * 1024 * 1024,
    directory: "D:\\Videos\\DrPlay Recordings",
    freeBytes: 120 * 1024 * 1024 * 1024,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetSportsRecordingStoreForTests();
});

describe("saved sports recordings normalization and commands", () => {
  it("normalizes saved recording metadata and rejects malformed entries", () => {
    const item = normalizeSavedRecording(rawSaved());
    expect(item).toMatchObject({
      fileName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts",
      matchName: "Man Utd vs Arsenal",
      homeTeam: "Man Utd",
      awayTeam: "Arsenal",
      scoreHome: 2,
      scoreAway: 1,
      language: "vi",
      durationMs: 5_400_000,
      incomplete: false,
    });
    expect(
      normalizeSavedRecording(
        rawSaved({
          homeTeam: null,
          awayTeam: null,
          leagueName: null,
          scoreHome: null,
          scoreAway: null,
          language: null,
          date: null,
          year: null,
        }),
      ),
    ).toMatchObject({ homeTeam: null, language: null, year: null });
    expect(normalizeSavedRecording(rawSaved({ path: "" }))).toBeNull();
    expect(normalizeSavedRecording(rawSaved({ sizeBytes: -1 }))).toBeNull();
    expect(normalizeSavedRecording(rawSaved({ incomplete: "yes" }))).toBeNull();
  });

  it("lists saved recordings and normalizes the summary", async () => {
    invokeMock.mockResolvedValueOnce(rawList());
    const result = await listSavedSportsRecordings();
    expect(invokeMock).toHaveBeenCalledWith("sports_recordings_saved_list", {});
    expect(result.recordings).toHaveLength(1);
    expect(result.totalSizeBytes).toBe(4 * 1024 * 1024 * 1024);
    expect(result.freeBytes).toBe(120 * 1024 * 1024 * 1024);
    expect(result.directory).toBe("D:\\Videos\\DrPlay Recordings");
  });

  it("reads and updates the recordings directory and bumps saved revision", async () => {
    invokeMock.mockResolvedValueOnce({
      recordingsDir: "D:\\Videos\\DrPlay Recordings",
      freeBytes: 1234,
    });
    const settings = await getSportsRecordingSettings();
    expect(invokeMock).toHaveBeenCalledWith(
      "sports_recordings_get_settings",
      {},
    );
    expect(settings).toEqual({
      recordingsDir: "D:\\Videos\\DrPlay Recordings",
      freeBytes: 1234,
    });

    const before = useSportsRecordingStore.getState().savedRevision;
    invokeMock.mockResolvedValueOnce({
      recordingsDir: "E:\\Recordings",
      freeBytes: 777,
    });
    const updated = await setSportsRecordingsDirectory("E:\\Recordings");
    expect(invokeMock).toHaveBeenLastCalledWith(
      "sports_recordings_set_directory",
      { directory: "E:\\Recordings" },
    );
    expect(updated.recordingsDir).toBe("E:\\Recordings");
    expect(useSportsRecordingStore.getState().savedRevision).toBe(before + 1);
  });

  it("deletes a saved recording through the backend and bumps revision", async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    const before = useSportsRecordingStore.getState().savedRevision;
    await deleteSavedSportsRecording("D:\\Rec\\a.ts");
    expect(invokeMock).toHaveBeenCalledWith("sports_recordings_saved_delete", {
      path: "D:\\Rec\\a.ts",
    });
    expect(useSportsRecordingStore.getState().savedRevision).toBe(before + 1);
  });

  it("classifies command failures and parse failures", async () => {
    invokeMock.mockRejectedValueOnce("io [recordings] denied");
    await expect(listSavedSportsRecordings()).rejects.toMatchObject({
      name: "SportsRecordingsError",
      kind: "command",
    });
    invokeMock.mockResolvedValueOnce({ recordings: "bad" });
    await expect(listSavedSportsRecordings()).rejects.toBeInstanceOf(
      SportsRecordingsError,
    );
  });
});

describe("saved sports recording playback track", () => {
  it("builds a normal local VOD track with seek enabled and records Recent", () => {
    const saved = normalizeSavedRecording(rawSaved());
    if (saved === null) throw new Error("fixture invalid");
    const track = buildRecordingTrack(saved);

    expect(isSportsRecordingTrack(track)).toBe(true);
    // Live sports UI/recovery hides seek; a saved recording must not be live.
    expect(isSportsTrack(track)).toBe(false);
    expect(track.streamUrl).toBe(saved.path);
    expect(track.title).toBe("Man Utd vs Arsenal");
    expect(track.originalName?.endsWith(".ts")).toBe(true);
    expect(classifyMediaKind(track.originalName ?? track.title)).toBe(
      MEDIA_KIND_VIDEO,
    );
    expect(buildTrackProxyStreamUrl(track, 45678, "cap-1")).toBe(saved.path);
  });

  it("keeps incomplete .part recordings playable as video tracks", () => {
    const saved = normalizeSavedRecording(
      rawSaved({
        path: "D:\\Rec\\2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts.part",
        fileName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts.part",
        incomplete: true,
      }),
    );
    if (saved === null) throw new Error("fixture invalid");
    const track = buildRecordingTrack(saved);
    expect(track.originalName?.endsWith(".ts")).toBe(true);
    expect(track.sportsRecording?.incomplete).toBe(true);
    expect(track.streamUrl.endsWith(".ts.part")).toBe(true);
    expect(classifyMediaKind(track.originalName ?? "")).toBe(MEDIA_KIND_VIDEO);
  });

  it("bumps savedRevision when a recording stops or fails so the list refreshes", () => {
    const startRevision = useSportsRecordingStore.getState().savedRevision;
    handleSportsRecordingEvent({
      kind: "stopped",
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      path: "D:\\Rec\\a.ts",
      size: 10,
      reason: "stopRequested",
      elapsedMs: 1000,
    });
    expect(useSportsRecordingStore.getState().savedRevision).toBe(
      startRevision + 1,
    );
    handleSportsRecordingEvent({
      kind: "failed",
      recordingId: "rec_2",
      matchId: "m2",
      matchName: "A vs B",
      code: "http_status",
      detail: "failed",
      size: 10,
      elapsedMs: 1000,
    });
    expect(useSportsRecordingStore.getState().savedRevision).toBe(
      startRevision + 2,
    );
  });
});
