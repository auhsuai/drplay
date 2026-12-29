// Permanent HHPanda show covers: download via Rust hhpanda_cache_cover (saved
// under app data hhpanda-covers and never deleted), remember the local path on
// the Dexie row, and build the drplay:// asset URL the <img> renders.
import type { HhpandaShowRow } from "../db/types";
import { createSemaphore } from "./asyncLimit";
import { drplayProtocolUrl } from "./drplayProtocol";
import { HhpandaApiError, hhpandaCacheCover } from "./hhpandaApi";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { updateHhpandaShowCoverPath } from "./hhpandaIndex";

export const HHPANDA_COVER_CONCURRENCY = 4;
const SLUG_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
const ALLOWED_THUMBNAIL_HOSTS = new Set(["hhpanda.st", "www.hhpanda.st"]);

const coverSemaphore = createSemaphore(HHPANDA_COVER_CONCURRENCY);
const inFlight = new Map<string, Promise<string | null>>();
// Permanent 404/410 misses for this app session, keyed by slug+URL so a new
// poster URL can still be retried. Kept in memory (no Dexie schema change).
const coverNotFound = new Set<string>();

export type HhpandaCoverCandidate = Pick<
  HhpandaShowRow,
  "slug" | "thumbnail" | "coverPath"
>;

/** Display URL for a Rust coverPath; null for an empty path. */
export function buildHhpandaCoverUrl(coverPath: string): string | null {
  const trimmed = coverPath.trim();
  if (trimmed === "") return null;
  return drplayProtocolUrl(
    `hhpanda-cover?path=${encodeURIComponent(trimmed)}`,
  );
}

/** Mirrors the Rust allowlist so bad URLs never reach the invoke boundary. */
export function isHhpandaThumbnailUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed === "") return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "https:" &&
      ALLOWED_THUMBNAIL_HOSTS.has(parsed.hostname.toLowerCase()) &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

/**
 * Ensures the cover file for `slug` exists on disk and returns its local path.
 * Gate off / invalid input returns null without touching Tauri. Concurrent
 * calls for one slug share a single invocation; app-wide concurrency is
 * bounded by HHPANDA_COVER_CONCURRENCY. Never rejects.
 */
export function ensureHhpandaCoverCached(
  slug: string,
  url: string,
): Promise<string | null> {
  if (!isHhpandaGateEnabled()) return Promise.resolve(null);
  if (!SLUG_PATTERN.test(slug) || !isHhpandaThumbnailUrl(url)) {
    return Promise.resolve(null);
  }
  const missKey = `${slug}\u0000${url}`;
  if (coverNotFound.has(missKey)) return Promise.resolve(null);
  const existing = inFlight.get(slug);
  if (existing !== undefined) return existing;
  const flight = coverSemaphore
    .run(async () => {
      try {
        const path = await hhpandaCacheCover(slug, url);
        return path.trim() === "" ? null : path;
      } catch (error: unknown) {
        // 404/410: permanent miss, already logged at debug Rust-side; mark it
        // so later listing snapshots never invoke/log it again this session.
        if (error instanceof HhpandaApiError && error.kind === "cover_not_found") {
          coverNotFound.add(missKey);
          return null;
        }
        // hhpandaCacheCover already logged `hhpanda-cache-cover-failed:<kind>`
        // via captureError without the URL; keep the queue moving.
        return null;
      }
    })
    .finally(() => {
      inFlight.delete(slug);
    });
  inFlight.set(slug, flight);
  return flight;
}

/**
 * Background fill for listed shows: rows without `coverPath` and with a valid
 * thumbnail get downloaded (bounded queue) and persisted to Dexie; rows that
 * already have a coverPath are skipped. One show failing never blocks others.
 */
export async function cacheHhpandaCoversForShows(
  accountId: string,
  shows: readonly HhpandaCoverCandidate[],
): Promise<void> {
  if (!isHhpandaGateEnabled()) return;
  const tasks: Promise<void>[] = [];
  for (const show of shows) {
    if (show.coverPath !== undefined && show.coverPath.trim() !== "") continue;
    const thumbnail = show.thumbnail;
    if (thumbnail === undefined || !isHhpandaThumbnailUrl(thumbnail)) continue;
    tasks.push(
      ensureHhpandaCoverCached(show.slug, thumbnail).then(async (path) => {
        if (path === null) return;
        try {
          await updateHhpandaShowCoverPath(accountId, show.slug, path);
        } catch {
          // hhpandaIndex already logged the Dexie failure; the file on disk
          // stays permanent and the next listing pass retries the DB write.
        }
      }),
    );
  }
  if (tasks.length === 0) return;
  await Promise.allSettled(tasks);
}
