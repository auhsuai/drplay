// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPeaks, encodePeaks } from "../../audioEditor/peaks";
import { createEdl } from "../../audioEditor/edl";
import { createProjectDocument } from "../../audioEditor/projectStore";
import {
  EDITOR_SETTINGS_KEY,
  DEFAULT_EDITOR_SETTINGS,
  loadEditorSettings,
} from "../../audioEditor/settings";
import { AudioEditorScreen } from "./AudioEditorScreen";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../../utils/tokenRefresh", () => ({
  getValidToken: vi.fn().mockResolvedValue("test-token"),
}));
vi.mock("../../utils/driveHttp", () => ({
  driveFetch: vi.fn((url: string) => {
    const id = url.includes("dub-271") ? "dub-271" : "src-271";
    const body =
      id === "dub-271"
        ? { id, size: "1000", md5Checksum: "md5-dub-271", trashed: false }
        : { id, size: "2000", md5Checksum: "md5-src-271", trashed: false };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }),
}));

const TRACK_SRC_FORMAT = {
  format: "flac",
  channels: 2,
  sampleRate: 48000,
  bitDepth: 24,
  durationFrames: 144000n,
  sizeBytes: 2000,
  md5: "md5-src-271",
};
const TRACK_DUB_FORMAT = {
  format: "mp3",
  channels: 1,
  sampleRate: 44100,
  bitDepth: null,
  durationFrames: 88200n,
  sizeBytes: 1000,
  md5: "md5-dub-271",
};

function buildSavedProject(options?: { missingDubMeta?: boolean }): {
  docJson: string;
} {
  const edl = createEdl({
    sampleRate: 48000,
    tracks: [
      {
        id: "t-src",
        name: "Source",
        volumeDb: 0,
        muted: false,
        solo: false,
        format: TRACK_SRC_FORMAT,
      },
      {
        id: "t-dub",
        name: "Dub",
        volumeDb: -2,
        muted: false,
        solo: false,
        format: TRACK_DUB_FORMAT,
      },
    ],
    clips: [
      {
        id: "clip-src-1",
        name: "271 cut",
        sourceName: "271.flac",
        trackId: "t-src",
        startFrame: 0n,
        durationFrames: 48000n,
        offsetFrames: 12000n,
        sourceId: "src-271",
        sourceFormat: TRACK_SRC_FORMAT,
      },
      {
        id: "clip-dub-1",
        name: "271 dub join",
        sourceName: "271-dub.mp3",
        trackId: "t-dub",
        startFrame: 48000n,
        durationFrames: 24000n,
        offsetFrames: 6000n,
        sourceId: "dub-271",
        sourceFormat: TRACK_DUB_FORMAT,
      },
    ],
  });
  edl.selectedTrackId = "t-src";
  edl.selectedClipIds = ["clip-src-1"];
  const doc = createProjectDocument({
    episode: 271,
    edl,
    view: { framesPerPixel: 600, viewStartFrame: 0n },
    playheadFrame: 48000n,
    selection: { startFrame: 48000n, endFrame: 96000n, trackIds: ["t-src"] },
    savedAt: 1_700_000_000_000,
  });
  if (options?.missingDubMeta) {
    doc.sources = doc.sources.map((source) =>
      source.id === "dub-271" ? { ...source, name: "", sizeBytes: 0 } : source,
    );
  }
  return { docJson: JSON.stringify(doc) };
}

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

interface InvokeOptions {
  projectJson: string;
  localComplete: boolean;
  chunkCounts?: Record<string, number>;
  holdDownloads?: boolean;
  failOnce?: {
    sourceId: string;
    chunkIndex: number;
    code: string;
    message: string;
  };
}

