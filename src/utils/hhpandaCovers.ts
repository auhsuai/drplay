// Permanent show covers: Rust downloads the cover by opaque show ID and saves
// it under app data; Dexie remembers only the local path (which itself carries
// the opaque ID, never the source slug/URL) and the UI builds the drplay:// URL.
import type { HhpandaShowRow } from "../db/types";
import { createSemaphore } from "./asyncLimit";
import { drplayProtocolUrl } from "./drplayProtocol";
import { HhpandaApiError, hhpandaCacheCover } from "./hhpandaApi";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { updateHhpandaShowCoverPath } from "./hhpandaIndex";

export const HHPANDA_COVER_CONCURRENCY = 4;
const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

const coverSemaphore = createSemaphore(HHPANDA_COVER_CONCURRENCY);
const inFlight = new Map<string, Promise<string | null>>();
// Permanent 404/410 misses for this app session, keyed by opaque show ID.
const coverNotFound = new Set<string>();

export type HhpandaCoverCandidate = Pick<
  HhpandaShowRow,
  "slug" | "hasCover" | "coverPath"
>;

/** Display URL for a Rust coverPath; null for an empty path. */
export function buildHhpandaCoverUrl(coverPath: string): string | null {
  const trimmed = coverPath.trim();
  if (trimmed === "") return null;
  return drplayProtocolUrl(
    `v1-cover?path=${encodeURIComponent(trimmed)}`,
  );
}

/**
 * Ensures the cover file for `id` exists on disk and returns its local path.
 * Gate off / invalid input returns null without touching Tauri. Concurrent
 * calls for one show share a single invocation; app-wide concurrency is
 * bounded by HHPANDA_COVER_CONCURRENCY. Never rejects.
 */
export function ensureHhpandaCoverCached(
  id: string,
): Promise<string | null> {
  if (!isHhpandaGateEnabled()) return Promise.resolve(null);
  if (!OPAQUE_ID_PATTERN.test(id)) return Promise.resolve(null);
  if (coverNotFound.has(id)) return Promise.resolve(null);
  const existing = inFlight.get(id);
  if (existing !== undefined) return existing;
  const flight = coverSemaphore
    .run(async () => {
      try {
        const path = await hhpandaCacheCover(id);
        return path.trim() === "" ? null : path;
      } catch (error: unknown) {
        if (error instanceof HhpandaApiError && error.kind === "cover_not_found") {
          coverNotFound.add(id);
          return null;
        }
        return null;
      }
    })
    .finally(() => {
      inFlight.delete(id);
    });
  inFlight.set(id, flight);
  return flight;
}

/**
 * Background fill for listed shows: rows without `coverPath` and with a cover
 * get downloaded (bounded queue) and persisted to Dexie. One failure never
 * blocks others.
 */
export async function cacheHhpandaCoversForShows(
  accountId: string,
  shows: readonly HhpandaCoverCandidate[],
): Promise<void> {
  if (!isHhpandaGateEnabled()) return;
  const tasks: Promise<void>[] = [];
  for (const show of shows) {
    if (show.coverPath !== undefined && show.coverPath.trim() !== "") continue;
    if (show.hasCover !== true) continue;
    tasks.push(
      ensureHhpandaCoverCached(show.slug).then(async (path) => {
        if (path === null) return;
        try {
          await updateHhpandaShowCoverPath(accountId, show.slug, path);
        } catch {
          // hhpandaIndex already logged the Dexie failure.
        }
      }),
    );
  }
  if (tasks.length === 0) return;
  await Promise.allSettled(tasks);
}
