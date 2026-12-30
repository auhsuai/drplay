import type { HhpandaEpisodeRow, HhpandaShowRow } from "../db/db";
import type { DriveItem } from "../types";
import { buildHhpandaCoverUrl } from "./hhpandaCovers";
import {
  HHPANDA_CAPABILITIES,
  HHPANDA_ROOT_ID,
  hhpandaEpisodeId,
  hhpandaShowFolderId,
} from "./hhpandaRoot";

export const HHPANDA_VIDEO_MIME = "video/mp4";
export const HHPANDA_VIETSUB_LABEL = "Vietsub";
export const HHPANDA_THUYET_MINH_LABEL = "Thuyết Minh";

export type HhpandaEpisodeSource = {
  sv: 1 | 2;
  /** Opaque Rust-side episode/source ID. */
  id: string;
};

export type HhpandaEpisodeDisplay = {
  id: string;
  slug: string;
  ep: string;
  title: string;
  originalName: string;
  label?: string | undefined;
  audioLabels: string[];
  hasVietsub: boolean;
  hasThuyetMinh: boolean;
  isNew: boolean;
  sources: HhpandaEpisodeSource[];
};

function episodeNumbers(ep: string): number[] {
  const matches = ep.match(/\d+/g);
  if (matches === null) return [];
  return matches.map((part) => Number(part));
}

function compareEpisodeNumbers(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/**
 * Natural ascending order by the leading episode number (plus any trailing
 * numeric segment), falling back to a stable code-point order for non-numeric
 * episode keys.
 */
export function sortHhpandaEpisodeRows<T extends { ep: string }>(
  rows: readonly T[],
): T[] {
  return rows
    .map((row, index) => ({ row, index, nums: episodeNumbers(row.ep) }))
    .sort((a, b) => {
      const aHas = a.nums.length > 0;
      const bHas = b.nums.length > 0;
      if (aHas && bHas) {
        const diff = compareEpisodeNumbers(a.nums, b.nums);
        if (diff !== 0) return diff;
      } else if (aHas !== bHas) {
        return aHas ? -1 : 1;
      }
      if (a.row.ep < b.row.ep) return -1;
      if (a.row.ep > b.row.ep) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}

export function hhpandaEpisodeTitle(ep: string, label?: string | null): string {
  const trimmed = label?.trim() ?? "";
  if (trimmed !== "") return trimmed;
  const raw = ep.startsWith("tap-") ? ep.slice(4) : ep;
  return `Tập ${raw}`;
}

/**
 * Groups flat per-(ep, sv) rows into one UI episode per `ep`. sv1 = Vietsub,
 * sv2 = Thuyết Minh; a single sv row still renders one episode.
 */
export function groupHhpandaEpisodeRows(
  rows: readonly HhpandaEpisodeRow[],
): HhpandaEpisodeDisplay[] {
  const byEp = new Map<string, HhpandaEpisodeRow[]>();
  for (const row of rows) {
    const list = byEp.get(row.ep);
    if (list === undefined) byEp.set(row.ep, [row]);
    else list.push(row);
  }
  const groups = sortHhpandaEpisodeRows(
    Array.from(byEp.entries()).map(([ep, epRows]) => ({ ep, epRows })),
  );
  return groups.map(({ ep, epRows }) => {
    const sorted = [...epRows].sort((a, b) => a.sv - b.sv);
    const firstLabel = sorted.find(
      (row) => typeof row.label === "string" && row.label.trim() !== "",
    )?.label;
    const title = hhpandaEpisodeTitle(ep, firstLabel);
    const sources: HhpandaEpisodeSource[] = sorted.map((row) => ({
      sv: row.sv,
      id: row.sourceId,
    }));
    const hasVietsub = sources.some((source) => source.sv === 1);
    const hasThuyetMinh = sources.some((source) => source.sv === 2);
    const audioLabels = [
      ...(hasVietsub ? [HHPANDA_VIETSUB_LABEL] : []),
      ...(hasThuyetMinh ? [HHPANDA_THUYET_MINH_LABEL] : []),
    ];
    const slug = sorted[0]?.showSlug ?? "";
    const isNew = sorted.some((row) => row.isNew === true);
    return {
      id: hhpandaEpisodeId(slug, ep),
      slug,
      ep,
      title,
      originalName: `${title}.mp4`,
      ...(firstLabel !== undefined ? { label: firstLabel } : {}),
      audioLabels,
      hasVietsub,
      hasThuyetMinh,
      isNew,
      sources,
    };
  });
}

export function hhpandaShowToDriveItem(
  row: HhpandaShowRow,
  newEpisodeCount = 0,
): DriveItem {
  const coverUrl =
    row.coverPath !== undefined ? buildHhpandaCoverUrl(row.coverPath) : null;
  return {
    id: hhpandaShowFolderId(row.slug),
    title: row.title,
    isFolder: true,
    sourceKind: "hhpanda",
    parentId: HHPANDA_ROOT_ID,
    ...(row.modified !== undefined ? { modifiedTime: row.modified } : {}),
    ...(coverUrl !== null ? { coverUrl } : {}),
    capabilities: { ...HHPANDA_CAPABILITIES },
    ...(newEpisodeCount > 0 ? { hhpandaNewCount: newEpisodeCount } : {}),
  };
}

export function hhpandaEpisodeToDriveItem(
  display: HhpandaEpisodeDisplay,
  parentId: string,
  parentName: string,
): DriveItem {
  const artist = display.audioLabels.join(" • ");
  return {
    id: display.id,
    title: display.title,
    isFolder: false,
    mimeType: HHPANDA_VIDEO_MIME,
    sourceKind: "hhpanda",
    parentId,
    capabilities: { ...HHPANDA_CAPABILITIES },
    trackInfo: {
      id: display.id,
      title: display.title,
      artist,
      streamUrl: "",
      source: "hhpanda",
      mimeType: HHPANDA_VIDEO_MIME,
      originalName: display.originalName,
      parentId,
      parentName,
      hhpanda: {
        slug: display.slug,
        ep: display.ep,
        ...(display.label !== undefined ? { label: display.label } : {}),
        ...(display.isNew ? { isNew: true } : {}),
        sources: display.sources,
      },
    },
  };
}
