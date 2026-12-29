// Permanent SieuTamPhim show posters: download via Rust
// sieutamphim_cache_cover (saved under app data stp-covers and never deleted),
// remember the local path on the Dexie row, and build the drplay:// asset URL
// the <img> renders.
import type { StpShowRow } from "../db/types";
import { createSemaphore } from "./asyncLimit";
import { drplayProtocolUrl } from "./drplayProtocol";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { sieutamphimCacheCover, StpApiError } from "./sieutamphimApi";
import { updateStpShowCoverPath } from "./sieutamphimIndex";

export const STP_COVER_CONCURRENCY = 4;
const SLUG_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_POSTER_INPUT_LEN = 2048;

const coverSemaphore = createSemaphore(STP_COVER_CONCURRENCY);
const inFlight = new Map<string, Promise<string | null>>();
// Permanent 404/410 misses for this app session, keyed by slug+poster so a
// new poster path can still be retried. Kept in memory (no Dexie schema change).
const coverNotFound = new Set<string>();

export type StpCoverCandidate = Pick<
  StpShowRow,
  "slug" | "poster" | "coverPath"
>;

/** Display URL for a Rust coverPath; null for an empty path. */
export function stpCoverUrl(coverPath: string): string | null {
  const trimmed = coverPath.trim();
  if (trimmed === "") return null;
  return drplayProtocolUrl(`stp-cover?path=${encodeURIComponent(trimmed)}`);
}

function rawPathHasDotOrEmptySegment(raw: string): boolean {
  const afterScheme = raw.includes("://")
    ? raw.slice(raw.indexOf("://") + 3)
    : raw;
  const slash = afterScheme.indexOf("/");
  if (slash === -1) return false;
  const pathOnly =
    afterScheme.slice(slash).split(/[?#]/)[0] ?? afterScheme.slice(slash);
  if (pathOnly.includes("//")) return true;
  return pathOnly
    .split("/")
    .some((segment) => segment === "." || segment === "..");
}

/**
 * Mirrors the Rust poster guard so obviously bad paths never reach invoke.
 * The Rust side additionally pins the absolute URL host/port to the currently
 * resolved sieutamphim base origin.
 */
function hasControlOrBackslash(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

export function isStpPosterPath(poster: string): boolean {
  const trimmed = poster.trim();
  if (
    trimmed === "" ||
    trimmed.length > MAX_POSTER_INPUT_LEN ||
    hasControlOrBackslash(trimmed) ||
    /\s/.test(trimmed)
  ) {
    return false;
  }
  if (rawPathHasDotOrEmptySegment(trimmed)) return false;
  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("//");
  }
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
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
 * bounded by STP_COVER_CONCURRENCY. Never rejects.
 */
export function ensureStpCoverCached(
  slug: string,
  poster?: string,
): Promise<string | null> {
  if (!isHhpandaGateEnabled()) return Promise.resolve(null);
  const trimmedPoster = poster?.trim() ?? "";
  if (!SLUG_PATTERN.test(slug) || !isStpPosterPath(trimmedPoster)) {
    return Promise.resolve(null);
  }
  const missKey = `${slug}\u0000${trimmedPoster}`;
  if (coverNotFound.has(missKey)) return Promise.resolve(null);
  const existing = inFlight.get(slug);
  if (existing !== undefined) return existing;
  const flight = coverSemaphore
    .run(async () => {
      try {
        const path = await sieutamphimCacheCover(slug, trimmedPoster);
        return path.trim() === "" ? null : path;
      } catch (error: unknown) {
        // 404/410: permanent miss, already logged at debug Rust-side; mark it
        // so later listing snapshots never invoke/log it again this session.
        if (error instanceof StpApiError && error.kind === "cover_not_found") {
          coverNotFound.add(missKey);
          return null;
        }
        // sieutamphimCacheCover already logged `stp-cache-cover-failed:<kind>`
        // via captureError without the poster URL; keep the queue moving.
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
 * poster path get downloaded (bounded queue) and persisted to Dexie; rows that
 * already have a coverPath are skipped. One show failing never blocks others.
 */
export async function cacheStpCoversForShows(
  accountId: string,
  shows: readonly StpCoverCandidate[],
): Promise<void> {
  if (!isHhpandaGateEnabled()) return;
  const tasks: Promise<void>[] = [];
  for (const show of shows) {
    if (show.coverPath !== undefined && show.coverPath.trim() !== "") continue;
    const poster = show.poster;
    if (poster === undefined || !isStpPosterPath(poster)) continue;
    tasks.push(
      ensureStpCoverCached(show.slug, poster).then(async (path) => {
        if (path === null) return;
        try {
          await updateStpShowCoverPath(accountId, show.slug, path);
        } catch {
          // sieutamphimIndex already logged the Dexie failure; the file on
          // disk stays permanent and the next listing pass retries the write.
        }
      }),
    );
  }
  if (tasks.length === 0) return;
  await Promise.allSettled(tasks);
}