function installInvoke(options: InvokeOptions) {
  const chunkCounts = options.chunkCounts ?? { "src-271": 2, "dub-271": 2 };
  const done = new Map<string, Set<number>>();
  for (const id of Object.keys(chunkCounts)) {
    const set = new Set<number>();
    if (options.localComplete) {
      for (let i = 0; i < (chunkCounts[id] ?? 0); i++) set.add(i);
    }
    done.set(id, set);
  }
  let failRemaining = options.failOnce ? 1 : 0;
  const waiters: Array<{
    sourceId: string;
    chunkIndex: number;
    resolve: () => void;
  }> = [];
  const completeDownload = (sourceId: string, chunkIndex: number) => {
    const set = done.get(sourceId) ?? new Set<number>();
    done.set(sourceId, set);
    set.add(chunkIndex);
    const doneChunks = [...set].sort((a, b) => a - b);
    return {
      chunkIndex,
      doneChunks,
      complete: doneChunks.length >= (chunkCounts[sourceId] ?? 0),
    };
  };
  invokeMock.mockImplementation(
    async (cmd: string, args?: Record<string, unknown>) => {
      await Promise.resolve();
      switch (cmd) {
        case "audio_editor_load_project":
          return {
            content: options.projectJson,
            source: "main",
            recovered: false,
            mainCorrupted: false,
            error: null,
          };
        case "audio_editor_save_project":
        case "audio_editor_dispose":
        case "audio_editor_enter_workspace":
        case "audio_editor_leave_workspace":
        case "audio_editor_set_workspace_retention":
        case "audio_editor_set_view_pins":
        case "audio_editor_release_owner":
        case "audio_editor_release_source":
          return undefined;
        case "audio_editor_sweep_workspaces":
          return { expired: [] };
        case "audio_editor_prepare_source": {
          const meta = args?.meta as { fileId?: string; sizeBytes?: number };
          if (!meta.fileId || !(Number(meta.sizeBytes) > 0)) {
            throw Object.assign(new Error("invalid source metadata"), {
              code: "invalid_source",
            });
          }
          const count = chunkCounts[meta.fileId] ?? 2;
          const set = done.get(meta.fileId) ?? new Set<number>();
          done.set(meta.fileId, set);
          const doneChunks = [...set].sort((a, b) => a - b);
          return {
            fileId: meta.fileId,
            path: `C:/tmp/${meta.fileId}`,
            chunkSize: 6 * 1024 * 1024,
            chunkCount: count,
            doneChunks,
            complete: doneChunks.length >= count,
          };
        }
        case "audio_editor_download_chunk": {
          const meta = args?.meta as { fileId: string };
          const chunkIndex = Number(args?.chunkIndex);
          const fail = options.failOnce;
          if (
            fail &&
            failRemaining > 0 &&
            fail.sourceId === meta.fileId &&
            fail.chunkIndex === chunkIndex
          ) {
            failRemaining--;
            throw Object.assign(new Error(fail.message), { code: fail.code });
          }
          if (options.holdDownloads) {
            return new Promise((resolve) => {
              waiters.push({
                sourceId: meta.fileId,
                chunkIndex,
                resolve: () => {
                  resolve(completeDownload(meta.fileId, chunkIndex));
                },
              });
            });
          }
          return completeDownload(meta.fileId, chunkIndex);
        }
        case "audio_editor_open_source": {
          const sourceId = args?.sourceId as string;
          const isDub = sourceId === "dub-271";
          return {
            sourceId,
            format: isDub ? "mp3" : "flac",
            channels: isDub ? 1 : 2,
            sampleRate: isDub ? 44100 : 48000,
            bitDepth: isDub ? null : 24,
            durationFrames: isDub ? 88200 : 144000,
            sizeBytes: isDub ? 1000 : 2000,
            md5: isDub ? "md5-dub-271" : "md5-src-271",
            seekAnchors: 3,
            peaksCached: false,
          };
        }
        case "audio_editor_engine_device_info":
          return { sampleRate: 48000, channels: 2 };
        case "audio_editor_engine_configure":
        case "audio_editor_engine_update_tracks":
          return engineState(0, false);
        case "audio_editor_engine_play":
          return engineState(Number(args?.startFrame ?? 0), true);
        case "audio_editor_engine_pause":
          return engineState(48000, false);
        case "audio_editor_engine_seek":
          return engineState(Number(args?.frame ?? 0), false);
        case "audio_editor_engine_state":
          return engineState(0, false);
        case "audio_editor_decode_chunk":
          return true;
        case "audio_editor_build_peaks_step":
          return { readyBuckets: 10, totalBuckets: 10, fullyReady: true };
        case "audio_editor_peaks_range":
          return peaksResponse(
            Number(args?.levelFrames ?? 256),
            Number(args?.startFrame ?? 0),
            Number(args?.endFrame ?? 0),
          );
        case "audio_editor_chunk_for_frame":
          return 0;
        case "audio_editor_sync_source_refs":
          return { missing: [] };
        default:
          throw new Error(`unexpected command ${cmd}`);
      }
    },
  );
  return {
    waiters,
    done,
    resolveDownload: async (sourceId: string, chunkIndex: number) => {
      const index = waiters.findIndex(
        (w) => w.sourceId === sourceId && w.chunkIndex === chunkIndex,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const [waiter] = waiters.splice(index, 1);
      await act(async () => {
        waiter?.resolve();
        await Promise.resolve();
      });
    },
  };
}

function disableEditorSettings(): void {
  localStorage.clear();
  localStorage.setItem(
    EDITOR_SETTINGS_KEY,
    JSON.stringify({
      ...DEFAULT_EDITOR_SETTINGS,
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
    }),
  );
}

function readEdlState(): unknown {
  return JSON.parse(
    screen.getByTestId("editor-edl-state").textContent ?? "{}",
  ) as unknown;
}

function dispatchKey(key: string, mods: Partial<KeyboardEventInit> = {}) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...mods }),
    );
  });
}

