import { FIELD_IDS, IMAGE_EXTENSIONS, isFilterFieldUnknown } from "./filters";
import type {
  AvailableValue,
  AvailableValuesMap,
  FilterableItem,
  FilterFieldId,
} from "./filters";
import type { SearchDoc, SearchHit } from "./searchEngine";
import type { DriveFile, TelegramTrackRow } from "../db/db";
import type { MediaKind } from "../utils/mediaKind";
import { classifyMediaKind } from "../utils/mediaKind";
import { mapTelegramTrackRow } from "../utils/telegramTrackMapping";

/** Per-query scope/root context passed to the adapters. */
export interface FilterItemContext {
  readonly inLibrary?: boolean | undefined;
  readonly inCurrentFolder?: boolean | undefined;
  readonly rootId?: string | null | undefined;
  readonly rootName?: string | null | undefined;
  /** Raw source override (e.g. the owning root's RootSource). */
  readonly source?: string | null | undefined;
}

export function fileExtension(name: string): string | undefined {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return undefined;
  return name.slice(idx + 1).toLowerCase();
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function mediaKindFor(
  name: string,
  isFolder: boolean,
  mimeType?: string,
): MediaKind | "image" | undefined {
  if (isFolder) return undefined;
  const ext = fileExtension(name);
  if (ext !== undefined && IMAGE_EXTENSIONS.includes(ext)) return "image";
  if (mimeType !== undefined && mimeType.toLowerCase().startsWith("image/")) {
    return "image";
  }
  return classifyMediaKind(name);
}

function scopeSpread(context: FilterItemContext | undefined): {
  rootId?: string | null | undefined;
  rootName?: string | null | undefined;
  inLibrary?: boolean | undefined;
  inCurrentFolder?: boolean | undefined;
} {
  if (context === undefined) return {};
  return {
    ...(context.rootId !== undefined ? { rootId: context.rootId } : {}),
    ...(context.rootName !== undefined ? { rootName: context.rootName } : {}),
    ...(context.inLibrary !== undefined
      ? { inLibrary: context.inLibrary }
      : {}),
    ...(context.inCurrentFolder !== undefined
      ? { inCurrentFolder: context.inCurrentFolder }
      : {}),
  };
}

export function filterableItemFromDriveFile(
  file: DriveFile,
  context?: FilterItemContext,
): FilterableItem {
  return {
    id: file.id,
    name: file.name,
    extension: fileExtension(file.name),
    mediaKind: mediaKindFor(file.name, file.isFolder, file.mimeType),
    isFolder: file.isFolder,
    source: context?.source ?? "google",
    ...(file.size !== undefined ? { size: file.size } : {}),
    ...(file.createdTime !== undefined ? { addedAt: file.createdTime } : {}),
    ...(file.modifiedTime !== undefined
      ? { modifiedTime: file.modifiedTime, modifiedAt: file.modifiedTime }
      : {}),
    ...scopeSpread(context),
  };
}

export function filterableItemFromTelegramRow(
  row: TelegramTrackRow,
  context?: FilterItemContext,
): FilterableItem {
  const display = mapTelegramTrackRow(row);
  return {
    id: display.id,
    name: display.originalName,
    title: display.title,
    ...(display.artist !== "" ? { artist: display.artist } : {}),
    extension: fileExtension(display.originalName),
    mediaKind: "audio",
    isFolder: false,
    source: context?.source ?? "telegram",
    rootId: context?.rootId ?? display.rootId,
    ...(context?.rootName !== undefined ? { rootName: context.rootName } : {}),
    ...(context?.inLibrary !== undefined
      ? { inLibrary: context.inLibrary }
      : {}),
    ...(context?.inCurrentFolder !== undefined
      ? { inCurrentFolder: context.inCurrentFolder }
      : {}),
    durationSecs: display.durationSecs,
    ...(display.size !== undefined ? { size: display.size } : {}),
    ...(display.modifiedTime !== undefined
      ? { modifiedTime: display.modifiedTime, modifiedAt: display.modifiedTime }
      : {}),
  };
}

export function filterableItemFromSearchDoc(
  doc: SearchDoc,
  context?: FilterItemContext,
): FilterableItem {
  const publicId = doc.hitId ?? doc.id;
  const name = doc.name;
  return {
    id: publicId,
    name,
    ...(doc.title !== undefined ? { title: doc.title } : {}),
    ...(doc.artist !== undefined ? { artist: doc.artist } : {}),
    ...(doc.album !== undefined ? { album: doc.album } : {}),
    extension: fileExtension(doc.originalName ?? name),
    mediaKind: mediaKindFor(name, doc.isFolder, doc.mimeType),
    isFolder: doc.isFolder,
    source: context?.source ?? doc.source ?? doc.sourceKind ?? "google",
    ...scopeSpread(context),
    ...(doc.size !== undefined ? { size: doc.size } : {}),
    ...(doc.createdTime !== undefined ? { addedAt: doc.createdTime } : {}),
    ...(doc.modifiedTime !== undefined
      ? { modifiedTime: doc.modifiedTime, modifiedAt: doc.modifiedTime }
      : {}),
    ...(doc.durationSecs !== undefined
      ? { durationSecs: doc.durationSecs }
      : {}),
    ...(doc.bitrate !== undefined ? { bitrate: doc.bitrate } : {}),
    ...(doc.bitDepth !== undefined ? { bitDepth: doc.bitDepth } : {}),
    ...(doc.sampleRate !== undefined ? { sampleRate: doc.sampleRate } : {}),
    ...(doc.codec !== undefined ? { codec: doc.codec } : {}),
    ...(doc.videoWidth !== undefined ? { videoWidth: doc.videoWidth } : {}),
    ...(doc.videoHeight !== undefined ? { videoHeight: doc.videoHeight } : {}),
    ...(typeof doc.hasSubtitle === "boolean"
      ? { hasSubtitle: doc.hasSubtitle }
      : {}),
    ...(doc.year !== undefined ? { year: doc.year } : {}),
    ...(doc.genre !== undefined ? { genre: doc.genre } : {}),
    ...(doc.hasCover !== undefined ? { hasCover: doc.hasCover } : {}),
    ...(doc.playCount !== undefined ? { playCount: doc.playCount } : {}),
    ...(doc.lastPlayedAt !== undefined
      ? { lastPlayedAt: doc.lastPlayedAt }
      : {}),
    ...(doc.watched !== undefined ? { watched: doc.watched } : {}),
  };
}

export function filterableItemFromSearchHit(
  hit: SearchHit,
  context?: FilterItemContext,
): FilterableItem {
  return {
    id: hit.id,
    name: hit.name,
    title: hit.title,
    ...(hit.artist !== null ? { artist: hit.artist } : {}),
    extension: fileExtension(hit.originalName ?? hit.name),
    mediaKind: mediaKindFor(hit.name, hit.isFolder, hit.mimeType),
    isFolder: hit.isFolder,
    source: context?.source ?? hit.source ?? hit.sourceKind ?? "google",
    ...scopeSpread(context),
    ...(hit.size !== undefined ? { size: hit.size } : {}),
    ...(hit.createdTime !== undefined ? { addedAt: hit.createdTime } : {}),
    ...(hit.modifiedTime !== undefined
      ? { modifiedTime: hit.modifiedTime, modifiedAt: hit.modifiedTime }
      : {}),
    ...(hit.durationSecs !== undefined
      ? { durationSecs: hit.durationSecs }
      : {}),
  };
}

function storedString(
  stored: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = stored?.[key];
  return typeof value === "string" ? value : undefined;
}

function storedNumber(
  stored: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = stored?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function storedBoolean(
  stored: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = stored?.[key];
  return typeof value === "boolean" ? value : undefined;
}

export function filterableItemFromStoredFields(
  stored: Record<string, unknown> | undefined,
  fallbackId: string,
  context?: FilterItemContext,
): FilterableItem {
  const isFolder = stored?.isFolder === true;
  const name = storedString(stored, "name") ?? "";
  const title = storedString(stored, "title");
  const artist = storedString(stored, "artist");
  const originalName = storedString(stored, "originalName");
  const mimeType = storedString(stored, "mimeType");
  const sourceKind = storedString(stored, "sourceKind");
  const sourceField = storedString(stored, "source");
  return {
    id: storedString(stored, "hitId") ?? fallbackId,
    name,
    ...(title !== undefined ? { title } : {}),
    ...(artist !== undefined ? { artist } : {}),
    extension: fileExtension(originalName ?? name),
    mediaKind: mediaKindFor(name, isFolder, mimeType),
    isFolder,
    source: context?.source ?? sourceField ?? sourceKind ?? "google",
    ...scopeSpread(context),
    ...(storedNumber(stored, "size") !== undefined
      ? { size: storedNumber(stored, "size") }
      : {}),
    ...(storedString(stored, "createdTime") !== undefined
      ? { addedAt: storedString(stored, "createdTime") }
      : {}),
    ...(storedString(stored, "modifiedTime") !== undefined
      ? {
          modifiedTime: storedString(stored, "modifiedTime"),
          modifiedAt: storedString(stored, "modifiedTime"),
        }
      : {}),
    ...(storedNumber(stored, "durationSecs") !== undefined
      ? { durationSecs: storedNumber(stored, "durationSecs") }
      : {}),
    ...(storedNumber(stored, "bitrate") !== undefined
      ? { bitrate: storedNumber(stored, "bitrate") }
      : {}),
    ...(storedNumber(stored, "bitDepth") !== undefined
      ? { bitDepth: storedNumber(stored, "bitDepth") }
      : {}),
    ...(storedNumber(stored, "sampleRate") !== undefined
      ? { sampleRate: storedNumber(stored, "sampleRate") }
      : {}),
    ...(storedString(stored, "codec") !== undefined
      ? { codec: storedString(stored, "codec") }
      : {}),
    ...(storedNumber(stored, "videoWidth") !== undefined
      ? { videoWidth: storedNumber(stored, "videoWidth") }
      : {}),
    ...(storedNumber(stored, "videoHeight") !== undefined
      ? { videoHeight: storedNumber(stored, "videoHeight") }
      : {}),
    ...(storedBoolean(stored, "hasSubtitle") !== undefined
      ? { hasSubtitle: storedBoolean(stored, "hasSubtitle") }
      : {}),
    ...(storedString(stored, "album") !== undefined
      ? { album: storedString(stored, "album") }
      : {}),
    ...(storedString(stored, "genre") !== undefined
      ? { genre: storedString(stored, "genre") }
      : {}),
    ...(storedNumber(stored, "year") !== undefined
      ? { year: storedNumber(stored, "year") }
      : {}),
    ...(storedBoolean(stored, "hasCover") !== undefined
      ? { hasCover: storedBoolean(stored, "hasCover") }
      : {}),
    ...(storedNumber(stored, "playCount") !== undefined
      ? { playCount: storedNumber(stored, "playCount") }
      : {}),
    ...(storedNumber(stored, "lastPlayedAt") !== undefined
      ? { lastPlayedAt: storedNumber(stored, "lastPlayedAt") }
      : {}),
    ...(storedBoolean(stored, "watched") !== undefined
      ? { watched: storedBoolean(stored, "watched") }
      : {}),
  };
}

// ---- Available values for P5 suggestions (pure, main-thread) ----------------

function bump(
  map: Map<string, AvailableValue>,
  value: string,
  count = 1,
  label?: string,
): void {
  if (count <= 0) return;
  const existing = map.get(value);
  if (existing === undefined) {
    map.set(value, {
      value,
      ...(label !== undefined ? { label } : {}),
      count,
    });
  } else {
    map.set(value, { ...existing, count: (existing.count ?? 0) + count });
  }
}

function sourceToken(source: string | null | undefined): string | undefined {
  if (source === null || source === undefined) return undefined;
  const s = source.trim().toLowerCase();
  if (s === "google" || s === "drive") return "drive";
  if (s === "telegram" || s === "shared") return s;
  return undefined;
}

function bumpBoolean(
  map: Map<string, AvailableValue>,
  value: boolean | null | undefined,
): void {
  if (value === true) bump(map, "true");
  else if (value === false) bump(map, "false");
}

/**
 * Collects available filter values with item counts from the current result
 * set so the suggestion engine can offer real values later. Explicit unknown
 * counts use the same evaluator predicate as filtering, so a missing value
 * (unknown) stays distinct from a known false/zero value.
 */
export function collectAvailableFilterValues(
  items: readonly FilterableItem[],
  nowMs: number = Date.now(),
): AvailableValuesMap {
  const type = new Map<string, AvailableValue>();
  const source = new Map<string, AvailableValue>();
  const root = new Map<string, AvailableValue>();
  const scope = new Map<string, AvailableValue>();
  const codec = new Map<string, AvailableValue>();
  const artist = new Map<string, AvailableValue>();
  const album = new Map<string, AvailableValue>();
  const genre = new Map<string, AvailableValue>();
  const watched = new Map<string, AvailableValue>();
  const cover = new Map<string, AvailableValue>();
  const lyrics = new Map<string, AvailableValue>();
  const subtitle = new Map<string, AvailableValue>();
  const duplicate = new Map<string, AvailableValue>();
  const knownMaps: Partial<Record<FilterFieldId, Map<string, AvailableValue>>> =
    {
      type,
      source,
      root,
      scope,
      codec,
      artist,
      album,
      genre,
      watched,
      cover,
      lyrics,
      subtitle,
      duplicate,
    };
  const unknownCounts = new Map<FilterFieldId, number>();

  for (const item of items) {
    if (item.isFolder === true) {
      bump(type, "folder");
    } else {
      if (
        item.mediaKind === "audio" ||
        item.mediaKind === "video" ||
        item.mediaKind === "image"
      ) {
        bump(type, item.mediaKind);
      }
      const ext = nonEmptyString(item.extension)?.toLowerCase();
      if (ext !== undefined) bump(type, ext);
    }
    const src = sourceToken(item.source);
    if (src !== undefined) bump(source, src);
    const rootValue =
      nonEmptyString(item.rootName) ?? nonEmptyString(item.rootId);
    if (rootValue !== undefined) bump(root, rootValue);
    if (item.inLibrary === true) bump(scope, "library");
    if (item.inCurrentFolder === true) bump(scope, "folder");
    const codecValue = nonEmptyString(item.codec);
    if (codecValue !== undefined) bump(codec, codecValue.toLowerCase());
    const artistValue = nonEmptyString(item.artist);
    if (artistValue !== undefined) bump(artist, artistValue);
    const albumValue = nonEmptyString(item.album);
    if (albumValue !== undefined) bump(album, albumValue);
    const genreValue = nonEmptyString(item.genre);
    if (genreValue !== undefined) bump(genre, genreValue);

    bumpBoolean(watched, item.watched);
    bumpBoolean(cover, item.hasCover);
    bumpBoolean(lyrics, item.hasLyrics);
    bumpBoolean(subtitle, item.hasSubtitle);
    if (
      typeof item.duplicateCount === "number" &&
      Number.isFinite(item.duplicateCount)
    ) {
      bump(duplicate, item.duplicateCount > 1 ? "true" : "false");
    }
    for (const field of FIELD_IDS) {
      if (isFilterFieldUnknown(item, field, nowMs)) {
        unknownCounts.set(field, (unknownCounts.get(field) ?? 0) + 1);
      }
    }
  }

  const result: Partial<Record<FilterFieldId, readonly AvailableValue[]>> = {};
  for (const field of FIELD_IDS) {
    const map = knownMaps[field];
    const unknownCount = unknownCounts.get(field) ?? 0;
    if (unknownCount > 0) {
      const target = map ?? new Map<string, AvailableValue>();
      bump(target, "unknown", unknownCount);
      result[field] = [...target.values()];
    } else if (map !== undefined && map.size > 0) {
      result[field] = [...map.values()];
    }
  }
  return result;
}
