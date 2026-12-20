// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePeaks, buildPeaks } from "../../audioEditor/peaks";
import {
  loadDashboardSettings,
  saveDashboardSettings,
} from "../../audioEditor/settings";
import { saveEpisodeCache } from "../../audioEditor/episodeScan";
import { showSuccessToast } from "../../utils/simpleToast";

const invokeMock = vi.fn();
const exportArtifactToDriveMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));
vi.mock("../../audioEditor/exportFlow", () => ({
  exportArtifactToDrive: (...args: unknown[]) =>
    exportArtifactToDriveMock(...args) as Promise<unknown>,
}));
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));
// The dashboard now validates stored folder ids through Drive on open.
vi.mock("../../utils/apiClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/apiClient")>();
  return {
    ...actual,
    fetchWithAuth: vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: {} }), { status: 404 }),
      ),
  };
});
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../../utils/tokenRefresh", () => ({
  getValidToken: vi.fn().mockResolvedValue("test-token"),
}));
vi.mock("../../audioEditor/episodeScan", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../audioEditor/episodeScan")>();
  return {
    ...actual,
    scanEpisodes: vi.fn(
      (input: { sourceFolderId: string; dubFolderId: string }) => {
        const cached = actual.loadEpisodeCache(
          input.sourceFolderId,
          input.dubFolderId,
        );
        if (!cached) return Promise.reject(new Error("no cache"));
        return Promise.resolve(cached);
      },
    ),
  };
});

import { AudioEditorScreen } from "./AudioEditorScreen";
import {
  getEpisodeStatus,
  resetEpisodeStatusStoreForTests,
} from "../../audioEditor/episodeStatus";

function base64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function peaksResponse(
  levelFrames: number,
  startFrame: number,
  endFrame: number,
) {
  const alignedStart = Math.floor(startFrame / levelFrames) * levelFrames;
  const alignedEnd =
    Math.ceil(Math.max(endFrame, alignedStart + levelFrames) / levelFrames) *
    levelFrames;
  const bucketCount = Math.max(1, (alignedEnd - alignedStart) / levelFrames);
  const empty = buildPeaks(new Float32Array(levelFrames), levelFrames, 48000);
  const base = empty.channels[0]?.[0] ?? { min: 0, max: 0, rms: 0 };
  const channel = Array.from({ length: bucketCount }, () => ({ ...base }));
  return {
    sampleRate: 48000,
    levelFrames,
    startFrame: alignedStart,
    dataBase64: base64(
      encodePeaks({
        sampleRate: 48000,
        framesPerBucket: levelFrames,
        bucketCount,
        channels: [channel],
      }),
    ),
    ready: Array.from({ length: bucketCount }, () => true),
  };
}

function engineState(positionFrame: number, playing: boolean) {
  return {
    playing,
    positionFrame,
    underrunCount: 0,
    deviceSampleRate: 48000,
    deviceChannels: 2,
    errorCount: 0,
    configured: true,
  };
}

function installRuler(width = 990): HTMLElement {
  const ruler = screen.getByTestId("editor-ruler");
  ruler.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width,
    height: 28,
    right: width,
    bottom: 28,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
  return ruler;
}

async function openCachedEpisode(): Promise<void> {
  render(<AudioEditorScreen token="test-token" />);
  fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
  const openButton = await screen.findByRole("button", {
    name: "Open episode 271",
  });
  fireEvent.click(openButton);
  await waitFor(() => {
    expect(
      screen.getByTestId("editor-track-source-src-271"),
    ).toBeInTheDocument();
  });
  await waitFor(() => {
    expect(screen.queryByTestId("editor-loading-status")).toBeNull();
  });
}

