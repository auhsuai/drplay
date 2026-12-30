// Permanent show posters: Rust downloads the poster by opaque show ID and
// saves it under app data; Dexie remembers only the local path (opaque ID file
// name from Rust), and the UI builds the drplay:// URL.
import type { StpShowRow } from "../db/types";
import { createSemaphore } from "./asyncLimit";
import { drplayProtocolUrl } from "./drplayProtocol";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { sieutamphimCacheCover, StpApiError } from "./sieutamphimApi";
import { updateStpShowCoverPath } from "./sieutamphimIndex";

export const STP_COVER_CONCURRENCY = 4;
const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

const coverSemaphore = createSemaphore(STP_COVER_CONCURRENCY);
const inFlight = new Map<string, Promise<string | null>>();
const coverNotFound = new Set<string>();

export type StpCoverCandidate = Pick<
  StpShowRow,
  "slug" | "hasCover" | "coverPath"
>;

/** Display URL for a Rust coverPath; null for an empty path. */
export function stpCoverUrl(coverPath: string): string | null {
  const trimmed = coverPath.trim();
  if (trimmed === "") return null;
  return drplayProtocolUrl(`v2-cover?path=${encodeURIComponent(trimmed)}`);
}

/**
 * Ensures the cover file for `id` exists on disk and returns its local path.
 * Gate off / invalid input returns null without touching Tauri. Never rejects.
 */
export function ensureStpCoverCached(id: string): Promise<string | null> {
  if (!isHhpandaGateEnabled()) return Promise.resolve(null);
  if (!OPAQUE_ID_PATTERN.test(id)) return Promise.resolve(null);
  if (coverNotFound.has(id)) return Promise.resolve(null);
  const existing = inFlight.get(id);
  if (existing !== undefined) return existing;
  const flight = coverSemaphore
    .run(async () => {
      try {
        const path = await sieutamphimCacheCover(id);
        return path.trim() === "" ? null : path;
      } catch (error: unknown) {
        if (error instanceof StpApiError && error.kind === "cover_not_found") {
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
export async function cacheStpCoversForShows(
  accountId: string,
  shows: readonly StpCoverCandidate[],
): Promise<void> {
  if (!isHhpandaGateEnabled()) return;
  const tasks: Promise<void>[] = [];
  for (const show of shows) {
    if (show.coverPath !== undefined && show.coverPath.trim() !== "") continue;
    if (show.hasCover !== true) continue;
    tasks.push(
      ensureStpCoverCached(show.slug).then(async (path) => {
        if (path === null) return;
        try {
          await updateStpShowCoverPath(accountId, show.slug, path);
        } catch {
          // sieutamphimIndex already logged the Dexie failure.
        }
      }),
    );
  }
  if (tasks.length === 0) return;
  await Promise.allSettled(tasks);
}
