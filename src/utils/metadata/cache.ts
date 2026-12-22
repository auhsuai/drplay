import { db } from "../../db/db";
import { captureError } from "../errorLog";
import {
  CACHE_VERSION,
  FRESH_WRITE_WINDOW_MS,
  FULL_PICTURE_MEM_BYTES_MAX,
  FULL_PICTURE_MEM_ENTRIES_MAX,
  FULL_PERSIST_MAX_BYTES,
  MAX_LRU_CACHE,
  MAX_MEM_CACHE,
  METADATA_LRU_KEY,
  META_MODULE,
  V_PLACEHOLDER,
} from "./constants";
import { metadataRowKey, metadataRowPrefix } from "./cacheKeys";
import { clearNetworkCooldown } from "./cooldown";
import { isCacheIdentityMatch } from "./identity";
import type { CacheEntry, CachedMetadata, MetadataFileIdentity } from "./types";

// 6 điểm log trong file dùng chung một shape { level, source: META_MODULE,
// message } — gom về đây để source chỉ được khai một chỗ; message do
// call-site compose (kèm classifyMetaError khi có error object).
const logMeta = (level: "warn" | "error", message: string): void =>
  void captureError({ level, source: META_MODULE, message });

export function classifyMetaError(err: unknown): {
  name: string;
  message: string;
} {
  if (err instanceof Error) {
    return { name: err.name, message: err.message };
  }
  return { name: "UnknownError", message: String(err) };
}

let lruKeys: string[] = [];
try {
  // Non-browser runtimes (node tests/SSR) have no localStorage — skipping the
  // read keeps a ReferenceError from turning into a spurious lru-load-failed
  // warn on every module import. In a browser the branch is identical to the
  // unguarded read: getItem/parse failures still fall through to the catch.
  const stored =
    typeof localStorage !== "undefined"
      ? localStorage.getItem(METADATA_LRU_KEY)
      : null;
  if (stored) {
    const parsed: unknown = JSON.parse(stored);
    if (Array.isArray(parsed)) {
      // Keep only string keys; non-string junk in a stored array is dropped
      // (lruKeys is a string[] — assigning raw would be unsound).
      lruKeys = parsed.filter(
        (k: unknown): k is string => typeof k === "string",
      );
    }
  }
} catch (e: unknown) {
  // fire-and-forget: logging must not throw in this module-init sync path
  // (captureError never rejects — it swallows failures internally).
  logMeta("warn", `lru-load-failed: ${classifyMetaError(e).message}`);
}

// Shared LRU helpers: `touchLruKeys` moves `id` to the back (most-recently
// written goes last), `evictLruKeys` shifts the oldest entry while
// `shouldEvict` holds. lruKeys (IDB) and mem metadataCache use these helpers;
// fullPictureCache mirrors the same write-LRU ordering natively via Map
// delete+set. The per-cache differences live in the onEvict callback.
function touchLruKeys(keys: string[], id: string): void {
  keys.splice(0, keys.length, ...keys.filter((k) => k !== id), id);
}

function evictLruKeys(
  keys: string[],
  shouldEvict: () => boolean,
  onEvict: (id: string) => void,
): void {
  while (shouldEvict()) {
    const oldest = keys.shift();
    // shouldEvict may stay true with an empty array (e.g. a byte budget the
    // remaining entries can never satisfy) — break instead of spinning.
    if (oldest === undefined) break;
    onEvict(oldest);
  }
}

function updateLRU(key: string) {
  touchLruKeys(lruKeys, key);

  evictLruKeys(
    lruKeys,
    () => lruKeys.length > MAX_LRU_CACHE,
    (oldest) => {
      db.metadataCache.delete(oldest).catch((e: unknown) => {
        logMeta("error", `lru-delete-failed: ${classifyMetaError(e).message}`);
      });
    },
  );

  try {
    localStorage.setItem(METADATA_LRU_KEY, JSON.stringify(lruKeys));
  } catch (e: unknown) {
    // fire-and-forget: logging must not throw in this sync path (captureError
    // never rejects — it swallows failures internally).
    logMeta("warn", `lru-save-failed: ${classifyMetaError(e).message}`);
  }
}

