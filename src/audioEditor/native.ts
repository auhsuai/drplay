import { invoke } from "@tauri-apps/api/core";
import type { Edl } from "./edl";
import type { EngineConfig } from "./project";

export interface SourceMeta {
  fileId: string;
  name: string;
  sizeBytes: number;
  md5: string;
}

export interface PrepareSourceResult {
  fileId: string;
  path: string;
  chunkSize: number;
  chunkCount: number;
  doneChunks: number[];
  complete: boolean;
}

export interface DownloadChunkResult {
  chunkIndex: number;
  doneChunks: number[];
  complete: boolean;
}

export interface OpenSourceInfo {
  sourceId: string;
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  durationFrames: number;
  sizeBytes: number;
  md5: string;
  seekAnchors: number;
  peaksCached: boolean;
}

export interface PeaksRangeResponse {
  sampleRate: number;
  levelFrames: number;
  startFrame: number;
  dataBase64: string;
  ready: boolean[];
}

export interface PeaksProgressResponse {
  readyBuckets: number;
  totalBuckets: number;
  fullyReady: boolean;
}

export interface PcmWindowResponse {
  sampleRate: number;
  channels: number;
  startFrame: number;
  frames: number;
  dataBase64: string;
}

export interface DeviceInfoResponse {
  sampleRate: number;
  channels: number;
}

export interface SourceRefCount {
  sourceId: string;
  count: number;
}

export interface SyncSourceRefsResult {
  missing: string[];
}

export interface ExportArtifact {
  path: string;
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  bitrateKbps: number | null;
  durationFrames: number;
  decodedFrames: number;
  peak: number;
  clippedSamples: number;
  sizeBytes: number;
  md5: string;
}

export interface ExportRenderRequest {
  config: EngineConfig;
  options: {
    format: string;
    channels: string;
    outputChannels: number;
    channelMatrix?: number[][];
    sampleRate: number;
    bitDepth: number;
    bitRateMode: string;
    quality: number;
    bitrateKbps: number;
    flacLevel: number;
  };
}

export interface TrackPeakResponse {
  id: string;
  peak: number;
}

export interface EngineStateResponse {
  playing: boolean;
  positionFrame: number;
  underrunCount: number;
  deviceSampleRate: number;
  deviceChannels: number;
  errorCount: number;
  configured: boolean;
  latencyFrames?: number;
  latencyFromDevice?: boolean;
  trackPeaks?: TrackPeakResponse[];
}

export function prepareSource(
  meta: SourceMeta,
  chunkSize?: number,
): Promise<PrepareSourceResult> {
  return invoke<PrepareSourceResult>("audio_editor_prepare_source", {
    meta,
    chunkSize,
  });
}

export function downloadChunk(
  meta: SourceMeta,
  chunkSize: number,
  chunkIndex: number,
  accessToken: string,
): Promise<DownloadChunkResult> {
  return invoke<DownloadChunkResult>("audio_editor_download_chunk", {
    meta,
    chunkSize,
    chunkIndex,
    accessToken,
  });
}

export function openSource(sourceId: string): Promise<OpenSourceInfo> {
  return invoke<OpenSourceInfo>("audio_editor_open_source", { sourceId });
}

export function decodeChunk(
  sourceId: string,
  chunkIndex: number,
): Promise<boolean> {
  return invoke<boolean>("audio_editor_decode_chunk", {
    sourceId,
    chunkIndex,
  });
}

export function peaksRange(
  sourceId: string,
  levelFrames: number,
  startFrame: number,
  endFrame: number,
): Promise<PeaksRangeResponse> {
  return invoke<PeaksRangeResponse>("audio_editor_peaks_range", {
    sourceId,
    levelFrames,
    startFrame,
    endFrame,
  });
}

export function buildPeaksStep(
  sourceId: string,
  chunkIndices: number[],
): Promise<PeaksProgressResponse> {
  return invoke<PeaksProgressResponse>("audio_editor_build_peaks_step", {
    sourceId,
    chunkIndices,
  });
}

export function pcmWindow(
  sourceId: string,
  startFrame: number,
  endFrame: number,
): Promise<PcmWindowResponse> {
  return invoke<PcmWindowResponse>("audio_editor_pcm_window", {
    sourceId,
    startFrame,
    endFrame,
  });
}

