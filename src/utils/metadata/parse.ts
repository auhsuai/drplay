import {
  classifyMetaError,
  getCacheEntry,
  mergeFullPicture,
  setFullPictureCache,
  setMetadataCache,
} from "./cache";
import { metadataRowKey } from "./cacheKeys";
import { METADATA_CACHE_TTL_MS } from "./constants";
import { isCacheIdentityMatch } from "./identity";
import { logMetaWarn } from "./pipelineHelpers";
import type { CachedMetadata, MetadataFileIdentity } from "./types";

/**
 * Result of a persisted-cache lookup.
 * - `entry`: the cached metadata (fresh or stale).
 * - `stale`: the row is older than METADATA_CACHE_TTL_MS. It is still
 *   returned (rendering the old title/cover beats an empty card), and the
 *   caller revalidates it in the background — stale-while-revalidate (B8).
 */
export interface CachedMetadataLookup {
  entry: CachedMetadata;
  stale: boolean;
}

// A row is stale once its write is older than the TTL. A non-finite / bogus
// timestamp (corrupt row) counts as STALE so the row gets refreshed instead of
// being trusted forever.
function isStaleRow(ts: number): boolean {
  return !Number.isFinite(ts) || Date.now() - ts > METADATA_CACHE_TTL_MS;
}

/**
 * Reads the persisted metadata row for a fileId.
 *
 * Returns null (a MISS) in three cases:
 * 1. forceNetwork — the caller is explicitly going to the network.
 * 2. no usable row (missing / stale cache version / corrupt envelope).
 * 3. SIZE MISMATCH: the caller knows the file's byte size and the cached row
 *    was parsed for a different size. Drive can replace a file's content under
 *    the same id (re-upload), and the tags/cover/duration then belong to a
 *    different audio file — a miss forces a re-parse. A row WITHOUT a size is
 *    also a mismatch: it cannot prove it describes this version of the file
 *    (no legacy `metadata_<id>` row can even be read here anymore, see C11).
 *
 * A stale row is a HIT with `stale: true` (see isStaleRow).
 */
export async function readCachedEntry(
  fileId: string,
  forceNetwork: boolean,
  size?: number,
  identity?: MetadataFileIdentity,
): Promise<CachedMetadataLookup | null> {
  // 1. IDB Check
  if (!forceNetwork) {
    try {
      // Account-scoped key (C11): another account's row for the same fileId
      // lives under a DIFFERENT primary key, so it can never be served here.
      const cached = await getCacheEntry(metadataRowKey(fileId));
      if (!cached) return null;

      // Identity guard (C16 + Phase 8): size/md5/modifiedTime must match the
      // file version the caller describes. Checked BEFORE the mem/LRU seeding
      // below so a row for another version cannot leak into this session's
      // in-memory layers either.
      const expected: MetadataFileIdentity = { ...identity };
      if (expected.size === undefined && size !== undefined) {
        expected.size = size;
      }
      if (!isCacheIdentityMatch(cached.data, expected)) {
        return null;
      }

      let cachedData = cached.data;
      if (cachedData.pictureDataFull) {
        // Restart path: seed the memory LRU from the persisted full picture so
        // large surfaces render sharp immediately. The mem entry still stays
        // full-free — the LRU is the single owner of full bytes (the seeded
        // value is re-attached by mergeFullPicture below).
        // A corrupt row (isCacheEntry guards only the envelope) must not
        // poison the LRU: a non-Uint8Array value has no byteLength (NaN
        // byte accounting) and an empty array renders a 0-byte cover
        // instead of falling back to the thumb — seed only real bytes,
        // then drop the field either way.
        if (
          cachedData.pictureDataFull instanceof Uint8Array &&
          cachedData.pictureDataFull.byteLength > 0
        ) {
          setFullPictureCache(fileId, cachedData.pictureDataFull);
        }
        cachedData = { ...cachedData, pictureDataFull: null };
      }
      setMetadataCache(fileId, cachedData);
      return {
        entry: mergeFullPicture(fileId, cachedData),
        stale: isStaleRow(cached.ts),
      };
    } catch (e: unknown) {
      await logMetaWarn(
        `idb-read-failed (fileId=${fileId}): ${classifyMetaError(e).message}`,
      );
    }
  }

  return null;
}
