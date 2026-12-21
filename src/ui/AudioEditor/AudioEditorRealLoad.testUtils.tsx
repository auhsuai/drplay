import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";
import { loadDashboardSettings, saveDashboardSettings } from "../../audioEditor/settings";
import { saveEpisodeCache } from "../../audioEditor/episodeScan";
import { resetEpisodeStatusStoreForTests } from "../../audioEditor/episodeStatus";
import { showSuccessToast } from "../../utils/simpleToast";
import { AudioEditorScreen } from "./AudioEditorScreen";
import { engineState, peaksResponse } from "./testUtils";

export function installRuler(width = 990): HTMLElement {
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

export async function openCachedEpisode(): Promise<void> {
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

export function setupRealLoadEnvironment(mocks: {
  invokeMock: {
    mockReset: () => void;
    mockImplementation: (
      fn: (cmd: string, args?: Record<string, unknown>) => unknown,
    ) => unknown;
  };
  exportArtifactToDriveMock: {
    mockReset: () => void;
    mockResolvedValue: (value: unknown) => unknown;
  };
}): void {
  const { invokeMock, exportArtifactToDriveMock } = mocks;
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
}
