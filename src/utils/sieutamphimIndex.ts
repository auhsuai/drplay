import { db } from "../db/db";
import type {
  StpEpisodeRow,
  StpShowRow,
  StpSyncStateRow,
} from "../db/db";
import { captureError } from "./errorLog";
import type { StpShowDetail, StpShowSummary } from "./sieutamphimApi";

const SOURCE = "video-source-2-index";
export const STP_SHOWS_SCOPE = "shows";
export const STP_UPDATES_SCOPE = "updates";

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
          ...(show.hasCover !== undefined ? { hasCover: show.hasCover } : {}),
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

/**
 * Marks one show and its cached episodes unavailable after a deterministic
 * lookup/recovery failure. Keeps the rows (no user data deletion) so a later
 * successful refresh can replace them with a fresh canonical catalog entry.
 */
export async function markStpShowUnopenable(
  accountId: string,
  showSlug: string,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction("rw", db.stpShows, db.stpEpisodes, async () => {
      const show = await db.stpShows.get([accountId, showSlug]);
      if (show !== undefined && show.unopenable !== true) {
        await db.stpShows.put({ ...show, unopenable: true, updatedAt: now });
      }
      const episodes = await db.stpEpisodes
        .where("[accountId+showSlug]")
        .equals([accountId, showSlug])
        .toArray();
      const changed = episodes
        .filter((row) => row.unopenable !== true)
        .map((row) => ({ ...row, unopenable: true }));
      if (changed.length > 0) await db.stpEpisodes.bulkPut(changed);
    });
  } catch (err: unknown) {
    logFailure("mark-show-unopenable-failed", err);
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
 * video_source_2_fetch_show to fill its episodes. Preserves an existing coverPath.
 */
export async function upsertStpShowSummary(
  accountId: string,
  summary: StpShowSummary,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction("rw", db.stpShows, async () => {
      const existing = await db.stpShows.get([accountId, summary.slug]);
      const hasCover = existing?.hasCover ?? summary.hasCover;
      const lastmod = existing?.lastmod ?? summary.lastmod;
      const coverPath = existing?.coverPath ?? summary.coverPath;
      const showRow: StpShowRow = {
        accountId,
        slug: summary.slug,
        title: summary.title,
        ...(hasCover !== undefined ? { hasCover } : {}),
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

export interface StpShowUpdateResult {
  /** Number of episode rows newly flagged as new in this update. */
  newEpisodes: number;
}

/**
 * Upserts a show page fetched by the incremental updates orchestrator. Never
 * deletes existing episodes (a row missing from the fresh page is kept),
 * preserves existing `isNew` flags, and only flags newly appeared episodes
 * when the show already had cached episodes (a first-seen show is stored
 * silently so a fresh install never gets a wall of badges).
 */
export async function applyStpShowUpdate(
  accountId: string,
  summary: StpShowSummary,
  detail: StpShowDetail,
): Promise<StpShowUpdateResult> {
  const now = Date.now();
  try {
    return await db.transaction(
      "rw",
      db.stpShows,
      db.stpEpisodes,
      db.stpSync,
      async () => {
        const existingShow = await db.stpShows.get([accountId, detail.slug]);
        const existingRows = await db.stpEpisodes
          .where("[accountId+showSlug]")
          .equals([accountId, detail.slug])
          .toArray();
        const existingByEp = new Map(
          existingRows.map((row) => [row.ep, row]),
        );
        const knownShow = existingRows.length > 0;

        const hasCover =
          summary.hasCover ?? detail.hasCover ?? existingShow?.hasCover;
        const lastmod = summary.lastmod ?? existingShow?.lastmod;
        const coverPath = existingShow?.coverPath;
        const showRow: StpShowRow = {
          accountId,
          slug: detail.slug,
          title: summary.title || detail.title,
          ...(hasCover !== undefined ? { hasCover } : {}),
          ...(lastmod !== undefined ? { lastmod } : {}),
          ...(coverPath !== undefined ? { coverPath } : {}),
          updatedAt: now,
        };
        await db.stpShows.put(showRow);

        const upserts: StpEpisodeRow[] = [];
        const incomingEps = new Set<string>();
        let newEpisodes = 0;
        for (const episode of detail.episodes) {
          if (incomingEps.has(episode.ep)) continue;
          incomingEps.add(episode.ep);
          const existing = existingByEp.get(episode.ep);
          const isNew =
            existing !== undefined
              ? existing.isNew === true
              : knownShow
                ? true
                : undefined;
          if (isNew === true && existing?.isNew !== true) newEpisodes += 1;
          const label = episode.label ?? existing?.label;
          upserts.push({
            accountId,
            showSlug: detail.slug,
            ep: episode.ep,
            ...(label !== undefined ? { label } : {}),
            servers: [...episode.servers],
            hasHx: episode.hasHx,
            hasKp: episode.hasKp,
            ...(isNew === true ? { isNew: true } : {}),
            updatedAt: now,
          });
        }
        // Keep cached rows that vanished from the fresh page rather than
        // deleting data the user may still rely on.
        for (const row of existingRows) {
          if (incomingEps.has(row.ep)) continue;
          upserts.push(row);
        }
        if (upserts.length > 0) {
          await db.stpEpisodes.bulkPut(upserts);
        }
        await db.stpSync.put({
          accountId,
          scope: stpShowScope(detail.slug),
          lastSyncedAt: now,
          cursor: null,
          updatedAt: now,
        });
        return { newEpisodes };
      },
    );
  } catch (err: unknown) {
    logFailure("apply-show-update-failed", err);
    throw toError(err);
  }
}

/**
 * Clears `isNew` only for the episodes that were displayed when the user
 * opened the show folder, so a newer episode arriving concurrently keeps its
 * badge.
 */
export async function clearStpEpisodesNew(
  accountId: string,
  showSlug: string,
  snapshot: readonly { ep: string }[],
): Promise<number> {
  if (snapshot.length === 0) return 0;
  const snapshotEps = new Set(snapshot.map((entry) => entry.ep));
  try {
    return await db.transaction("rw", db.stpEpisodes, async () => {
      const rows = await db.stpEpisodes
        .where("[accountId+showSlug]")
        .equals([accountId, showSlug])
        .toArray();
      const cleared: StpEpisodeRow[] = [];
      for (const row of rows) {
        if (row.isNew !== true) continue;
        if (!snapshotEps.has(row.ep)) continue;
        const next: StpEpisodeRow = { ...row };
        delete next.isNew;
        cleared.push(next);
      }
      if (cleared.length > 0) {
        await db.stpEpisodes.bulkPut(cleared);
      }
      return cleared.length;
    });
  } catch (err: unknown) {
    logFailure("clear-new-failed", err);
    throw toError(err);
  }
}

/** Count of distinct flagged-new episodes per show slug for the root badge. */
export async function countStpNewEpisodesByShow(
  accountId: string,
): Promise<Record<string, number>> {
  try {
    const rows = await db.stpEpisodes
      .where("accountId")
      .equals(accountId)
      .toArray();
    const episodesByShow = new Map<string, Set<string>>();
    for (const row of rows) {
      if (row.isNew !== true) continue;
      let episodes = episodesByShow.get(row.showSlug);
      if (episodes === undefined) {
        episodes = new Set<string>();
        episodesByShow.set(row.showSlug, episodes);
      }
      episodes.add(row.ep);
    }
    const counts: Record<string, number> = {};
    for (const [showSlug, episodes] of episodesByShow) {
      counts[showSlug] = episodes.size;
    }
    return counts;
  } catch (err: unknown) {
    logFailure("count-new-failed", err);
    throw toError(err);
  }
}

export async function saveStpUpdatesSync(
  accountId: string,
  cursor: string | null,
  now: number = Date.now(),
): Promise<void> {
  try {
    await db.stpSync.put({
      accountId,
      scope: STP_UPDATES_SCOPE,
      lastSyncedAt: now,
      cursor,
      updatedAt: now,
    });
  } catch (err: unknown) {
    logFailure("save-updates-sync-failed", err);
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
        const hasCover = detail.hasCover ?? existing?.hasCover;
        const lastmod = existing?.lastmod;
        const coverPath = existing?.coverPath;
        const showRow: StpShowRow = {
          accountId,
          slug: detail.slug,
          title: detail.title,
          ...(hasCover !== undefined ? { hasCover } : {}),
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