describe("AudioEditorScreen real episode loading", () => {
  beforeEach(() => {
    localStorage.clear();
    resetEpisodeStatusStoreForTests();
    invokeMock.mockReset();
    exportArtifactToDriveMock.mockReset();
    exportArtifactToDriveMock.mockResolvedValue({
      status: "uploaded",
      fileId: "drive-new",
      name: "ok_271.mp3",
      sizeBytes: 12345,
      md5: "abc123",
    });
    vi.mocked(showSuccessToast).mockClear();
    invokeMock.mockImplementation(
      (cmd: string, args?: Record<string, unknown>) => {
        switch (cmd) {
          case "audio_editor_prepare_source": {
            const meta = args?.meta as { fileId: string };
            return Promise.resolve({
              fileId: meta.fileId,
              path: `C:/tmp/${meta.fileId}`,
              chunkSize: 6 * 1024 * 1024,
              chunkCount: 1,
              doneChunks: [],
              complete: false,
            });
          }
          case "audio_editor_download_chunk":
            return Promise.resolve({
              chunkIndex: args?.chunkIndex ?? 0,
              doneChunks: [args?.chunkIndex ?? 0],
              complete: true,
            });
          case "audio_editor_engine_device_info":
            return Promise.resolve({ sampleRate: 48000, channels: 2 });
          case "audio_editor_open_source": {
            const sourceId = args?.sourceId as string;
            const isDub = sourceId === "dub-271";
            return Promise.resolve({
              sourceId,
              format: isDub ? "mp3" : "flac",
              channels: isDub ? 1 : 2,
              sampleRate: isDub ? 44100 : 48000,
              bitDepth: isDub ? null : 24,
              durationFrames: isDub ? 44100 * 4 : 48000 * 3,
              sizeBytes: isDub ? 1000 : 2000,
              md5: `md5-${sourceId}`,
              seekAnchors: 3,
              peaksCached: false,
            });
          }
          case "audio_editor_engine_configure":
          case "audio_editor_engine_update_tracks":
            return Promise.resolve(engineState(0, false));
          case "audio_editor_engine_play":
            return Promise.resolve(
              engineState(Number(args?.startFrame ?? 0), true),
            );
          case "audio_editor_engine_pause":
            return Promise.resolve(engineState(48000, false));
          case "audio_editor_engine_seek":
            return Promise.resolve(
              engineState(Number(args?.frame ?? 0), false),
            );
          case "audio_editor_engine_state":
            return Promise.resolve(engineState(24000, true));
          case "audio_editor_decode_chunk":
            return Promise.resolve(true);
          case "audio_editor_build_peaks_step":
            return Promise.resolve({
              readyBuckets: 563,
              totalBuckets: 563,
              fullyReady: true,
            });
          case "audio_editor_peaks_range":
            return Promise.resolve(
              peaksResponse(
                Number(args?.levelFrames ?? 256),
                Number(args?.startFrame ?? 0),
                Number(args?.endFrame ?? 0),
              ),
            );
          case "audio_editor_chunk_for_frame":
            return Promise.resolve(0);
          case "audio_editor_set_view_pins":
          case "audio_editor_release_owner":
          case "audio_editor_release_source":
            return Promise.resolve(undefined);
          case "audio_editor_sync_source_refs":
            return Promise.resolve({ missing: [] });
          case "audio_editor_render_export":
            return Promise.resolve({
              path: "C:/cache/exports/export-1.mp3",
              format: "mp3",
              channels: 1,
              sampleRate: 44100,
              bitDepth: null,
              bitrateKbps: 192,
              durationFrames: 176400,
              decodedFrames: 176400,
              peak: 0.5,
              clippedSamples: 0,
              sizeBytes: 12345,
              md5: "abc123",
            });
          case "audio_editor_discard_export":
            return Promise.resolve(undefined);
          case "audio_editor_set_workspace_retention":
          case "audio_editor_enter_workspace":
          case "audio_editor_leave_workspace":
            return Promise.resolve(undefined);
          case "audio_editor_sweep_workspaces":
            return Promise.resolve({ expired: [] });
          case "audio_editor_dispose":
            return Promise.resolve(undefined);
          default:
            return Promise.reject(new Error(`unexpected command ${cmd}`));
        }
      },
    );
    const settings = {
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      episodePattern: "(\\d+)(?!.*\\d)",
    };
    saveDashboardSettings(settings);
    saveEpisodeCache({
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      scannedAt: 1000,
      episodes: [
        {
          episode: 271,
          source: {
            id: "src-271",
            name: "271.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-271",
          },
          dub: {
            id: "dub-271",
            name: "271_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-271",
          },
          issues: [],
        },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    resetEpisodeStatusStoreForTests();
    vi.clearAllMocks();
  });

  it("loads cached dashboard episode into source-top/dub-bottom tracks and drives engine", async () => {
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    const openButton = await screen.findByRole("button", {
      name: "Open episode 271",
    });
    expect(screen.getByTestId("episode-last-scanned")).toBeInTheDocument();
    fireEvent.click(openButton);

    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });
    expect(screen.getByTestId("editor-track-dub-dub-271")).toBeInTheDocument();
    // Source track renders first (top) and dub below.
    const top = screen.getByTestId("editor-track-source-src-271");
    const bottom = screen.getByTestId("editor-track-dub-dub-271");
    expect(
      top.compareDocumentPosition(bottom) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Metadata commands ran for both files and engine was configured.
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_open_source"),
    ).toBe(true);
    const configureCall = invokeMock.mock.calls.find(
      ([cmd]) => cmd === "audio_editor_engine_configure",
    );
    expect(configureCall).toBeTruthy();
    const config = (
      configureCall?.[1] as { config: { tracks: unknown[]; clips: unknown[] } }
    ).config;
    expect(config.tracks).toHaveLength(2);
    expect(config.clips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: "src-271",
          sourceSampleRate: 48000,
          durationFrames: 144000,
        }),
        expect.objectContaining({
          sourceId: "dub-271",
          sourceSampleRate: 44100,
          durationFrames: 192000,
        }),
      ]),
    );
    // Real dub metadata proposes the dashboard export options.
    expect(loadDashboardSettings()).toMatchObject({
      format: "mp3",
      channels: "mono",
      sampleRate: 44100,
      fileExtension: "mp3",
    });

    // Space starts playback from the playhead through the engine.
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_play",
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByTestId("editor-workspace")).toHaveAttribute(
        "data-playing",
        "true",
      );
    });
    const playCall = invokeMock.mock.calls.find(
      ([cmd]) => cmd === "audio_editor_engine_play",
    );
    expect(playCall?.[1]).toEqual({ startFrame: 0, endFrame: 192000 });

    // Ctrl+Shift+P opens Pitch and Speed (phase 6 stub): must never play.
    fireEvent.keyDown(window, { key: " " }); // stop first
    await waitFor(() => {
      expect(screen.getByTestId("editor-workspace")).toHaveAttribute(
        "data-playing",
        "false",
      );
    });
    const playCallsBefore = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_play",
    ).length;
    fireEvent.keyDown(window, {
      key: "P",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(
      invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_engine_play",
      ).length,
    ).toBe(playCallsBefore);

    // Drag a selection; Space plays that selection range instead of playhead.
    const lanes = screen.getByTestId("editor-lanes");
    lanes.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 990,
      height: 192,
      right: 990,
      bottom: 192,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    HTMLElement.prototype.setPointerCapture = vi.fn();
    HTMLElement.prototype.releasePointerCapture = vi.fn();
    // Phase 3: the clip header selects/moves a clip, so the range selection
    // drag starts inside the waveform body (below the 18px header strip).
    fireEvent.pointerDown(lanes, {
      button: 0,
      pointerId: 1,
      clientX: 60,
      clientY: 60,
    });
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 180, clientY: 60 });
    fireEvent.pointerUp(lanes, { pointerId: 1, clientX: 180, clientY: 60 });
    // framesPerPixel = 600 at 80 px/s; x=60 -> 36000, x=180 -> 108000.
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      const calls = invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_engine_play",
      );
      expect(calls.length).toBeGreaterThan(playCallsBefore);
    });
    const selectionPlay = invokeMock.mock.calls
      .filter(([cmd]) => cmd === "audio_editor_engine_play")
      .pop();
    expect(selectionPlay?.[1]).toEqual({
      startFrame: 36000,
      endFrame: 108000,
    });
  });

  it("applies the dashboard mismatch mode once on load without touching source formats", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      mismatchHandling: "matchSource",
    });
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    const openButton = await screen.findByRole("button", {
      name: "Open episode 271",
    });
    fireEvent.click(openButton);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    const configureCall = invokeMock.mock.calls.find(
      ([cmd]) => cmd === "audio_editor_engine_configure",
    );
    const config = (
      configureCall?.[1] as {
        config: {
          tracks: { id: string; channels: number }[];
          clips: { sourceId: string; sourceSampleRate: number }[];
        };
      }
    ).config;
    const sourceTrack = config.tracks.find((t) => t.id === "source-src-271");
    const dubTrack = config.tracks.find((t) => t.id === "dub-dub-271");
    expect(sourceTrack?.channels).toBe(1);
    expect(dubTrack?.channels).toBe(1);
    const sourceClip = config.clips.find((c) => c.sourceId === "src-271");
    expect(sourceClip?.sourceSampleRate).toBe(48000);
  });

  it("exports the loaded episode directly with dashboard settings and Ctrl+Shift+E without a dialog", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
      namePrefix: "ok_",
    });
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    const openButton = await screen.findByRole("button", {
      name: "Open episode 271",
    });
    fireEvent.click(openButton);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-dub-dub-271"),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    const renderCall = invokeMock.mock.calls.find(
      ([cmd]) => cmd === "audio_editor_render_export",
    );
    const renderArgs = renderCall?.[1] as
      | {
          request: {
            options: { format: string; channels: string; sampleRate: number };
          };
        }
      | undefined;
    expect(renderArgs?.request.options).toMatchObject({
      format: "mp3",
      channels: "mono",
      sampleRate: 44100,
    });
    const uploadArgs = exportArtifactToDriveMock.mock.calls[0]?.[0] as
      | {
          fileName: string;
          parentId: string;
          artifact: { path: string };
        }
      | undefined;
    expect(uploadArgs?.fileName).toBe("ok_271.mp3");
    expect(uploadArgs?.parentId).toBe("out-folder");
    expect(uploadArgs?.artifact.path).toBe("C:/cache/exports/export-1.mp3");
    expect(showSuccessToast).toHaveBeenCalledWith("Exported ok_271.mp3");

    fireEvent.keyDown(window, {
      key: "E",
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(2);
    });
  });

  it("tracks episode status from real open, edit, undo/redo and Drive-confirmed export events", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    await openCachedEpisode();
    await waitFor(() => {
      expect(getEpisodeStatus(271)).toBe("opened");
    });

    // Monitoring volume slider is not an edit.
    const slider = screen.getAllByRole("slider")[0];
    if (!slider) throw new Error("volume slider missing");
    fireEvent.change(slider, { target: { value: "-6" } });
    expect(getEpisodeStatus(271)).toBe("opened");

    // Selection alone is not an edit; duplicate is.
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("opened");
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("edited");

    // Undo back to baseline reverts to opened; redo edits again.
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("opened");
    fireEvent.keyDown(window, { key: "z", ctrlKey: true, shiftKey: true });
    expect(getEpisodeStatus(271)).toBe("edited");

    // Drive-confirmed export promotes to exported.
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(getEpisodeStatus(271)).toBe("exported");
    });

    // Editing after export goes to edited_after_export; undo returns to exported.
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("edited_after_export");
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("exported");
  });

  it("keeps the previous status when export fails or is skipped", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    await openCachedEpisode();
    await waitFor(() => {
      expect(getEpisodeStatus(271)).toBe("opened");
    });
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("edited");

    exportArtifactToDriveMock.mockRejectedValueOnce(new Error("drive down"));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(1);
    });
    expect(getEpisodeStatus(271)).toBe("edited");

    exportArtifactToDriveMock.mockResolvedValueOnce({
      status: "skipped",
      reason: "duplicate-name",
    });
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(2);
    });
    expect(getEpisodeStatus(271)).toBe("edited");
  });

  it("keeps the open episode selected on dashboard and moves selected when switching episodes", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    saveEpisodeCache({
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      scannedAt: 1000,
      episodes: [
        {
          episode: 271,
          source: {
            id: "src-271",
            name: "271.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-271",
          },
          dub: {
            id: "dub-271",
            name: "271_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-271",
          },
          issues: [],
        },
        {
          episode: 272,
          source: {
            id: "src-272",
            name: "272.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-272",
          },
          dub: {
            id: "dub-272",
            name: "272_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-272",
          },
          issues: [],
        },
      ],
    });
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Open episode 271" }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(screen.getByTestId("episode-row-272")).toHaveAttribute(
      "data-selected",
      "false",
    );

    fireEvent.click(screen.getByTestId("episode-row-272"));
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-272"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-272")).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(screen.getByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "false",
    );
    expect(screen.getByTestId("episode-row-271").className).not.toContain(
      "bg-brand-primary/10",
    );
    expect(screen.getByTestId("episode-row-272").className).toContain(
      "bg-brand-primary/10",
    );
  });

  it("clears the selected row when loading another episode closes the previous project", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    saveEpisodeCache({
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      scannedAt: 1000,
      episodes: [
        {
          episode: 271,
          source: {
            id: "src-271",
            name: "271.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-271",
          },
          dub: {
            id: "dub-271",
            name: "271_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-271",
          },
          issues: [],
        },
        {
          episode: 272,
          source: {
            id: "src-272",
            name: "272.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-272",
          },
          dub: {
            id: "dub-272",
            name: "272_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-272",
          },
          issues: [],
        },
      ],
    });
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Open episode 271" }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "true",
    );

    const originalImpl = invokeMock.getMockImplementation() as (
      cmd: string,
      args?: Record<string, unknown>,
    ) => unknown;
    invokeMock.mockImplementation(
      (cmd: string, args?: Record<string, unknown>) => {
        if (
          cmd === "audio_editor_open_source" &&
          args?.sourceId === "src-272"
        ) {
          return Promise.reject(new Error("metadata failed"));
        }
        return originalImpl(cmd, args);
      },
    );

    fireEvent.click(screen.getByTestId("episode-row-272"));
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "false",
    );
    expect(screen.getByTestId("episode-row-272")).toHaveAttribute(
      "data-selected",
      "false",
    );
  });

  it("syncs source clip refcounts on load, delete and undo", async () => {
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    const openButton = await screen.findByRole("button", {
      name: "Open episode 271",
    });
    fireEvent.click(openButton);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(
        ([cmd]) => cmd === "audio_editor_sync_source_refs",
      );
      expect(call?.[1]).toEqual({
        refs: [
          { sourceId: "dub-271", count: 1 },
          { sourceId: "src-271", count: 1 },
        ],
      });
    });

    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Delete" });
    await waitFor(() => {
      const calls = invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_sync_source_refs",
      );
      expect(calls[calls.length - 1]?.[1]).toEqual({ refs: [] });
    });

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => {
      const calls = invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_sync_source_refs",
      );
      expect(calls[calls.length - 1]?.[1]).toEqual({
        refs: [
          { sourceId: "dub-271", count: 1 },
          { sourceId: "src-271", count: 1 },
        ],
      });
    });
  });

  it("stops playback and disposes engine/PCM when leaving the editor", async () => {
    const view = render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    const openButton = await screen.findByRole("button", {
      name: "Open episode 271",
    });
    fireEvent.click(openButton);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    expect(
      invokeMock.mock.calls.some(([cmd, args]) => {
        if (cmd !== "audio_editor_enter_workspace") return false;
        const record = args as {
          workspaceId?: string;
          retentionSeconds?: number;
        };
        return (
          record.workspaceId === "episode-271" &&
          record.retentionSeconds === 300
        );
      }),
    ).toBe(true);
    view.unmount();
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_dispose"),
    ).toBe(true);
  });

  it("drags the playhead while paused, clamps to project end, and plays from the dropped frame", async () => {
    await openCachedEpisode();
    const ruler = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");
    expect(committed).toHaveTextContent("0");

    // Drag far right: preview clamps to project duration (192000), cancel restores 0.
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 5000,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "192000");
    fireEvent.pointerCancel(ruler, { pointerId: 1 });
    expect(committed).toHaveTextContent("0");

    // Drag A=0 -> B=72000 frames (120px at 600 frames/px).
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 2,
      clientX: 120,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "72000");
    expect(committed).toHaveTextContent("0");
    fireEvent.pointerUp(ruler, {
      pointerId: 2,
      clientX: 120,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("72000");
    const seekCalls = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_seek",
    );
    expect(seekCalls[seekCalls.length - 1]?.[1]).toEqual({ frame: 72000 });

    // Space plays from the dropped frame, not from 0 or the selection.
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_play",
        ),
      ).toBe(true);
    });
    const playCalls = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_play",
    );
    expect(playCalls[playCalls.length - 1]?.[1]).toEqual({
      startFrame: 72000,
      endFrame: 192000,
    });
  });

  it("drags the playhead while playing, previews under the pointer, and seeks the engine on release", async () => {
    await openCachedEpisode();
    const originalImpl = invokeMock.getMockImplementation() as (
      cmd: string,
      args?: Record<string, unknown>,
    ) => unknown;
    invokeMock.mockImplementation(
      (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "audio_editor_engine_state") {
          return Promise.resolve(engineState(0, true));
        }
        return originalImpl(cmd, args);
      },
    );
    const ruler = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");
    const workspace = screen.getByTestId("editor-workspace");

    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "true");
    });
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_engine_play"),
    ).toBe(true);

    // Playing handle oscillates within x=0..16px between 200ms polls, so
    // x=6 stays inside the handle hit area at any phase.
    fireEvent.pointerMove(ruler, { pointerId: 1, clientX: 6, clientY: 20 });
    expect(ruler.style.cursor).toBe("grab");
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 6,
      clientY: 20,
    });
    expect(ruler.style.cursor).toBe("grabbing");
    const seeksBeforeDrag = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_seek",
    ).length;

    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 126,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "75600");
    expect(ruler.style.cursor).toBe("grabbing");
    expect(
      invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_engine_seek",
      ).length,
    ).toBe(seeksBeforeDrag);
    expect(workspace).toHaveAttribute("data-playing", "true");

    fireEvent.pointerUp(ruler, {
      pointerId: 1,
      clientX: 126,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("75600");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(ruler).toHaveAttribute("data-playhead-frame", "75600");
    expect(ruler.style.cursor).toBe("grab");
    expect(document.body.style.cursor).toBe("");
    const seekCalls = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_seek",
    );
    expect(seekCalls.length).toBe(seeksBeforeDrag + 1);
    expect(seekCalls[seekCalls.length - 1]?.[1]).toEqual({ frame: 75600 });
    expect(workspace).toHaveAttribute("data-playing", "true");
  });
});
