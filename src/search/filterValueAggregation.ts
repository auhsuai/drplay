import type {
  DriveFile,
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../db/db";
import type { CachedMetadata } from "../utils/metadata";
import { rootSource, type RootFolder } from "../utils/rootFolders";
import { isRootAllowedByHhpandaGate } from "../utils/hhpandaGate";
import { mapTelegramTrackRow } from "../utils/telegramTrackMapping";
import { isTelegramPartFileName } from "../utils/telegramManifest";
import {
  collectAvailableFilterValues,
  filterableItemFromDriveFile,
  filterableItemFromTelegramRow,
} from "./filterAdapter";
import { applyMetadataToFilterableItem } from "./filterableMetadata";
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
  const enriched = applyMetadataToFilterableItem(
    base,
    input.metadata.get(file.id),
  );
  const playCount = playCounts.get(file.id) ?? 0;
  const recent =
    recentTracks.get(file.id) ?? recentTracks.get(`shared:${file.id}`);
  return {
    ...enriched,
    playCount,
    watched: playCount > 0 || recent !== undefined,
    ...(recent !== undefined ? { lastPlayedAt: recent } : {}),
  };
}

export function buildAvailableFilterValues(
  input: BuildAvailableFilterValuesInput,
): AvailableValuesMap {
  const rootFolders = input.rootFolders.filter(isRootAllowedByHhpandaGate);
  const rootById = new Map(rootFolders.map((root) => [root.id, root]));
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
    const root = resolveDriveRoot(file, rootFolders, rootById, fileById);
    if (rootFolders.length > 0 && root === undefined) continue;
    items.push(driveItem(file, input, root, playCounts, recentTracks));
  }

  for (const row of input.telegramTracks) {
    if (row.accountId !== input.accountId) continue;
    if (isTelegramPartFileName(row.fileName)) continue;
    const display = mapTelegramTrackRow(row);
    const root =
      rootFolders.length === 0
        ? undefined
        : (rootById.get(display.rootId) ??
          rootFolders.find(
            (candidate) =>
              rootSource(candidate) === "telegram" &&
              candidate.telegramPeerId === row.peerId,
          ));
    if (rootFolders.length > 0 && root === undefined) continue;
    const base = filterableItemFromTelegramRow(row, {
      source: "telegram",
      inLibrary: root !== undefined,
      ...(root !== undefined ? { rootId: root.id, rootName: root.name } : {}),
    });
    const historyKey = `telegram:${display.id}`;
    const playCount = playCounts.get(historyKey) ?? 0;
    const recent = recentTracks.get(historyKey);
    const enriched = applyMetadataToFilterableItem(
      base,
      input.metadata.get(base.id) ?? input.metadata.get(historyKey),
    );
    items.push({
      ...enriched,
      playCount,
      watched: playCount > 0 || recent !== undefined,
      ...(recent !== undefined ? { lastPlayedAt: recent } : {}),
    });
  }

  return collectAvailableFilterValues(items);
}
