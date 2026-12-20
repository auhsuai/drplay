import type { Edl } from "../../../audioEditor/edl";
import type { EpisodeDriveFile } from "../../../audioEditor/episodeScan";
import type {
  OpenSourceInfo,
  SourceMeta,
  SourceRefCount,
} from "../../../audioEditor/native";
import type { SourceDriveCheck } from "../../../audioEditor/projectStore";
import type { SourceRuntimeInfo } from "../waveformDrawing";

export function toSourceMeta(file: EpisodeDriveFile): SourceMeta {
  return {
    fileId: file.id,
    name: file.name,
    sizeBytes: file.sizeBytes,
    md5: file.md5,
  };
}

export function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export function headerChunksFor(name: string, chunkCount: number): number[] {
  const chunks = [0];
  if (/\.(m4a|mp4)$/i.test(name) && chunkCount > 1) {
    chunks.push(chunkCount - 1);
  }
  return chunks;
}

export function sourceRefsForEdl(edl: Edl): SourceRefCount[] {
  const counts = new Map<string, number>();
  for (const clip of edl.clips) {
    if (!clip.sourceId) continue;
    counts.set(clip.sourceId, (counts.get(clip.sourceId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sourceId, count]) => ({ sourceId, count }));
}

export function toSourceRuntime(
  sources: Record<string, OpenSourceInfo>,
): Record<string, SourceRuntimeInfo> {
  const runtime: Record<string, SourceRuntimeInfo> = {};
  for (const [id, info] of Object.entries(sources)) {
    runtime[id] = {
      sampleRate: info.sampleRate,
      durationFrames: info.durationFrames,
      channels: info.channels,
    };
  }
  return runtime;
}

export function driveSourceCheckError(
  name: string,
  check: SourceDriveCheck,
): string | null {
  switch (check.status) {
    case "missing":
      return `${name} was deleted on Drive`;
    case "changed":
      return `${name} changed on Drive`;
    case "unverified":
      return `${name}: ${check.message}`;
    default:
      return null;
  }
}