export async function getCacheEntry(
  key: string,
): Promise<CacheEntry | undefined> {
  const row = await db.metadataCache.get(key);
  const entry = row?.entry;
  if (isCacheEntry(entry) && entry.version === CACHE_VERSION) {
    return entry;
  }
  return undefined;
}

/**
 * True when the failure is "this realm has NO IndexedDB at all" (Dexie throws
 * `MissingAPIError` when `indexedDB` is undefined: jsdom/happy-dom tests, SSR).
 * That is an ENVIRONMENT fact, not an application failure: there is simply no
 * persisted cache to probe. Logging it would emit a warn on every player mount
 * in jsdom and drown the real warnings (the app itself always runs inside the
 * Tauri WebView, which has IndexedDB).
 */
function isMissingIndexedDbError(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    "name" in e &&
    (e as { name?: unknown }).name === "MissingAPIError"
  );
}

/**
 * True when a persisted metadata row exists for `fileId` (current account).
 *
 * Primary-KEY existence only: `count()` on the `:id` index answers "is there a
 * row" without deserializing the entry payload (no cover bytes, no JSON
 * clone), so it is cheap enough for a per-mount gate. It deliberately does NOT
 * validate the envelope version / TTL / size — the real read
 * (parse.readCachedEntry) owns those decisions; this probe only answers
 * "worth fetching without waiting for playback?".
 *
 * A DB failure resolves to `false`: the caller then takes its conservative
 * path (wait for first-audio / the fallback window) instead of losing the
 * fetch entirely. Never throws.
 */
export async function hasCachedRow(fileId: string): Promise<boolean> {
  try {
    const count = await db.metadataCache
      .where(":id")
      .equals(metadataRowKey(fileId))
      .count();
    return count > 0;
  } catch (e: unknown) {
    // No IndexedDB realm = no cache. Silent by design (see the helper above):
    // this is not a failure the user or a developer can act on, and the caller
    // already degrades correctly to `false`.
    if (isMissingIndexedDbError(e)) return false;
    // fileId only — the account email lives inside the row key, never logged.
    logMeta(
      "warn",
      `idb-has-row-failed (fileId=${fileId}): ${classifyMetaError(e).message}`,
    );
    return false;
  }
}

// Shape guard for a cached row: a row whose version happens to match but whose
// payload is garbage (e.g. data: {} or a string from a partial write) is a
// MISS, not a hit — validates the full entry before trusting it. The optional
// full-picture bytes are validated too: a truthy non-Uint8Array (NaN byte
// accounting in the LRU budget) or an empty array (a 0-byte cover the UI
// cannot fall back from) makes the whole row corrupt, so the caller refetches
// instead of consuming it.
function isCacheEntry(u: unknown): u is CacheEntry {
  if (typeof u !== "object" || u === null) return false;
  const entry = u as Record<string, unknown>;
  const data = entry.data;
  if (typeof data !== "object" || data === null) return false;
  const meta = data as Record<string, unknown>;
  if (typeof entry.version !== "number") return false;
  if (typeof meta.v !== "number") return false;
  if (typeof entry.ts !== "number") return false;
  const full = meta.pictureDataFull;
  return full === null || (full instanceof Uint8Array && full.byteLength > 0);
}

export async function putCacheEntry(
  key: string,
  entry: CacheEntry,
): Promise<void> {
  await db.metadataCache.put({ key, entry });
}

export const metadataCache = new Map<string, CachedMetadata>();
const memCacheKeys: string[] = [];