describe("workspace reimport after TTL cleanup", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    disableEditorSettings();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("blocks the workspace with Reimporting... progress and preserves saved EDL edits", async () => {
    const { docJson } = buildSavedProject();
    const harness = installInvoke({
      projectJson: docJson,
      localComplete: false,
      holdDownloads: true,
    });
    render(<AudioEditorScreen token="test-token" />);

    const dialog = await screen.findByRole("dialog", {
      name: "Reimporting workspace files",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByText("Reimporting...")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button")).toBeNull();
    const progress = within(dialog).getByRole("progressbar", {
      name: "Reimport progress",
    });
    expect(progress).toHaveAttribute("aria-valuenow", "0");
    const edlBefore = readEdlState();

    // Workspace shortcuts and Escape are blocked while reimporting.
    dispatchKey("E", { ctrlKey: true, shiftKey: true });
    dispatchKey(" ", {});
    dispatchKey("Escape", {});
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_engine_play"),
    ).toBe(false);
    expect(
      screen.getByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeInTheDocument();
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_render_export",
      ),
    ).toBe(false);

    // Progress advances per actual downloaded chunk (4 chunks total).
    await harness.resolveDownload("src-271", 0);
    await waitFor(() => {
      expect(progressValue("Reimport progress")).toBe("25");
    });
    await harness.resolveDownload("dub-271", 0);
    await waitFor(() => {
      expect(progressValue("Reimport progress")).toBe("50");
    });
    expect(
      screen.getByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeInTheDocument();

    await harness.resolveDownload("src-271", 1);
    await harness.resolveDownload("dub-271", 1);

    // Modal closes, notice appears (both flags false), EDL/edit state is unchanged.
    const notice = await screen.findByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
    expect(notice).toHaveAttribute("aria-modal", "true");
    expect(readEdlState()).toEqual(edlBefore);
    const state = readEdlState() as {
      clips: Array<{ id: string; name: string; offsetFrames: string }>;
      selection: unknown;
    };
    expect(state.clips).toHaveLength(2);
    expect(state.clips[0]).toMatchObject({
      id: "clip-src-1",
      name: "271 cut",
      offsetFrames: "12000",
    });
    expect(state.clips[1]).toMatchObject({
      id: "clip-dub-1",
      name: "271 dub join",
      offsetFrames: "6000",
    });
    expect(state.selection).not.toBeNull();
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_engine_configure",
      ),
    ).toBe(true);
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_build_peaks_step",
      ),
    ).toBe(true);

    // OK without ticking only closes the notice; no settings are changed.
    fireEvent.click(within(notice).getByRole("button", { name: "OK" }));
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetention: "5m",
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
    });
    // Playback shortcut works again after the modal closes.
    dispatchKey(" ", {});
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_play",
        ),
      ).toBe(true);
    });
  });

  it("shows a clear error, keeps EDL, and succeeds on Retry", async () => {
    const { docJson } = buildSavedProject();
    installInvoke({
      projectJson: docJson,
      localComplete: false,
      failOnce: {
        sourceId: "dub-271",
        chunkIndex: 0,
        code: "forbidden",
        message: "Drive denied access (403)",
      },
    });
    render(<AudioEditorScreen token="test-token" />);

    const errorDialog = await screen.findByRole("dialog", {
      name: "Reimport failed",
    });
    expect(errorDialog).toHaveAttribute("aria-modal", "true");
    expect(within(errorDialog).getByRole("alert")).toHaveTextContent(
      "271-dub.mp3: Drive denied access (403)",
    );
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
    const edlBefore = readEdlState();
    const retry = within(errorDialog).getByRole("button", { name: "Retry" });
    expect(
      within(errorDialog).queryByRole("button", { name: "Cancel" }),
    ).toBeNull();

    fireEvent.click(retry);
    const notice = await screen.findByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    expect(notice).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Reimport failed" }),
    ).toBeNull();
    expect(readEdlState()).toEqual(edlBefore);
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_engine_configure",
      ),
    ).toBe(true);
  });

  it("persists Don't show again via Cancel and suppresses the notice on later reimports", async () => {
    const { docJson } = buildSavedProject();
    installInvoke({ projectJson: docJson, localComplete: false });
    const view = render(<AudioEditorScreen token="test-token" />);
    const notice = await screen.findByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    fireEvent.click(
      within(notice).getByRole("checkbox", { name: "Don't show again" }),
    );
    fireEvent.click(within(notice).getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: true,
    });
    expect(
      JSON.parse(localStorage.getItem(EDITOR_SETTINGS_KEY) ?? "{}"),
    ).toMatchObject({ workspaceRetentionNoticeDismissed: true });

    view.unmount();
    invokeMock.mockReset();
    installInvoke({ projectJson: docJson, localComplete: false });
    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_configure",
        ),
      ).toBe(true);
    });
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
  });

  it("suppresses the notice when retention was already touched or dismissed", async () => {
    for (const flag of [
      {
        workspaceRetentionTouched: true,
        workspaceRetentionNoticeDismissed: false,
      },
      {
        workspaceRetentionTouched: false,
        workspaceRetentionNoticeDismissed: true,
      },
    ]) {
      cleanup();
      invokeMock.mockReset();
      localStorage.setItem(
        EDITOR_SETTINGS_KEY,
        JSON.stringify({ ...DEFAULT_EDITOR_SETTINGS, ...flag }),
      );
      const { docJson } = buildSavedProject();
      installInvoke({ projectJson: docJson, localComplete: false });
      render(<AudioEditorScreen token="test-token" />);
      await waitFor(() => {
        expect(
          invokeMock.mock.calls.some(
            ([cmd]) => cmd === "audio_editor_engine_configure",
          ),
        ).toBe(true);
      });
      expect(
        screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
      ).toBeNull();
      expect(
        screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
      ).toBeNull();
    }
  });

  it("reports missing metadata inside the blocking modal without losing EDL", async () => {
    const { docJson } = buildSavedProject({ missingDubMeta: true });
    installInvoke({ projectJson: docJson, localComplete: false });
    render(<AudioEditorScreen token="test-token" />);
    const errorDialog = await screen.findByRole("dialog", {
      name: "Reimport failed",
    });
    expect(within(errorDialog).getByRole("alert")).toHaveTextContent(
      /Missing source metadata/i,
    );
    expect(within(errorDialog).getByRole("alert")).toHaveTextContent("dub-271");
    expect(
      within(errorDialog).getByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    const state = readEdlState() as { clips: unknown[] };
    expect(state.clips).toHaveLength(2);
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
  });

  it("skips reimport and notice when local files are still complete", async () => {
    const { docJson } = buildSavedProject();
    installInvoke({ projectJson: docJson, localComplete: true });
    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_configure",
        ),
      ).toBe(true);
    });
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_download_chunk",
      ),
    ).toBe(false);
    const state = readEdlState() as { clips: unknown[] };
    expect(state.clips).toHaveLength(2);
  });
});

function progressValue(label: string): string | null {
  return screen
    .getByRole("progressbar", { name: label })
    .getAttribute("aria-valuenow");
}
