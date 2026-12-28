import { db } from "../db/db";
import type {
  StpEpisodeRow,
  StpShowRow,
  StpSyncStateRow,
} from "../db/db";
import { captureError } from "./errorLog";
import type { StpShowDetail, StpShowSummary } from "./sieutamphimApi";

const SOURCE = "sieutamphimIndex";
export const STP_SHOWS_SCOPE = "shows";

export function stpShowScope(slug: string): string {
  return `show:${slug}`;
}

function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(classifyError(err));
}

function logFailure(action: string, err: unknown): void {
  void captureError({
    level: "warn",
    source: SOURCE,
    message: `${action}: ${classifyError(err)}`,
  });
}

export async function listStpShows(accountId: string): Promise<StpShowRow[]> {
  try {
    return await db.stpShows.where("accountId").equals(accountId).toArray();
  } catch (err: unknown) {
    logFailure("list-shows-failed", err);
    throw toError(err);
  }
}

export async function getStpShow(
  accountId: string,
  slug: string,
): Promise<StpShowRow | null> {
  try {
    return (await db.stpShows.get([accountId, slug])) ?? null;
  } catch (err: unknown) {
    logFailure("get-show-failed", err);
    throw toError(err);
  }
}

export async function listStpShowEpisodes(
  accountId: string,
  showSlug: string,
): Promise<StpEpisodeRow[]> {
  try {
    return await db.stpEpisodes
      .where("[accountId+showSlug]")
      .equals([accountId, showSlug])
      .toArray();
  } catch (err: unknown) {
    logFailure("list-episodes-failed", err);
    throw toError(err);
  }
}

export async function getStpSyncState(
  accountId: string,
  scope: string,
): Promise<StpSyncStateRow | null> {
  try {
    return (await db.stpSync.get([accountId, scope])) ?? null;
  } catch (err: unknown) {
    logFailure("sync-state-read-failed", err);
    throw toError(err);
  }
}

export async function saveStpShows(
  accountId: string,
  shows: readonly StpShowSummary[],
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction("rw", db.stpShows, db.stpSync, async () => {
      const existing = await db.stpShows
        .where("accountId")
        .equals(accountId)
        .toArray();
      const existingBySlug = new Map(existing.map((row) => [row.slug, row]));
      const incoming = new Map<string, StpShowRow>();
      for (const show of shows) {
        const coverPath = existingBySlug.get(show.slug)?.coverPath;
        incoming.set(show.slug, {
          accountId,
          slug: show.slug,
          title: show.title,
          ...(show.url !== undefined ? { url: show.url } : {}),
          ...(show.poster !== undefined ? { poster: show.poster } : {}),
          ...(show.lastmod !== undefined ? { lastmod: show.lastmod } : {}),
          ...(coverPath !== undefined ? { coverPath } : {}),
          updatedAt: now,
        });
      }
      await db.stpShows.bulkPut(Array.from(incoming.values()));
      const staleKeys = existing
        .filter((row) => !incoming.has(row.slug))
        .map((row) => [row.accountId, row.slug] as [string, string]);
      if (staleKeys.length > 0) {
        await db.stpShows.bulkDelete(staleKeys);
      }
      await db.stpSync.put({
        accountId,
        scope: STP_SHOWS_SCOPE,
        lastSyncedAt: now,
        cursor: null,
        updatedAt: now,
      });
    });
  } catch (err: unknown) {
    logFailure("save-shows-failed", err);
    throw toError(err);
  }
}

export async function clearStpEpisodes(
  accountId: string,
  showSlug: string,
): Promise<void> {
  try {
    await db.stpEpisodes
      .where("[accountId+showSlug]")
      .equals([accountId, showSlug])
      .delete();
  } catch (err: unknown) {
    logFailure("clear-episodes-failed", err);
    throw toError(err);
  }
}

/**
 * Best-effort cache upsert for a show picked from search. Writes only the show
 * row (no sync marker, no episodes) so opening the show folder still triggers
 * sieutamphim_fetch_show to fill its episodes. Preserves an existing coverPath.
 */
export async function upsertStpShowSummary(
  accountId: string,
  summary: StpShowSummary,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction("rw", db.stpShows, async () => {
      const existing = await db.stpShows.get([accountId, summary.slug]);
      const url = existing?.url ?? summary.url;
      const poster = existing?.poster ?? summary.poster;
      const lastmod = existing?.lastmod ?? summary.lastmod;
      const coverPath = existing?.coverPath ?? summary.coverPath;
      const showRow: StpShowRow = {
        accountId,
        slug: summary.slug,
        title: summary.title,
        ...(url !== undefined ? { url } : {}),
        ...(poster !== undefined ? { poster } : {}),
        ...(lastmod !== undefined ? { lastmod } : {}),
        ...(coverPath !== undefined ? { coverPath } : {}),
        updatedAt: now,
      };
      await db.stpShows.put(showRow);
    });
  } catch (err: unknown) {
    logFailure("upsert-show-failed", err);
    throw toError(err);
  }
}

/**
 * Persists the permanent local cover path on an existing show row. Never
 * deletes files or rows; a missing row is a no-op (the file on disk is still
 * reused by the Rust command the next time the show appears in search/list).
 */
export async function updateStpShowCoverPath(
  accountId: string,
  slug: string,
  coverPath: string,
): Promise<void> {
  const trimmed = coverPath.trim();
  if (trimmed === "") return;
  try {
    await db.transaction("rw", db.stpShows, async () => {
      const existing = await db.stpShows.get([accountId, slug]);
      if (existing === undefined) return;
      if (existing.coverPath === trimmed) return;
      await db.stpShows.put({
        ...existing,
        coverPath: trimmed,
        updatedAt: Date.now(),
      });
    });
  } catch (err: unknown) {
    logFailure("update-cover-path-failed", err);
    throw toError(err);
  }
}

export async function saveStpShow(
  accountId: string,
  detail: StpShowDetail,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction(
      "rw",
      db.stpShows,
      db.stpEpisodes,
      db.stpSync,
      async () => {
        const existing = await db.stpShows.get([accountId, detail.slug]);
        const url = detail.url ?? existing?.url;
        const poster = detail.poster ?? existing?.poster;
        const lastmod = existing?.lastmod;
        const coverPath = existing?.coverPath;
        const showRow: StpShowRow = {
          accountId,
          slug: detail.slug,
          title: detail.title,
          ...(url !== undefined ? { url } : {}),
          ...(poster !== undefined ? { poster } : {}),
          ...(lastmod !== undefined ? { lastmod } : {}),
          ...(coverPath !== undefined ? { coverPath } : {}),
          updatedAt: now,
        };
        await db.stpShows.put(showRow);

        const episodes = new Map<string, StpEpisodeRow>();
        for (const episode of detail.episodes) {
          episodes.set(episode.ep, {
            accountId,
            showSlug: detail.slug,
            ep: episode.ep,
            ...(episode.label !== undefined ? { label: episode.label } : {}),
            servers: [...episode.servers],
            hasHx: episode.hasHx,
            hasKp: episode.hasKp,
            updatedAt: now,
          });
        }
        await db.stpEpisodes
          .where("[accountId+showSlug]")
          .equals([accountId, detail.slug])
          .delete();
        if (episodes.size > 0) {
          await db.stpEpisodes.bulkPut(Array.from(episodes.values()));
        }
        await db.stpSync.put({
          accountId,
          scope: stpShowScope(detail.slug),
          lastSyncedAt: now,
          cursor: null,
          updatedAt: now,
        });
      },
    );
  } catch (err: unknown) {
    logFailure("save-show-failed", err);
    throw toError(err);
  }
}
