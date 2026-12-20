import MiniSearch from "minisearch";
import { normalizeText } from "../../utils/normalizeText";
import { metadataRowPrefix } from "../../utils/metadata/cacheKeys";
import type { CachedMetadata } from "../../utils/metadata/types";
import { isRealCacheEntry } from "../../utils/metadata/pipelineHelpers";
import type {
  DriveFile,
  MetadataCacheRow,
  TelegramTrackRow,
} from "../../db/db";
import {
  mapTelegramTrackRow,
  TELEGRAM_TRACK_CAPABILITIES,
} from "../../utils/telegramTrackMapping";
import {
  ARTIST_BOOST,
  NAME_BOOST,
  TITLE_BOOST,
} from "./constants";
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

export function buildSearchIndex(
  files: DriveFile[],
  realMetadata: ReadonlyMap<string, CachedMetadata>,
  telegramTracks: readonly TelegramTrackRow[] = [],
): MiniSearch<SearchDoc> {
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
      "modifiedTime",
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
    if (f.modifiedTime !== undefined) doc.modifiedTime = f.modifiedTime;
    if (f.resourceKey !== undefined) doc.resourceKey = f.resourceKey;
    // title/artist come ONLY from real metadata and only for files — folders
    // are never decorated, even if a stray metadata row exists for them.
    if (!f.isFolder) {
      const meta = realMetadata.get(f.id);
      if (meta) {
        doc.title = meta.title;
        doc.artist = meta.artist;
      }
    }
    return doc;
  });

  const usedIds = new Set(docs.map((doc) => doc.id));
  const seenTelegramIds = new Set<string>();
  for (const row of telegramTracks) {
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
    docs.push(doc);
  }

  index.addAll(docs);
  return index;
}
