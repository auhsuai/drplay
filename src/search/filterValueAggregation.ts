import type {
  DriveFile,
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../db/db";
import type { CachedMetadata } from "../utils/metadata";
import { rootSource, type RootFolder } from "../utils/rootFolders";
import { mapTelegramTrackRow } from "../utils/telegramTrackMapping";
import {
  collectAvailableFilterValues,
  filterableItemFromDriveFile,
  filterableItemFromTelegramRow,
} from "./filterAdapter";
import type { AvailableValuesMap, FilterableItem } from "./filters";

export type FilterValuePlayCountRow = Pick<
  PlayCountRow,
  "id" | "count" | "userEmail"
>;

export type FilterValueRecentTrackRow = Pick<
  RecentTrackRow,
  "id" | "createdAt" | "userEmail"
>;

export interface BuildAvailableFilterValuesInput {
  readonly accountId: string;
  readonly files: readonly DriveFile[];
  readonly metadata: ReadonlyMap<string, CachedMetadata>;
  readonly telegramTracks: readonly TelegramTrackRow[];
  readonly playCounts: readonly FilterValuePlayCountRow[];
  readonly recentTracks?: readonly FilterValueRecentTrackRow[] | undefined;
  readonly rootFolders: readonly RootFolder[];
}

function hasCoverBytes(value: Uint8Array | null | undefined): boolean {
  return value instanceof Uint8Array && value.byteLength > 0;
}

function finitePositive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function resolveDriveRoot(
  file: DriveFile,
  rootFolders: readonly RootFolder[],
  rootById: ReadonlyMap<string, RootFolder>,
  fileById: ReadonlyMap<string, DriveFile>,
): RootFolder | undefined {
  if (rootFolders.length === 0) return undefined;
  const seen = new Set<string>();
  let cursor: DriveFile | undefined = file;
  while (cursor !== undefined && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    const direct = rootById.get(cursor.id);
    if (direct !== undefined) return direct;
    const parentRoot = rootById.get(cursor.parentId);
    if (parentRoot !== undefined) return parentRoot;
    cursor = fileById.get(cursor.parentId);
  }
  return undefined;
}

function driveItem(
  file: DriveFile,
  input: BuildAvailableFilterValuesInput,
  root: RootFolder | undefined,
  playCounts: ReadonlyMap<string, number>,
  recentTracks: ReadonlyMap<string, number>,
): FilterableItem {
  const source = root === undefined ? "google" : rootSource(root);
  const base = filterableItemFromDriveFile(file, {
    source,
    inLibrary: root !== undefined,
    ...(root !== undefined ? { rootId: root.id, rootName: root.name } : {}),
  });
  if (file.isFolder) return base;
  const meta = input.metadata.get(file.id);
  const cover =
    meta === undefined
      ? undefined
      : hasCoverBytes(meta.pictureData) || hasCoverBytes(meta.pictureDataFull);
  const duration = finitePositive(meta?.duration);
  const bitrate = finitePositive(meta?.bitrate);
  const bitDepth = finitePositive(meta?.bitDepth);
  const sampleRate = finitePositive(meta?.sampleRate);
  const year = finitePositive(meta?.year);
  const album = meta?.album?.trim();
  const genre = meta?.genre?.trim();
  const artist = meta?.artist.trim();
  const playCount = playCounts.get(file.id) ?? 0;
  const recent =
    recentTracks.get(file.id) ?? recentTracks.get(`shared:${file.id}`);
  return {
    ...base,
    ...(artist !== undefined && artist !== "" ? { artist } : {}),
    ...(album !== undefined && album !== "" ? { album } : {}),
    ...(genre !== undefined && genre !== "" ? { genre } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(duration !== undefined ? { durationSecs: duration } : {}),
    ...(bitrate !== undefined ? { bitrate: Math.round(bitrate / 1000) } : {}),
    ...(bitDepth !== undefined ? { bitDepth } : {}),
    ...(sampleRate !== undefined ? { sampleRate } : {}),
    ...(cover !== undefined ? { hasCover: cover } : {}),
    playCount,
    watched: playCount > 0 || recent !== undefined,
    ...(recent !== undefined ? { lastPlayedAt: recent } : {}),
  };
}

export function buildAvailableFilterValues(
  input: BuildAvailableFilterValuesInput,
): AvailableValuesMap {
  const rootById = new Map(input.rootFolders.map((root) => [root.id, root]));
  const ownerFiles = input.files.filter(
    (file) => file.userEmail === input.accountId && !file.trashed,
  );
  const fileById = new Map(ownerFiles.map((file) => [file.id, file]));
  const playCounts = new Map<string, number>();
  for (const row of input.playCounts) {
    if (row.userEmail !== input.accountId) continue;
    if (
      typeof row.id === "string" &&
      row.id !== "" &&
      typeof row.count === "number" &&
      Number.isFinite(row.count) &&
      row.count >= 0
    ) {
      playCounts.set(row.id, row.count);
    }
  }
  const recentTracks = new Map<string, number>();
  for (const row of input.recentTracks ?? []) {
    if (row.userEmail !== input.accountId) continue;
    if (
      typeof row.id === "string" &&
      row.id !== "" &&
      typeof row.createdAt === "number" &&
      Number.isFinite(row.createdAt)
    ) {
      recentTracks.set(row.id, row.createdAt);
    }
  }

  const items: FilterableItem[] = [];
  for (const file of ownerFiles) {
    const root = resolveDriveRoot(file, input.rootFolders, rootById, fileById);
    if (input.rootFolders.length > 0 && root === undefined) continue;
    items.push(driveItem(file, input, root, playCounts, recentTracks));
  }

  for (const row of input.telegramTracks) {
    if (row.accountId !== input.accountId) continue;
    const display = mapTelegramTrackRow(row);
    const root =
      input.rootFolders.length === 0
        ? undefined
        : (rootById.get(display.rootId) ??
          input.rootFolders.find(
            (candidate) =>
              rootSource(candidate) === "telegram" &&
              candidate.telegramPeerId === row.peerId,
          ));
    if (input.rootFolders.length > 0 && root === undefined) continue;
    const base = filterableItemFromTelegramRow(row, {
      source: "telegram",
      inLibrary: root !== undefined,
      ...(root !== undefined ? { rootId: root.id, rootName: root.name } : {}),
    });
    const historyKey = `telegram:${display.id}`;
    const playCount = playCounts.get(historyKey) ?? 0;
    const recent = recentTracks.get(historyKey);
    items.push({
      ...base,
      playCount,
      watched: playCount > 0 || recent !== undefined,
      ...(recent !== undefined ? { lastPlayedAt: recent } : {}),
    });
  }

  return collectAvailableFilterValues(items);
}
