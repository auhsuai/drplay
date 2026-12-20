import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";
import { loadDashboardSettings, saveDashboardSettings } from "../../audioEditor/settings";
import { saveEpisodeCache } from "../../audioEditor/episodeScan";
import { resetEpisodeStatusStoreForTests } from "../../audioEditor/episodeStatus";
import { showSuccessToast } from "../../utils/simpleToast";
import { AudioEditorScreen } from "./AudioEditorScreen";
import { encodePeaks, buildPeaks } from "../../audioEditor/peaks";

export interface FormatState {
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  durationFrames: string;
}

export interface ClipState {
  id: string;
  name: string;
  sourceName: string;
  sourceId?: string;
  trackId: string;
  startFrame: string;
  durationFrames: string;
  offsetFrames: string;
  stretch?: number;
  pitchSemitones?: number;
  formantCompensation?: boolean;
  sourceFormat?: FormatState;
}

export interface EdlState {
  sampleRate: number;
  selectedTrackId: string | null;
  selectedClipIds: string[];
  tracks: Array<{
    id: string;
    name: string;
    volumeDb: number;
    muted: boolean;
    solo: boolean;
    color: string;
    format?: FormatState | null;
  }>;
  clips: ClipState[];
}

export function readState(): EdlState {
  const raw = screen.getByTestId("editor-edl-state").textContent ?? "{}";
  return JSON.parse(raw) as EdlState;
}

export function clipById(id: string): ClipState {
  const clip = readState().clips.find((item) => item.id === id);
  if (!clip) throw new Error(`clip ${id} not found`);
  return clip;
}

export function dispatchKey(key: string, mods: Partial<KeyboardEventInit> = {}): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...mods }),
    );
  });
}

export function installLanes(): HTMLElement {
  const lanes = screen.getByTestId("editor-lanes");
  lanes.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 1200,
    height: 320,
    right: 1200,
    bottom: 320,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return lanes;
}

export function clickLanes(lanes: HTMLElement, x: number, y: number): void {
  fireEvent.pointerDown(lanes, {
    button: 0,
    pointerId: 1,
    clientX: x,
    clientY: y,
  });
  fireEvent.pointerUp(lanes, { pointerId: 1, clientX: x, clientY: y });
}

export function selectFirstClip(lanes: HTMLElement): void {
  clickLanes(lanes, 100, 12);
}

export function base64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function peaksResponse(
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

export function engineState(positionFrame: number, playing: boolean) {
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

export interface SourceFixture {
  sourceId: string;
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  durationFrames: number;
  sizeBytes: number;
  md5: string;
}

export const fixtureState: {
  sourceFixtures: Record<string, SourceFixture>;
  loadProjectResponse: unknown;
} = {
  sourceFixtures: {},
  loadProjectResponse: {
    content: null,
    source: "none",
    recovered: false,
    mainCorrupted: false,
    error: null,
  },
};

export function defaultInvoke(cmd: string, args?: Record<string, unknown>): unknown {
  switch (cmd) {
    case "audio_editor_load_project":
      return Promise.resolve(fixtureState.loadProjectResponse);
    case "audio_editor_save_project":
      return Promise.resolve(undefined);
    case "audio_editor_prepare_source": {
      const meta = args?.meta as { fileId: string };
      return Promise.resolve({
        fileId: meta.fileId,
        path: `C:/tmp/${meta.fileId}`,
        chunkSize: 6 * 1024 * 1024,
        chunkCount: 1,
        doneChunks: [0],
        complete: true,
      });
    }
    case "audio_editor_download_chunk":
      return Promise.resolve({
        chunkIndex: args?.chunkIndex ?? 0,
        doneChunks: [args?.chunkIndex ?? 0],
        complete: true,
      });
    case "audio_editor_open_source": {
      const sourceId = args?.sourceId as string;
      const info = fixtureState.sourceFixtures[sourceId];
      if (!info) return Promise.reject(new Error("unknown source"));
      return Promise.resolve({ ...info, seekAnchors: 2, peaksCached: false });
    }
    case "audio_editor_sync_source_refs":
      return Promise.resolve({ missing: [] });
    case "audio_editor_engine_device_info":
      return Promise.resolve({ sampleRate: 48000, channels: 2 });
    case "audio_editor_engine_configure":
    case "audio_editor_engine_update_tracks":
    case "audio_editor_engine_pause":
      return Promise.resolve(engineState(0, false));
    case "audio_editor_engine_play":
      return Promise.resolve(engineState(Number(args?.startFrame ?? 0), true));
    case "audio_editor_engine_seek":
      return Promise.resolve(engineState(Number(args?.frame ?? 0), false));
    case "audio_editor_engine_state":
      return Promise.resolve(engineState(0, false));
    case "audio_editor_decode_chunk":
      return Promise.resolve(true);
    case "audio_editor_peaks_range":
      return Promise.resolve(
        peaksResponse(
          Number(args?.levelFrames ?? 256),
          Number(args?.startFrame ?? 0),
          Number(args?.endFrame ?? 0),
        ),
      );
    case "audio_editor_build_peaks_step":
      return Promise.resolve({
        readyBuckets: 1,
        totalBuckets: 1,
        fullyReady: true,
      });
    case "audio_editor_chunk_for_frame":
      return Promise.resolve(0);
    case "audio_editor_set_view_pins":
    case "audio_editor_release_owner":
    case "audio_editor_release_source":
    case "audio_editor_dispose":
      return Promise.resolve(undefined);
    default:
      return Promise.reject(new Error(`unexpected command ${cmd}`));
  }
}

export function resetFixtures(): void {
  localStorage.clear();
  fixtureState.sourceFixtures = {};
  fixtureState.loadProjectResponse = {
    content: null,
    source: "none",
    recovered: false,
    mainCorrupted: false,
    error: null,
  };
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
}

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
