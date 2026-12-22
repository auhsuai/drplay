import type { DriveFile, TelegramTrackRow } from "../db/db";
import type { DriveItem } from "../types";
import type { CachedMetadata } from "../utils/metadata";
import { classifyMediaKind } from "../utils/mediaKind";
import {
  parseTelegramTopicFolderId,
  telegramRootId,
} from "../utils/telegramTrackMapping";
import { rootSource, type RootFolder } from "../utils/rootFolders";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import {
  filterableItemFromDriveFile,
  filterableItemFromTelegramRow,
  fileExtension,
} from "./filterAdapter";
import type { FilterItemContext } from "./filterAdapter";
import { evaluateCompiledFilter, IMAGE_EXTENSIONS } from "./filters";
import type { CompiledFilter, FilterableItem } from "./filters";

export interface DisplayFilterData {
  readonly accountId: string;
  readonly roots: readonly RootFolder[];
  readonly files: readonly DriveFile[];
  readonly metadata: ReadonlyMap<string, CachedMetadata>;
  readonly playCounts: ReadonlyMap<string, number>;
  readonly recentTracks: ReadonlyMap<string, number>;
  readonly telegramTracks: readonly TelegramTrackRow[];
}

export interface DisplayFilterEvaluation {
  readonly compiled: CompiledFilter;
  readonly nowMs: number;
  readonly currentFolderId: string;
  readonly roots: readonly RootFolder[];
  readonly rootById: ReadonlyMap<string, RootFolder>;
  readonly filesById: ReadonlyMap<string, DriveFile>;
  readonly currentFolderIds: ReadonlySet<string>;
  readonly driveItems: ReadonlyMap<string, FilterableItem>;
  readonly telegramItems: ReadonlyMap<string, FilterableItem>;
  readonly matchedDriveIds: ReadonlySet<string>;
  readonly retainedDriveFolderIds: ReadonlySet<string>;
  readonly loadedDriveFolderIds: ReadonlySet<string>;
  readonly matchedTelegramIds: ReadonlySet<string>;
  readonly retainedTelegramTopicKeys: ReadonlySet<string>;
  readonly loadedTelegramTopicKeys: ReadonlySet<string>;
  readonly retainedTelegramRootIds: ReadonlySet<string>;
  readonly loadedTelegramRootIds: ReadonlySet<string>;
}

function isActive(compiled: CompiledFilter): boolean {
  return compiled.conditions.length > 0;
}

function finitePositive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function hasCoverBytes(value: Uint8Array | null | undefined): boolean {
  return value instanceof Uint8Array && value.byteLength > 0;
}

