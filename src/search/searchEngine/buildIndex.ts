import MiniSearch from "minisearch";
import { normalizeText } from "../../utils/normalizeText";
import { metadataRowPrefix } from "../../utils/metadata/cacheKeys";
import type { CachedMetadata } from "../../utils/metadata/types";
import { isRealCacheEntry } from "../../utils/metadata/pipelineHelpers";
import type {
  DriveFile,
  MetadataCacheRow,
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../../db/db";
import {
  mapTelegramTrackRow,
  TELEGRAM_TRACK_CAPABILITIES,
} from "../../utils/telegramTrackMapping";
import { isTelegramPartFileName } from "../../utils/telegramManifest";
import { ARTIST_BOOST, NAME_BOOST, TITLE_BOOST } from "./constants";
import type { SearchDoc } from "./types";

/**
 * Builds the fileId -> real-metadata map used to decorate search docs.
 *
 * `ownerEmail` (C11) is the account the index is being built for: metadata rows
 * are keyed `metadata_<email>_<fileId>`, so only rows under THIS owner's prefix
 * are accepted and the id is `key.slice(prefix.length)` — never a
 * `replace("metadata_", "")` and never a naive split, because an email's
 * local-part may itself contain "_".
 *
 * `null` (no account known — e.g. an owner-less rebuild) decorates NOTHING:
 * there is no "unscoped" metadata path left, which is exactly what used to leak
 * another account's titles into search results.
 */
export function loadRealMetadata(
  rows: MetadataCacheRow[],
  ownerEmail: string | null,
): Map<string, CachedMetadata> {
  const result = new Map<string, CachedMetadata>();
  if (ownerEmail === null) return result;
  const prefix = metadataRowPrefix(ownerEmail);
  for (const row of rows) {
    if (!isRealCacheEntry(row.entry)) continue;
    if (!row.key.startsWith(prefix)) continue;
    const fileId = row.key.slice(prefix.length);
    // An empty remainder is the owner prefix itself, not a file.
    if (fileId === "") continue;
    result.set(fileId, row.entry.data);
  }
  return result;
}

/** Owner-scoped play history passed to the index builder (Phase 2 filters). */
export interface SearchHistoryData {
  readonly playCounts: readonly PlayCountRow[];
  readonly recentTracks: readonly RecentTrackRow[];
}

interface HistoryMaps {
  readonly playCounts: ReadonlyMap<string, number>;
  readonly recentTracks: ReadonlyMap<string, RecentTrackRow>;
}

function buildHistoryMaps(history: SearchHistoryData): HistoryMaps {
  const playCounts = new Map<string, number>();
  for (const row of history.playCounts) {
    if (typeof row.id !== "string" || row.id === "") continue;
    if (
      typeof row.count === "number" &&
      Number.isFinite(row.count) &&
      row.count >= 0
    ) {
      playCounts.set(row.id, row.count);
    }
  }
  const recentTracks = new Map<string, RecentTrackRow>();
  for (const row of history.recentTracks) {
    if (typeof row.id !== "string" || row.id === "") continue;
    recentTracks.set(row.id, row);
  }
  return { playCounts, recentTracks };
}

function hasCoverBytes(value: Uint8Array | null | undefined): boolean {
  return value instanceof Uint8Array && value.byteLength > 0;
}

function applyMetadataFields(
  doc: SearchDoc,
  meta: CachedMetadata | undefined,
): void {
  if (meta === undefined) return;
  doc.title = meta.title;
  doc.artist = meta.artist;
  const album = meta.album?.trim();
  if (album !== undefined && album !== "") doc.album = album;
  const genre = meta.genre?.trim();
  if (genre !== undefined && genre !== "") doc.genre = genre;
  if (
    typeof meta.year === "number" &&
    Number.isFinite(meta.year) &&
    meta.year > 0
  ) {
    doc.year = meta.year;
  }
  if (
    typeof meta.duration === "number" &&
    Number.isFinite(meta.duration) &&
    meta.duration > 0
  ) {
    doc.durationSecs = meta.duration;
  }
  // music-metadata reports bits per second; filter bitrate unit is kbps.
  if (
    typeof meta.bitrate === "number" &&
    Number.isFinite(meta.bitrate) &&
    meta.bitrate > 0
  ) {
    doc.bitrate = Math.round(meta.bitrate / 1000);
  }
  if (
    typeof meta.bitDepth === "number" &&
    Number.isFinite(meta.bitDepth) &&
    meta.bitDepth > 0
  ) {
    doc.bitDepth = meta.bitDepth;
  }
  if (
    typeof meta.sampleRate === "number" &&
    Number.isFinite(meta.sampleRate) &&
    meta.sampleRate > 0
  ) {
    doc.sampleRate = meta.sampleRate;
  }
  const codec = meta.codec?.trim();
  if (codec !== undefined && codec !== "") doc.codec = codec;
  if (
    typeof meta.videoWidth === "number" &&
    Number.isFinite(meta.videoWidth) &&
    meta.videoWidth > 0
  ) {
    doc.videoWidth = meta.videoWidth;
  }
  if (
    typeof meta.videoHeight === "number" &&
    Number.isFinite(meta.videoHeight) &&
    meta.videoHeight > 0
  ) {
    doc.videoHeight = meta.videoHeight;
  }
  if (typeof meta.hasSubtitle === "boolean") {
    doc.hasSubtitle = meta.hasSubtitle;
  }
  doc.hasCover =
    hasCoverBytes(meta.pictureData) || hasCoverBytes(meta.pictureDataFull);
}

function applyHistory(
  doc: SearchDoc,
  maps: HistoryMaps,
  publicId: string,
  isTelegram: boolean,
): void {
  const key = isTelegram ? `telegram:${publicId}` : publicId;
  const count = maps.playCounts.get(key);
  const playCount =
    count !== undefined && Number.isFinite(count) && count >= 0 ? count : 0;
  doc.playCount = playCount;
  const recent =
    maps.recentTracks.get(key) ??
    (isTelegram ? undefined : maps.recentTracks.get(`shared:${publicId}`));
  if (recent !== undefined && Number.isFinite(recent.createdAt)) {
    doc.lastPlayedAt = recent.createdAt;
  }
  // No completion flag exists in history; `watched` means "played at least once".
  doc.watched = playCount > 0 || recent !== undefined;
}

export function buildSearchIndex(
  files: DriveFile[],
  realMetadata: ReadonlyMap<string, CachedMetadata>,
  telegramTracks: readonly TelegramTrackRow[] = [],
  history?: SearchHistoryData,
): MiniSearch<SearchDoc> {
  const historyMaps = history === undefined ? null : buildHistoryMaps(history);
  const index = new MiniSearch<SearchDoc>({
    idField: "id",
    fields: ["name", "title", "artist"],
    // title/artist are indexed AND stored: queryIndex must return the real
    // metadata title/artist on SearchHit (interface contract) and MiniSearch
    // exposes stored fields only through storeFields.
    storeFields: [
      "name",
      "isFolder",
      "parentId",
      "mimeType",
      "size",
      "createdTime",
      "modifiedTime",
      "md5Checksum",
      "title",
      "artist",
      "hitId",
      "resourceKey",
      "sourceKind",
      "source",
      "peerId",
      "messageId",
      "topicId",
      "durationSecs",
      "originalName",
      "capabilities",
      "album",
      "genre",
      "year",
      "bitrate",
      "bitDepth",
      "sampleRate",
      "codec",
      "videoWidth",
      "videoHeight",
      "hasSubtitle",
      "hasCover",
      "playCount",
      "lastPlayedAt",
      "watched",
    ],
    // v7 API: constructor-level `boost` no longer exists (v6 signature); it
    // lives in SearchOptions — set via `searchOptions` so the name > title >
    // artist priority applies to every search (merged under per-call options).
    searchOptions: {
      boost: { name: NAME_BOOST, title: TITLE_BOOST, artist: ARTIST_BOOST },
    },
    // Vietnamese normalization at both index and query time keeps them on the
    // same term space. null drops terms that normalized to nothing (e.g. a
    // lone combining mark) — MiniSearch skips falsy processTerm results.
    processTerm: (term) => normalizeText(term) || null,
  });

  const docs: SearchDoc[] = files.map((f) => {
    const doc: SearchDoc = {
      id: f.id,
      name: f.name,
      isFolder: f.isFolder,
      parentId: f.parentId,
      mimeType: f.mimeType,
    };
    // exactOptionalPropertyTypes: only write optional fields when defined.
    if (f.size !== undefined) doc.size = f.size;
    if (f.createdTime !== undefined) doc.createdTime = f.createdTime;
    if (f.modifiedTime !== undefined) doc.modifiedTime = f.modifiedTime;
    if (f.md5Checksum !== undefined) doc.md5Checksum = f.md5Checksum;
    if (f.resourceKey !== undefined) doc.resourceKey = f.resourceKey;
    // title/artist come ONLY from real metadata and only for files — folders
    // are never decorated, even if a stray metadata row exists for them.
    if (!f.isFolder) {
      applyMetadataFields(doc, realMetadata.get(f.id));
      if (historyMaps !== null) {
        applyHistory(doc, historyMaps, f.id, false);
      }
    }
    return doc;
  });

  const usedIds = new Set(docs.map((doc) => doc.id));
  const seenTelegramIds = new Set<string>();
  for (const row of telegramTracks) {
    if (isTelegramPartFileName(row.fileName)) continue;
    const display = mapTelegramTrackRow(row);
    if (seenTelegramIds.has(display.id)) continue;
    seenTelegramIds.add(display.id);
    // MiniSearch requires unique internal ids. Keep the public id stable, and
    // only disambiguate when a Drive file already owns the same raw id.
    let internalId = display.id;
    if (usedIds.has(internalId)) internalId = `telegram:${display.id}`;
    usedIds.add(internalId);
    const doc: SearchDoc = {
      id: internalId,
      hitId: display.id,
      name: display.originalName,
      isFolder: false,
      title: display.title,
      parentId: display.rootId,
      mimeType: "audio/mpeg",
      sourceKind: "telegram",
      source: "telegram",
      peerId: row.peerId,
      messageId: row.messageId,
      ...(display.topicId !== undefined ? { topicId: display.topicId } : {}),
      durationSecs: display.durationSecs,
      originalName: display.originalName,
      capabilities: { ...TELEGRAM_TRACK_CAPABILITIES },
    };
    if (display.artist !== "") doc.artist = display.artist;
    if (display.size !== undefined) doc.size = display.size;
    if (display.modifiedTime !== undefined)
      doc.modifiedTime = display.modifiedTime;
    applyMetadataFields(doc, realMetadata.get(display.id));
    if (historyMaps !== null) {
      applyHistory(doc, historyMaps, display.id, true);
    }
    docs.push(doc);
  }

  index.addAll(docs);
  return index;
}