// Map.get carries the true nullability in its type (CachedMetadata | undefined)
// so guards below are checked by the compiler instead of by comment.
//
// The memory map stays keyed by the BARE fileId (see cacheTrackMetadata): many
// readers outside the pipeline (playback's streamUnplayable gate, the
// useTrackMetadata defer gate, the public `metadataCache` export) read it
// directly by fileId, so switching the key to `fileId|size` would silently
// drop the flag they rely on. The SIZE problem is solved on the read side
// instead (A2): a caller that knows the real byte size must not be served an
// entry that was stored for a DIFFERENT size — Drive can replace a file's
// content under the same id (re-upload), and that entry's title/cover/duration
// belong to another version. Such a read is a MISS, so the caller re-fetches.
//
// Tolerance is deliberate and mirrors parse.readCachedEntry:
// - caller size unknown (undefined / 0) -> serve whatever is cached;
// - entry without a size (legacy/placeholder row) -> serve it (it cannot
//   prove a version either, but the IDB size guard owns that decision);
// - entry size !== caller size -> MISS.
export function getMemCacheEntry(
  fileId: string,
  size?: number,
  identity?: MetadataFileIdentity,
): CachedMetadata | undefined {
  const entry = metadataCache.get(fileId);
  if (!entry) return undefined;
  const expected: MetadataFileIdentity = { ...identity };
  if (expected.size === undefined && size !== undefined) {
    expected.size = size;
  }
  if (!isCacheIdentityMatch(entry, expected, { requireSize: false })) {
    return undefined;
  }
  return entry;
}

export function setMetadataCache(fileId: string, entry: CachedMetadata) {
  touchLruKeys(memCacheKeys, fileId);
  metadataCache.set(fileId, entry);
  evictLruKeys(
    memCacheKeys,
    () => memCacheKeys.length > MAX_MEM_CACHE,
    (oldest) => {
      // Map.delete physically removes the key, preserving the memory bound.
      metadataCache.delete(oldest);
    },
  );
}

export function cacheTrackMetadata(
  fileId: string,
  entry: CachedMetadata,
): CachedMetadata {
  // Memory cache NEVER holds full bytes (the dedicated LRU is their owner).
  const stored: CachedMetadata = { ...entry, pictureDataFull: null };
  setMetadataCache(fileId, stored);
  // IDB persists the full variant for any format up to FULL_PERSIST_MAX_BYTES:
  // after a restart the persisted bytes seed the LRU so large surfaces render
  // sharp immediately. Oversized fulls stay memory-only so IDB cannot balloon.
  const idbEntry: CachedMetadata = canPersistFullPicture(entry)
    ? { ...stored, pictureDataFull: entry.pictureDataFull }
    : stored;
  // IDB key is ACCOUNT-SCOPED (C11): `${prefix}${email}_${fileId}`. The memory
  // cache below stays keyed by the bare fileId — many readers (SongCard,
  // NowPlaying, TrackInfo, cover repair) read the mem map directly by fileId,
  // and an account switch wipes the mem layers before any other account can
  // read them (clearAllMetadataCache / wipePersistedMetadataCache).
  setCache(metadataRowKey(fileId), idbEntry).catch((e: unknown) => {
    logMeta("warn", `cache-set-failed: ${classifyMetaError(e).message}`);
  });
  return entry;
}

function canPersistFullPicture(entry: CachedMetadata): boolean {
  // Format-agnostic: PNG/WebP originals persist alongside JPEG fulls; only the
  // byte cap bounds IDB growth.
  return (
    entry.pictureDataFull !== null &&
    entry.pictureDataFull.byteLength <= FULL_PERSIST_MAX_BYTES
  );
}

const fullPictureCache = new Map<string, Uint8Array>();
let fullPictureBytes = 0;

export function setFullPictureCache(fileId: string, data: Uint8Array): void {
  // Subtraction is safe without a has() guard: a miss reads undefined → ?? 0.
  fullPictureBytes -= fullPictureCache.get(fileId)?.byteLength ?? 0;
  // delete+set is the Map-native write-touch: the key re-inserts at the tail,
  // making the oldest entry the one at the head (iteration order).
  fullPictureCache.delete(fileId);
  fullPictureCache.set(fileId, data);
  fullPictureBytes += data.byteLength;
  evictFullPictures();
}

function evictFullPictures(): void {
  while (
    fullPictureCache.size > FULL_PICTURE_MEM_ENTRIES_MAX ||
    fullPictureBytes > FULL_PICTURE_MEM_BYTES_MAX
  ) {
    const oldest = fullPictureCache.keys().next().value;
    // shouldEvict may stay true with an empty Map (e.g. a byte budget the
    // remaining entries can never satisfy) — break instead of spinning.
    if (oldest === undefined) break;
    const removed = fullPictureCache.get(oldest);
    if (removed) fullPictureBytes -= removed.byteLength;
    fullPictureCache.delete(oldest);
  }
}

