// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEpisodeStatusStoreForTests } from "../../audioEditor/episodeStatus";
import { loadDashboardSettings, saveDashboardSettings } from "../../audioEditor/settings";
import { AudioEditorScreen } from "./AudioEditorScreen";
import { setupRealLoadEnvironment } from "./AudioEditorRealLoad.testUtils";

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

beforeEach(() => {
  setupRealLoadEnvironment({ invokeMock, exportArtifactToDriveMock });
});

afterEach(() => {
  cleanup();
  resetEpisodeStatusStoreForTests();
  vi.clearAllMocks();
});

describe("AudioEditorScreen real episode loading", () => {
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
});
