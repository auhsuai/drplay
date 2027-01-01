import type {
  Source3ChoiceRecord,
  Source3EpisodeRow,
  Source3ServerRow,
  Source3ShowRow,
} from "../db/types";
import type { DriveItem } from "../types";
import { sortHhpandaEpisodeRows } from "./hhpandaMapping";
import {
  isCanonicalSource3EpisodeId,
  isCanonicalSource3ShowId,
} from "./sourceIds";
import { source3CoverUrl } from "./source3Covers";
import {
  SOURCE3_CAPABILITIES,
  SOURCE3_ROOT_ID,
  source3EpisodeId,
  source3ServerFolderId,
  source3ShowFolderId,
} from "./source3Root";

export const SOURCE3_VIDEO_MIME = "video/mp4";

export type Source3EpisodeDisplay = {
  id: string;
  showId: string;
  episodeId: string;
  epKey: string;
  serverKey: string;
  serverLabel: string;
  kind: "hls" | "wrapped_hls";
  title: string;
  originalName: string;
  label?: string | undefined;
  unopenable?: boolean | undefined;
};

export function sortSource3EpisodeRows<T extends { epKey: string }>(
  rows: readonly T[],
): T[] {
  return sortHhpandaEpisodeRows(
    rows.map((row) => ({ row, ep: row.epKey })),
  ).map((entry) => entry.row);
}

export function source3EpisodeTitle(
  epKey: string,
  label?: string | null,
): string {
  const trimmed = label?.trim() ?? "";
  if (trimmed !== "") return trimmed;
  const raw = epKey.startsWith("tap-") ? epKey.slice(4) : epKey;
  return `Tập ${raw}`;
}

export function formatSource3ServerFolderTitle(
  label: string,
  episodeCount: number,
): string {
  return `${label} (${String(episodeCount)} tập)`;
}

export function source3ShowToDriveItem(row: Source3ShowRow): DriveItem {
  const coverUrl =
    row.coverPath !== undefined ? source3CoverUrl(row.coverPath) : null;
  return {
    id: source3ShowFolderId(row.slug),
    title: row.title,
    isFolder: true,
    sourceKind: "source3",
    parentId: SOURCE3_ROOT_ID,
    ...(coverUrl !== null ? { coverUrl } : {}),
    capabilities: { ...SOURCE3_CAPABILITIES },
  };
}

export function source3ServerToDriveItem(row: Source3ServerRow): DriveItem {
  return {
    id: source3ServerFolderId(row.showSlug, row.serverKey),
    title: formatSource3ServerFolderTitle(row.label, row.episodeCount),
    isFolder: true,
    sourceKind: "source3",
    parentId: source3ShowFolderId(row.showSlug),
    capabilities: { ...SOURCE3_CAPABILITIES },
  };
}

function validChoice(
  showId: string,
  row: Source3EpisodeRow,
  choice: Source3ChoiceRecord,
): boolean {
  return (
    choice.playable &&
    isCanonicalSource3ShowId(showId) &&
    isCanonicalSource3EpisodeId(choice.id) &&
    choice.serverKey === row.serverKey &&
    choice.serverKey.length > 0
  );
}

/**
 * Flattens cached server/episode rows into one display per playable opaque
 * episode choice, natural-sorted by episode key. Rows with no canonical
 * playable choice are hidden.
 */
export function source3EpisodeDisplays(
  rows: readonly Source3EpisodeRow[],
): Source3EpisodeDisplay[] {
  const sortedRows = sortSource3EpisodeRows(rows);
  const out: Source3EpisodeDisplay[] = [];
  const seen = new Set<string>();
  for (const row of sortedRows) {
    const title = source3EpisodeTitle(row.epKey, row.label);
    const rowUnopenable =
      row.unopenable === true || !isCanonicalSource3ShowId(row.showSlug);
    for (const choice of row.choices) {
      if (!validChoice(row.showSlug, row, choice)) continue;
      const id = source3EpisodeId(row.showSlug, choice.id);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        showId: row.showSlug,
        episodeId: choice.id,
        epKey: row.epKey,
        serverKey: row.serverKey,
        serverLabel: choice.serverLabel,
        kind: choice.kind,
        title,
        originalName: `${title}.mp4`,
        ...(row.label !== undefined ? { label: row.label } : {}),
        ...(rowUnopenable ? { unopenable: true } : {}),
      });
    }
  }
  return out;
}

export function source3EpisodeToDriveItem(
  display: Source3EpisodeDisplay,
  parentId: string,
  parentName: string,
  showTitle?: string,
): DriveItem {
  const trimmedShowTitle = showTitle?.trim() ?? "";
  return {
    id: display.id,
    title: display.title,
    isFolder: false,
    mimeType: SOURCE3_VIDEO_MIME,
    sourceKind: "source3",
    parentId,
    capabilities: { ...SOURCE3_CAPABILITIES },
    trackInfo: {
      id: display.id,
      title: display.title,
      artist: display.serverLabel,
      streamUrl: "",
      source: "source3",
      mimeType: SOURCE3_VIDEO_MIME,
      originalName: display.originalName,
      parentId,
      parentName,
      ...(trimmedShowTitle !== "" ? { showTitle: trimmedShowTitle } : {}),
      ...(display.unopenable === true ? { sourceUnavailable: true } : {}),
      source3: {
        showId: display.showId,
        episodeId: display.episodeId,
        epKey: display.epKey,
        serverKey: display.serverKey,
        serverLabel: display.serverLabel,
      },
    },
  };
}