/**
 * Returns the cached full-size cover for a fileId, or null. S4 (full cover
 * viewer) reads through this; cache-hit paths merge the value onto the entry.
 */
export function getFullPictureData(fileId: string): Uint8Array | null {
  return fullPictureCache.get(fileId) ?? null;
}

/**
 * Merges the memory LRU's full picture onto a cached entry WITHOUT writing it
 * into the mem/IDB cache (the LRU is the single owner of full bytes, so
 * eviction can free them). Returns the same reference when there is no full
 * picture — callers relying on cache-hit reference identity keep it.
 */
export function mergeFullPicture(
  fileId: string,
  entry: CachedMetadata,
): CachedMetadata {
  const full = fullPictureCache.get(fileId);
  if (!full || entry.pictureDataFull === full) return entry;
  return { ...entry, pictureDataFull: full };
}

/**
 * Re-reads the persisted full picture for `fileId` and re-seeds the memory LRU.
 * Used by full-display surfaces after an LRU eviction (the memory entry holds
 * only the thumb): returns the full bytes, or null when the row is absent,
 * stale, a different file version, or IDB is unavailable/failed. Never throws.
 */
export async function rehydrateFullPictureFromIdb(
  fileId: string,
  identity?: MetadataFileIdentity,
): Promise<Uint8Array | null> {
  try {
    const cached = await getCacheEntry(metadataRowKey(fileId));
    if (!cached) return null;
    if (identity && !isCacheIdentityMatch(cached.data, identity)) return null;
    const full = cached.data.pictureDataFull;
    if (!(full instanceof Uint8Array) || full.byteLength === 0) return null;
    setFullPictureCache(fileId, full);
    return full;
  } catch (e: unknown) {
    // No IndexedDB realm = nothing persisted to rehydrate. Silent by design,
    // matching hasCachedRow/readCachedEntry.
    if (isMissingIndexedDbError(e)) return null;
    logMeta(
      "warn",
      `idb-rehydrate-full-failed (fileId=${fileId}): ${classifyMetaError(e).message}`,
    );
    return null;
  }
}

let cacheGeneration = 0;

// Mem-layer teardown shared by clearAllMetadataCache (memory-only reset) and
// wipePersistedMetadataCache (account-boundary wipe). Bumping cacheGeneration
// also drops any in-flight setCache put/updateLRU, so no stale row can be
// resurrected into IDB/localStorage after a clear/wipe has started.
function clearMemMetadataCaches(): void {
  cacheGeneration++;
  metadataCache.clear();
  memCacheKeys.length = 0;
  lruKeys = [];
  fullPictureCache.clear();
  fullPictureBytes = 0;
  // A cleared cache is a CLEAN state: the per-file network cooldowns (set by
  // fetchPipeline on a real network failure) must go too, or files that failed
  // once stay placeholder-blocked up to METADATA_NETWORK_COOLDOWN_MS despite
  // the user's explicit full reset.
  clearNetworkCooldown();
}

export function clearAllMetadataCache(): void {
  clearMemMetadataCaches();
}

/**
 * Account-boundary wipe (logout): metadataCache IDB rows are keyed
 * `metadata_<email>_<fileId>` (C11 — the table has no userEmail column of its
 * own), so user A's rows are unreachable from user B's account WITHOUT a wipe:
 * every read/write goes through cacheKeys.metadataRowKey(). This wipe is
 * therefore no longer the ONLY line of defence — it is the cleanup half that
 * keeps a logged-out account's rows from sitting on disk until the LRU evicts
 * them.
 *
 * It clears the mem layers (via clearAllMetadataCache semantics) + the
 * persisted localStorage LRU list + all metadataCache rows in IndexedDB
 * (Table.clear) best-effort: individual failures are logged and never reject —
 * logout must proceed.
 */