function withMetadata(
  base: FilterableItem,
  meta: CachedMetadata | undefined,
): FilterableItem {
  if (meta === undefined) return base;
  const title = meta.title.trim();
  const artist = meta.artist.trim();
  const album = meta.album?.trim();
  const genre = meta.genre?.trim();
  const year = finitePositive(meta.year);
  const duration = finitePositive(meta.duration);
  const bitrate = finitePositive(meta.bitrate);
  const bitDepth = finitePositive(meta.bitDepth);
  const sampleRate = finitePositive(meta.sampleRate);
  const hasCover =
    hasCoverBytes(meta.pictureData) || hasCoverBytes(meta.pictureDataFull);
  return {
    ...base,
    ...(title !== "" ? { title } : {}),
    ...(artist !== "" ? { artist } : {}),
    ...(album !== undefined && album !== "" ? { album } : {}),
    ...(genre !== undefined && genre !== "" ? { genre } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(duration !== undefined ? { durationSecs: duration } : {}),
    ...(bitrate !== undefined ? { bitrate: Math.round(bitrate / 1000) } : {}),
    ...(bitDepth !== undefined ? { bitDepth } : {}),
    ...(sampleRate !== undefined ? { sampleRate } : {}),
    hasCover,
  };
}

function withHistory(
  base: FilterableItem,
  publicId: string,
  isTelegram: boolean,
  playCounts: ReadonlyMap<string, number>,
  recentTracks: ReadonlyMap<string, number>,
): FilterableItem {
  const key = isTelegram ? `telegram:${publicId}` : publicId;
  const count = playCounts.get(key);
  const recent =
    recentTracks.get(key) ??
    (isTelegram ? undefined : recentTracks.get(`shared:${publicId}`));
  return {
    ...base,
    playCount: count ?? 0,
    watched: (count ?? 0) > 0 || recent !== undefined,
    ...(recent !== undefined ? { lastPlayedAt: recent } : {}),
  };
}

function resolveRootForFile(
  file: DriveFile,
  fileById: ReadonlyMap<string, DriveFile>,
  rootById: ReadonlyMap<string, RootFolder>,
): RootFolder | undefined {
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

function buildChildrenMap(
  files: readonly DriveFile[],
): Map<string, Set<string>> {
  const children = new Map<string, Set<string>>();
  for (const file of files) {
    if (file.parentId === "" || file.parentId === file.id) continue;
    const set = children.get(file.parentId);
    if (set !== undefined) set.add(file.id);
    else children.set(file.parentId, new Set([file.id]));
  }
  return children;
}

function collectDescendants(
  childrenByParent: Map<string, Set<string>>,
  folderId: string,
): Set<string> {
  const visited = new Set<string>();
  if (folderId === "" || folderId === VIRTUAL_ROOT_ID) return visited;
  const queue: string[] = [];
  const direct = childrenByParent.get(folderId);
  if (direct !== undefined) {
    for (const child of direct) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) continue;
    const children = childrenByParent.get(current);
    if (children === undefined) continue;
    for (const child of children) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  return visited;
}

function telegramRootFor(
  row: TelegramTrackRow,
  roots: readonly RootFolder[],
  rootById: ReadonlyMap<string, RootFolder>,
): RootFolder | undefined {
  const displayRootId = telegramRootId(row.peerId);
  return (
    rootById.get(displayRootId) ??
    roots.find(
      (root) =>
        rootSource(root) === "telegram" && root.telegramPeerId === row.peerId,
    )
  );
}

function isTelegramRowInCurrentFolder(
  row: TelegramTrackRow,
  topicId: number | undefined,
  currentFolderId: string,
  root: RootFolder | undefined,
): boolean {
  if (currentFolderId === "" || currentFolderId === VIRTUAL_ROOT_ID)
    return false;
  const topicRef = parseTelegramTopicFolderId(currentFolderId);
  if (topicRef !== null) {
    return row.peerId === topicRef.peerId && topicId === topicRef.topicId;
  }
  if (root !== undefined && root.id === currentFolderId) return true;
  return currentFolderId === telegramRootId(row.peerId);
}

function topicKey(peerId: string, topicId: number): string {
  return `${peerId}:${String(topicId)}`;
}

export function buildDisplayFilterEvaluation(
  data: DisplayFilterData,
  compiled: CompiledFilter,
  context: { readonly currentFolderId: string; readonly nowMs?: number },
): DisplayFilterEvaluation {
  const nowMs = context.nowMs ?? Date.now();
  const currentFolderId = context.currentFolderId;
  const roots = data.roots;
  const rootById = new Map(roots.map((root) => [root.id, root]));
  const ownerFiles = data.files.filter(
    (file) => file.userEmail === data.accountId && !file.trashed,
  );
  const filesById = new Map(ownerFiles.map((file) => [file.id, file]));
  const childrenByParent = buildChildrenMap(ownerFiles);
  const currentFolderIds = collectDescendants(
    childrenByParent,
    currentFolderId,
  );

  const driveItems = new Map<string, FilterableItem>();
  const matchedDriveIds = new Set<string>();
  const loadedDriveFolderIds = new Set<string>();
  for (const file of ownerFiles) {
    loadedDriveFolderIds.add(file.parentId);
    const root = resolveRootForFile(file, filesById, rootById);
    const filterContext: FilterItemContext = {
      source: root === undefined ? "google" : rootSource(root),
      inLibrary: root !== undefined,
      inCurrentFolder: currentFolderIds.has(file.id),
      ...(root !== undefined ? { rootId: root.id, rootName: root.name } : {}),
    };
    let item = filterableItemFromDriveFile(file, filterContext);
    if (!file.isFolder) {
      item = withMetadata(item, data.metadata.get(file.id));
      item = withHistory(
        item,
        file.id,
        false,
        data.playCounts,
        data.recentTracks,
      );
    }
    driveItems.set(file.id, item);
    if (
      isActive(compiled) &&
      evaluateCompiledFilter(compiled, item, { nowMs }).matched
    ) {
      matchedDriveIds.add(file.id);
    }
  }

  const retainedDriveFolderIds = new Set<string>();
  if (isActive(compiled)) {
    for (const matchedId of matchedDriveIds) {
      const seen = new Set<string>();
      let cursor = filesById.get(matchedId);
      while (cursor !== undefined) {
        const parentId = cursor.parentId;
        if (parentId === "" || seen.has(parentId)) break;
        seen.add(parentId);
        retainedDriveFolderIds.add(parentId);
        cursor = filesById.get(parentId);
      }
    }
  }

  const telegramItems = new Map<string, FilterableItem>();
  const matchedTelegramIds = new Set<string>();
  const retainedTelegramTopicKeys = new Set<string>();
  const loadedTelegramTopicKeys = new Set<string>();
  const retainedTelegramRootIds = new Set<string>();
  const loadedTelegramRootIds = new Set<string>();
  for (const row of data.telegramTracks) {
    if (row.accountId !== data.accountId) continue;
    const root = telegramRootFor(row, roots, rootById);
    const rootId = root?.id ?? telegramRootId(row.peerId);
    loadedTelegramRootIds.add(rootId);
    const topicId =
      typeof row.topicId === "number" && row.topicId > 0
        ? row.topicId
        : undefined;
    const base = filterableItemFromTelegramRow(row, {
      source: "telegram",
      inLibrary: root !== undefined,
      inCurrentFolder: isTelegramRowInCurrentFolder(
        row,
        topicId,
        currentFolderId,
        root,
      ),
      rootId,
      ...(root !== undefined ? { rootName: root.name } : {}),
    });
    const publicId = base.id;
    const item = withHistory(
      base,
      publicId,
      true,
      data.playCounts,
      data.recentTracks,
    );
    telegramItems.set(publicId, item);
    if (topicId !== undefined) {
      loadedTelegramTopicKeys.add(topicKey(row.peerId, topicId));
    }
    if (
      isActive(compiled) &&
      evaluateCompiledFilter(compiled, item, { nowMs }).matched
    ) {
      matchedTelegramIds.add(publicId);
      retainedTelegramRootIds.add(rootId);
      if (topicId !== undefined) {
        retainedTelegramTopicKeys.add(topicKey(row.peerId, topicId));
      }
    }
  }

  return {
    compiled,
    nowMs,
    currentFolderId,
    roots,
    rootById,
    filesById,
    currentFolderIds,
    driveItems,
    telegramItems,
    matchedDriveIds,
    retainedDriveFolderIds,
    loadedDriveFolderIds,
    matchedTelegramIds,
    retainedTelegramTopicKeys,
    loadedTelegramTopicKeys,
    retainedTelegramRootIds,
    loadedTelegramRootIds,
  };
}

function fallbackFileItem(
  item: DriveItem,
  evaluation: DisplayFilterEvaluation,
): FilterableItem {
  const name = item.trackInfo?.originalName ?? item.title;
  const extension = fileExtension(name);
  const mediaKind =
    extension !== undefined && IMAGE_EXTENSIONS.includes(extension)
      ? "image"
      : classifyMediaKind(name);
  const source = item.sourceKind ?? item.trackInfo?.source ?? "google";
  const root =
    rootByIdForItem(item, evaluation) ??
    (item.trackInfo?.parentId !== undefined
      ? resolveRootForId(item.trackInfo.parentId, evaluation)
      : undefined);
  const residual = item.trackInfo;
  return {
    id: item.id,
    name,
    title: item.title,
    ...(residual !== undefined && residual.artist !== ""
      ? { artist: residual.artist }
      : {}),
    extension,
    mediaKind,
    isFolder: false,
    source,
    ...(root !== undefined ? { rootId: root.id, rootName: root.name } : {}),
    ...(root !== undefined ? { inLibrary: true } : {}),
    inCurrentFolder: evaluation.currentFolderIds.has(item.id),
    ...(item.size !== undefined ? { size: item.size } : {}),
    ...(item.modifiedTime !== undefined
      ? { modifiedTime: item.modifiedTime, modifiedAt: item.modifiedTime }
      : {}),
    ...(residual?.durationSecs !== undefined
      ? { durationSecs: residual.durationSecs }
      : {}),
  };
}

function resolveRootForId(
  id: string,
  evaluation: DisplayFilterEvaluation,
): RootFolder | undefined {
  const direct = evaluation.rootById.get(id);
  if (direct !== undefined) return direct;
  const file = evaluation.filesById.get(id);
  if (file !== undefined) {
    return resolveRootForFile(file, evaluation.filesById, evaluation.rootById);
  }
  return undefined;
}

function rootByIdForItem(
  item: DriveItem,
  evaluation: DisplayFilterEvaluation,
): RootFolder | undefined {
  const direct = evaluation.rootById.get(item.id);
  if (direct !== undefined) return direct;
  if (item.parentId !== undefined && item.parentId !== "") {
    const parent =
      evaluation.rootById.get(item.parentId) ??
      resolveRootForId(item.parentId, evaluation);
    if (parent !== undefined) return parent;
  }
  return resolveRootForId(item.id, evaluation);
}

function fallbackFolderItem(
  item: DriveItem,
  evaluation: DisplayFilterEvaluation,
): FilterableItem {
  const topicRef = parseTelegramTopicFolderId(item.id);
  if (topicRef !== null) {
    const root =
      evaluation.roots.find(
        (candidate) =>
          rootSource(candidate) === "telegram" &&
          candidate.telegramPeerId === topicRef.peerId,
      ) ?? evaluation.rootById.get(telegramRootId(topicRef.peerId));
    const rootId = root?.id ?? telegramRootId(topicRef.peerId);
    const parentId = root?.id ?? telegramRootId(topicRef.peerId);
    const parentTopic = parseTelegramTopicFolderId(evaluation.currentFolderId);
    const inCurrentFolder =
      parentTopic === null &&
      evaluation.currentFolderId !== "" &&
      evaluation.currentFolderId !== VIRTUAL_ROOT_ID &&
      evaluation.currentFolderId === parentId;
    return {
      id: item.id,
      name: item.title,
      isFolder: true,
      source: "telegram",
      rootId,
      ...(root !== undefined ? { rootName: root.name } : {}),
      inLibrary: root !== undefined,
      inCurrentFolder,
    };
  }
  const root = rootByIdForItem(item, evaluation);
  const source =
    root !== undefined
      ? rootSource(root)
      : (item.sourceKind ?? item.trackInfo?.source ?? "google");
  return {
    id: item.id,
    name: item.title,
    isFolder: true,
    source,
    ...(root !== undefined
      ? { rootId: root.id, rootName: root.name, inLibrary: true }
      : {}),
    inCurrentFolder:
      item.parentId !== undefined &&
      item.parentId === evaluation.currentFolderId,
  };
}

function itemForEvaluation(
  item: DriveItem,
  evaluation: DisplayFilterEvaluation,
): FilterableItem {
  const isTelegramItem =
    item.sourceKind === "telegram" || item.trackInfo?.source === "telegram";
  if (isTelegramItem) {
    const telegramId = item.trackInfo?.id ?? item.id;
    const telegram =
      evaluation.telegramItems.get(telegramId) ??
      evaluation.telegramItems.get(item.id);
    if (telegram !== undefined) return telegram;
  } else {
    const drive = evaluation.driveItems.get(item.id);
    if (drive !== undefined) return drive;
  }
  const telegramId = item.trackInfo?.id ?? item.id;
  const telegram =
    evaluation.telegramItems.get(telegramId) ??
    evaluation.telegramItems.get(item.id);
  if (telegram !== undefined) return telegram;
  const drive = evaluation.driveItems.get(item.id);
  if (drive !== undefined) return drive;
  return item.isFolder
    ? fallbackFolderItem(item, evaluation)
    : fallbackFileItem(item, evaluation);
}

function shouldKeepItem(
  item: DriveItem,
  evaluation: DisplayFilterEvaluation,
): boolean {
  const candidate = itemForEvaluation(item, evaluation);
  const selfMatched = evaluateCompiledFilter(evaluation.compiled, candidate, {
    nowMs: evaluation.nowMs,
  }).matched;
  if (!item.isFolder) return selfMatched;
  if (selfMatched) return true;

  const topicRef = parseTelegramTopicFolderId(item.id);
  if (topicRef !== null) {
    const key = topicKey(topicRef.peerId, topicRef.topicId);
    return (
      evaluation.retainedTelegramTopicKeys.has(key) ||
      !evaluation.loadedTelegramTopicKeys.has(key)
    );
  }

  const isTelegramRoot =
    item.sourceKind === "telegram" ||
    evaluation.roots.some(
      (root) => root.id === item.id && rootSource(root) === "telegram",
    );
  if (isTelegramRoot) {
    return (
      evaluation.retainedTelegramRootIds.has(item.id) ||
      !evaluation.loadedTelegramRootIds.has(item.id)
    );
  }

  return (
    evaluation.retainedDriveFolderIds.has(item.id) ||
    !evaluation.loadedDriveFolderIds.has(item.id)
  );
}

/**
 * Applies the display filter to a rendered listing/search result set. Files
 * stay only when they match; folders stay when they match themselves, contain
 * a matching loaded descendant, or have no loaded children yet (unloaded
 * on-demand hierarchy is kept conservatively so paths are never hidden).
 */
export function filterDriveItemsByDisplayFilter(
  items: readonly DriveItem[],
  evaluation: DisplayFilterEvaluation,
): DriveItem[] {
  if (!isActive(evaluation.compiled)) return [...items];
  return items.filter((item) => shouldKeepItem(item, evaluation));
}

export function isDisplayFilterActive(compiled: CompiledFilter): boolean {
  return isActive(compiled);
}
