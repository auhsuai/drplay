import type { StpEpisodeRow, StpShowRow } from "../db/db";
import type { DriveItem } from "../types";
import { sortHhpandaEpisodeRows } from "./hhpandaMapping";
import { stpCoverUrl } from "./sieutamphimCovers";
import { isLegacyFallbackId } from "./sourceIds";
import {
  STP_CAPABILITIES,
  STP_ROOT_ID,
  stpEpisodeId,
  stpShowFolderId,
} from "./sieutamphimRoot";

export const STP_VIDEO_MIME = "video/mp4";

export type StpEpisodeDisplay = {
  id: string;
  slug: string;
  ep: string;
  title: string;
  originalName: string;
  label?: string | undefined;
  servers: string[];
  hasHx: boolean;
  hasKp: boolean;
  isNew: boolean;
  unopenable?: boolean | undefined;
};

/** Natural ascending order by leading episode number (reuses the HHPanda sorter). */
export function sortStpEpisodeRows<T extends { ep: string }>(
  rows: readonly T[],
): T[] {
  return sortHhpandaEpisodeRows(rows);
}

export function stpEpisodeTitle(
  ep: string,
  label?: string | null,
): string {
  const trimmed = label?.trim() ?? "";
  if (trimmed !== "") return trimmed;
  const raw = ep.startsWith("tap-") ? ep.slice(4) : ep;
  return `Tập ${raw}`;
}

export function groupStpEpisodeRows(
  rows: readonly StpEpisodeRow[],
): StpEpisodeDisplay[] {
  const seen = new Set<string>();
  const unique: StpEpisodeRow[] = [];
  for (const row of rows) {
    if (seen.has(row.ep)) continue;
    seen.add(row.ep);
    unique.push(row);
  }
  return sortStpEpisodeRows(unique).map((row) => {
    const title = stpEpisodeTitle(row.ep, row.label);
    const unopenable =
      row.unopenable === true || isLegacyFallbackId(row.showSlug);
    return {
      id: stpEpisodeId(row.showSlug, row.ep),
      slug: row.showSlug,
      ep: row.ep,
      title,
      originalName: `${title}.mp4`,
      ...(row.label !== undefined ? { label: row.label } : {}),
      servers: [...row.servers],
      hasHx: row.hasHx,
      hasKp: row.hasKp,
      isNew: row.isNew === true,
      ...(unopenable ? { unopenable: true } : {}),
    };
  });
}

export function stpShowToDriveItem(
  row: StpShowRow,
  newEpisodeCount = 0,
): DriveItem {
  const coverUrl =
    row.coverPath !== undefined ? stpCoverUrl(row.coverPath) : null;
  return {
    id: stpShowFolderId(row.slug),
    title: row.title,
    isFolder: true,
    sourceKind: "sieutamphim",
    parentId: STP_ROOT_ID,
    ...(row.lastmod !== undefined ? { modifiedTime: row.lastmod } : {}),
    ...(coverUrl !== null ? { coverUrl } : {}),
    capabilities: { ...STP_CAPABILITIES },
    ...(newEpisodeCount > 0 ? { stpNewCount: newEpisodeCount } : {}),
  };
}

export function stpEpisodeToDriveItem(
  display: StpEpisodeDisplay,
  parentId: string,
  parentName: string,
): DriveItem {
  const artist = display.servers.join(" • ");
  return {
    id: display.id,
    title: display.title,
    isFolder: false,
    mimeType: STP_VIDEO_MIME,
    sourceKind: "sieutamphim",
    parentId,
    capabilities: { ...STP_CAPABILITIES },
    trackInfo: {
      id: display.id,
      title: display.title,
      artist,
      streamUrl: "",
      source: "sieutamphim",
      mimeType: STP_VIDEO_MIME,
      originalName: display.originalName,
      parentId,
      parentName,
      ...(display.unopenable === true ? { sourceUnavailable: true } : {}),
      stp: {
        slug: display.slug,
        ep: display.ep,
        ...(display.label !== undefined ? { label: display.label } : {}),
        servers: [...display.servers],
        hasHx: display.hasHx,
        hasKp: display.hasKp,
        ...(display.isNew ? { isNew: true } : {}),
      },
    },
  };
}
