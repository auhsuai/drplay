import type { Clip } from "../../../audioEditor/edl";
import type { EpisodeStatusState } from "../../../audioEditor/episodeStatus";
import type { SourceMeta } from "../../../audioEditor/native";
import type { ProjectSourceMeta } from "../../../audioEditor/projectStore";

export interface ReimportState {
  status: "loading" | "error";
  percent: number;
  error: string | null;
}

export function buildRestoredSourceMetaMap(
  sources: readonly ProjectSourceMeta[],
  clips: readonly Clip[],
): Record<string, SourceMeta> {
  const metaMap: Record<string, SourceMeta> = {};
  for (const source of sources) {
    metaMap[source.id] = {
      fileId: source.id,
      name: source.name,
      sizeBytes: source.sizeBytes,
      md5: source.md5,
    };
  }
  for (const clip of clips) {
    if (!clip.sourceId || metaMap[clip.sourceId]) continue;
    metaMap[clip.sourceId] = {
      fileId: clip.sourceId,
      name: clip.sourceName,
      sizeBytes: clip.sourceFormat?.sizeBytes ?? 0,
      md5: clip.sourceFormat?.md5 ?? "",
    };
  }
  return metaMap;
}

export function expectedSourceChecksum(
  savedSources: readonly ProjectSourceMeta[],
  meta: SourceMeta,
): { md5: string; sizeBytes: number } {
  const saved = savedSources.find((item) => item.id === meta.fileId);
  return {
    md5: saved?.md5 ?? meta.md5,
    sizeBytes: saved?.sizeBytes ?? meta.sizeBytes,
  };
}

export function missingSourceMetadataMessage(meta: SourceMeta): string | null {
  if (!meta.fileId.trim() || !meta.name.trim() || !(meta.sizeBytes > 0)) {
    return `Missing source metadata for ${meta.name.trim() || meta.fileId || "unknown source"}`;
  }
  return null;
}

export function computeReimportPercent(
  totals: ReadonlyMap<string, number>,
  dones: ReadonlyMap<string, number>,
): number {
  let total = 0;
  let done = 0;
  for (const value of totals.values()) total += value;
  for (const value of dones.values()) done += value;
  return total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
}

export function withReimportPercent(
  state: ReimportState | null,
  percent: number,
): ReimportState | null {
  return state && state.status === "loading" ? { ...state, percent } : state;
}

export function restoredWorkspaceName(episode: number | null): string {
  return episode === null ? "restored-project" : `episode-${String(episode)}`;
}

export function restoredEpisodeStatus(
  episode: number | null,
  getStatus: (episode: number) => EpisodeStatusState,
): EpisodeStatusState {
  return episode === null ? "unopened" : getStatus(episode);
}

export function isRestoredBaselineClean(status: EpisodeStatusState): boolean {
  return status === "opened" || status === "exported";
}