export function engineDeviceInfo(): Promise<DeviceInfoResponse> {
  return invoke<DeviceInfoResponse>("audio_editor_engine_device_info");
}

export function engineConfigure(
  config: EngineConfig,
): Promise<EngineStateResponse> {
  return invoke<EngineStateResponse>("audio_editor_engine_configure", {
    config,
  });
}

export function engineUpdateTracks(
  tracks: EngineConfig["tracks"],
): Promise<EngineStateResponse> {
  return invoke<EngineStateResponse>("audio_editor_engine_update_tracks", {
    tracks,
  });
}

export function enginePlay(
  startFrame: number,
  endFrame?: number | null,
): Promise<EngineStateResponse> {
  return invoke<EngineStateResponse>("audio_editor_engine_play", {
    startFrame,
    endFrame: endFrame ?? null,
  });
}

export function enginePause(): Promise<EngineStateResponse> {
  return invoke<EngineStateResponse>("audio_editor_engine_pause");
}

export function engineSeek(frame: number): Promise<EngineStateResponse> {
  return invoke<EngineStateResponse>("audio_editor_engine_seek", { frame });
}

export function engineState(): Promise<EngineStateResponse | null> {
  return invoke<EngineStateResponse | null>("audio_editor_engine_state");
}

export function enterEditorWorkspace(
  workspaceId: string,
  retentionSeconds: number | null,
): Promise<void> {
  return invoke("audio_editor_enter_workspace", {
    workspaceId,
    retentionSeconds,
  });
}

export function leaveEditorWorkspace(
  retentionSeconds: number | null,
): Promise<void> {
  return invoke("audio_editor_leave_workspace", { retentionSeconds });
}

export function setWorkspaceRetention(
  retentionSeconds: number | null,
): Promise<void> {
  return invoke("audio_editor_set_workspace_retention", { retentionSeconds });
}

export function sweepWorkspaceFiles(): Promise<{ expired: string[] }> {
  return invoke<{ expired: string[] }>("audio_editor_sweep_workspaces");
}

export async function disposeEditor(
  retentionSeconds?: number | null,
): Promise<void> {
  let retentionError: unknown = null;
  if (retentionSeconds !== undefined) {
    try {
      await invoke("audio_editor_set_workspace_retention", {
        retentionSeconds,
      });
    } catch (err) {
      retentionError = err;
    }
  }
  await invoke("audio_editor_dispose");
  if (retentionError) {
    throw retentionError instanceof Error
      ? retentionError
      : new Error(
          typeof retentionError === "string"
            ? retentionError
            : "workspace retention update failed",
        );
  }
}

export function renderExport(
  request: ExportRenderRequest,
): Promise<ExportArtifact> {
  return invoke<ExportArtifact>("audio_editor_render_export", { request });
}

export async function discardExport(path: string): Promise<void> {
  await invoke("audio_editor_discard_export", { path });
}

export function chunkForFrame(
  sourceId: string,
  frame: number,
): Promise<number> {
  return invoke<number>("audio_editor_chunk_for_frame", { sourceId, frame });
}

export async function setViewPins(
  sourceId: string,
  chunkIndices: readonly number[],
): Promise<void> {
  await invoke("audio_editor_set_view_pins", {
    sourceId,
    chunkIndices: [...chunkIndices],
  });
}

export async function releaseSource(sourceId: string): Promise<void> {
  await invoke("audio_editor_release_source", { sourceId });
}

export function syncSourceRefs(
  refs: readonly SourceRefCount[],
): Promise<SyncSourceRefsResult> {
  return invoke<SyncSourceRefsResult>("audio_editor_sync_source_refs", {
    refs: [...refs],
  });
}

export function base64ToBytes(base64: string): Uint8Array {
  if (typeof atob === "function") {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  const buf = (
    globalThis as unknown as {
      Buffer?: { from: (s: string, e: string) => Uint8Array };
    }
  ).Buffer;
  if (buf) return new Uint8Array(buf.from(base64, "base64"));
  throw new Error("base64 decoder unavailable");
}

export function bytesToFloat32(bytes: Uint8Array): Float32Array {
  const copy = bytes.slice().buffer;
  return new Float32Array(copy);
}

export function edlSourceIds(edl: Edl): string[] {
  const ids = new Set<string>();
  for (const clip of edl.clips) {
    if (clip.sourceId) ids.add(clip.sourceId);
  }
  return [...ids];
}
