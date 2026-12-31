import type { Source3ShowRow } from "../db/types";
import { createSemaphore } from "./asyncLimit";
import { drplayProtocolUrl } from "./drplayProtocol";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { isCanonicalSource3ShowId } from "./sourceIds";
import { source3CacheCover, Source3ApiError } from "./source3Api";
import { updateSource3ShowCoverPath } from "./source3Index";

export const SOURCE3_COVER_CONCURRENCY = 4;

const coverSemaphore = createSemaphore(SOURCE3_COVER_CONCURRENCY);
const inFlight = new Map<string, Promise<string | null>>();
const coverNotFound = new Set<string>();

export type Source3CoverCandidate = Pick<
  Source3ShowRow,
  "slug" | "hasCover" | "coverPath"
>;

/** Display URL for a Rust coverPath; null for empty or raw-URL paths. */
export function source3CoverUrl(coverPath: string): string | null {
  const trimmed = coverPath.trim();
  if (trimmed === "" || /^https?:\/\//i.test(trimmed)) return null;
  return drplayProtocolUrl(`v3-cover?path=${encodeURIComponent(trimmed)}`);
}

/**
 * Ensures the cover file for `id` exists on disk and returns its local path.
 * Gate off / invalid input returns null without touching Tauri. Never rejects.
 */
export function ensureSource3CoverCached(id: string): Promise<string | null> {
  if (!isHhpandaGateEnabled()) return Promise.resolve(null);
  if (!isCanonicalSource3ShowId(id)) return Promise.resolve(null);
  if (coverNotFound.has(id)) return Promise.resolve(null);
  const existing = inFlight.get(id);
  if (existing !== undefined) return existing;
  const flight = coverSemaphore
    .run(async () => {
      try {
        const path = await source3CacheCover(id);
        const trimmed = path.trim();
        return trimmed === "" || /^https?:\/\//i.test(trimmed) ? null : trimmed;
      } catch (error: unknown) {
        if (error instanceof Source3ApiError && error.kind === "cover_not_found") {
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

/** Background fill for listed shows without a local coverPath. */
export async function cacheSource3CoversForShows(
  accountId: string,
  shows: readonly Source3CoverCandidate[],
): Promise<void> {
  if (!isHhpandaGateEnabled()) return;
  const tasks: Promise<void>[] = [];
  for (const show of shows) {
    if (show.coverPath !== undefined && show.coverPath.trim() !== "") continue;
    if (show.hasCover !== true) continue;
    tasks.push(
      ensureSource3CoverCached(show.slug).then(async (path) => {
        if (path === null) return;
        try {
          await updateSource3ShowCoverPath(accountId, show.slug, path);
        } catch {
          // source3Index already logged the Dexie failure.
        }
      }),
    );
  }
  if (tasks.length === 0) return;
  await Promise.allSettled(tasks);
}
