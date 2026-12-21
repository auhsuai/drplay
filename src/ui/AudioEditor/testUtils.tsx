import { act, fireEvent, screen } from "@testing-library/react";
import { vi } from "vitest";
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