export async function wipePersistedMetadataCache(): Promise<void> {
  clearMemMetadataCaches();

  // Drop the persisted LRU bookkeeping BEFORE deleting the rows so an
  // interrupted wipe never leaves a key list pointing at deleted rows.
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(METADATA_LRU_KEY);
    }
  } catch (e: unknown) {
    logMeta("warn", `lru-wipe-failed: ${classifyMetaError(e).message}`);
  }

  try {
    // Dexie's canonical "delete every row in this store" — no intermediate
    // primary-key array to materialize before a selective bulkDelete.
    await db.metadataCache.clear();
  } catch (e: unknown) {
    // Logged, not rethrown: fire-and-forget callers treat resolution as "wipe
    // finished", and a failed clear is recoverable (rows are cache).
    logMeta(
      "error",
      `metadata-idb-wipe-failed: ${classifyMetaError(e).message}`,
    );
  }
}

/**
 * Per-account metadata wipe used when disconnecting one source while another
 * stays connected: only rows keyed `metadata_<userEmail>_*` are removed so the
 * remaining account's cache is untouched.
 */
export async function wipePersistedMetadataCacheForUser(
  userEmail: string,
): Promise<void> {
  const prefix = metadataRowPrefix(userEmail);
  let remainingKeys: string[] = [];
  try {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(METADATA_LRU_KEY);
      const parsed: unknown = stored ? JSON.parse(stored) : null;
      const keys = Array.isArray(parsed)
        ? parsed.filter((k: unknown): k is string => typeof k === "string")
        : [...lruKeys];
      remainingKeys = keys.filter((key) => !key.startsWith(prefix));
    }
  } catch (e: unknown) {
    logMeta("warn", `lru-read-failed: ${classifyMetaError(e).message}`);
  }
  clearMemMetadataCaches();
  lruKeys = remainingKeys;

  try {
    if (typeof localStorage !== "undefined") {
      if (remainingKeys.length === 0) {
        localStorage.removeItem(METADATA_LRU_KEY);
      } else {
        localStorage.setItem(METADATA_LRU_KEY, JSON.stringify(remainingKeys));
      }
    }
  } catch (e: unknown) {
    logMeta("warn", `lru-wipe-failed: ${classifyMetaError(e).message}`);
  }

  try {
    await db.metadataCache.where("key").startsWith(prefix).delete();
  } catch (e: unknown) {
    logMeta(
      "error",
      `metadata-idb-wipe-failed: ${classifyMetaError(e).message}`,
    );
  }
}

// Rank used by setCache to order writes. Raw data.v must NOT be compared
// directly: placeholders (v >= V_PLACEHOLDER) sort numerically above real
// parses (v = REAL_METADATA_VERSION), so a placeholder could clobber a real
// row and a stored v9 row could block real parses forever. Real always wins
// over placeholder; among same-rank entries the fresh-write window decides.
const PLACEHOLDER_RANK = -1;

function scoreOf(entry: CachedMetadata): number {
  // Parity with searchEngine.isRealCacheEntry: any v < V_PLACEHOLDER is a
  // real parse, everything else is a placeholder.
  return entry.v < V_PLACEHOLDER ? entry.v : PLACEHOLDER_RANK;
}

export async function setCache(
  key: string,
  newEntry: CachedMetadata,
): Promise<void> {
  const genAtStart = cacheGeneration;
  const existing = await getCacheEntry(key);
  if (genAtStart !== cacheGeneration) return;

  const newScore = scoreOf(newEntry);
  const oldScore = existing ? scoreOf(existing.data) : PLACEHOLDER_RANK;

  if (existing && oldScore > newScore) return;
  if (
    existing &&
    oldScore === newScore &&
    existing.ts > Date.now() - FRESH_WRITE_WINDOW_MS
  )
    return;

  await putCacheEntry(key, {
    version: CACHE_VERSION,
    data: newEntry,
    ts: Date.now(),
  });
  // Same TOCTOU as the get-side guard: clearAllMetadataCache() may bump the
  // generation while this put is in flight. Touching the LRU now would
  // resurrect the key into localStorage/bookkeeping AFTER the user's clear,
  // so re-check before updateLRU (the stale row itself, if it landed past the
  // clear's IDB delete, stays orphaned bookkeeping-wise until the next clear).
  if (genAtStart !== cacheGeneration) return;
  updateLRU(key);
}
