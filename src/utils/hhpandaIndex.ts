import { db } from "../db/db";
import type {
  HhpandaEpisodeRow,
  HhpandaShowRow,
  HhpandaSyncStateRow,
} from "../db/db";
import { captureError } from "./errorLog";
import type { HhpandaShowDetail, HhpandaShowSummary } from "./hhpandaApi";

const SOURCE = "hhpandaIndex";
export const HHPANDA_SHOWS_SCOPE = "shows";
export const HHPANDA_UPDATES_SCOPE = "updates";

export function hhpandaShowScope(slug: string): string {
  return `show:${slug}`;
}

function episodeKey(ep: string, sv: number): string {
  return `${ep}\u0000${String(sv)}`;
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

export async function listHhpandaShows(
  accountId: string,
): Promise<HhpandaShowRow[]> {
  try {
    return await db.hhpandaShows.where("accountId").equals(accountId).toArray();
  } catch (err: unknown) {
    logFailure("list-shows-failed", err);
    throw toError(err);
  }
}

export async function getHhpandaShow(
  accountId: string,
  slug: string,
): Promise<HhpandaShowRow | null> {
  try {
    return (await db.hhpandaShows.get([accountId, slug])) ?? null;
  } catch (err: unknown) {
    logFailure("get-show-failed", err);
    throw toError(err);
  }
}

export async function listHhpandaShowEpisodes(
  accountId: string,
  showSlug: string,
): Promise<HhpandaEpisodeRow[]> {
  try {
    return await db.hhpandaEpisodes
      .where("[accountId+showSlug]")
      .equals([accountId, showSlug])
      .toArray();
  } catch (err: unknown) {
    logFailure("list-episodes-failed", err);
    throw toError(err);
  }
}

export async function getHhpandaSyncState(
  accountId: string,
  scope: string,
): Promise<HhpandaSyncStateRow | null> {
  try {
    return (await db.hhpandaSync.get([accountId, scope])) ?? null;
  } catch (err: unknown) {
    logFailure("sync-state-read-failed", err);
    throw toError(err);
  }
}

export async function saveHhpandaShows(
  accountId: string,
  shows: readonly HhpandaShowSummary[],
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction("rw", db.hhpandaShows, db.hhpandaSync, async () => {
      const existing = await db.hhpandaShows
        .where("accountId")
        .equals(accountId)
        .toArray();
      const existingBySlug = new Map(existing.map((row) => [row.slug, row]));
      const incoming = new Map<string, HhpandaShowRow>();
      for (const show of shows) {
        const coverPath = existingBySlug.get(show.slug)?.coverPath;
        incoming.set(show.slug, {
          accountId,
          slug: show.slug,
          title: show.title,
          url: show.url,
          ...(show.postId !== undefined ? { postId: show.postId } : {}),
          ...(show.thumbnail !== undefined
            ? { thumbnail: show.thumbnail }
            : {}),
          ...(show.enName !== undefined ? { enName: show.enName } : {}),
          ...(show.modified !== undefined ? { modified: show.modified } : {}),
          ...(coverPath !== undefined ? { coverPath } : {}),
          updatedAt: now,
        });
      }
      await db.hhpandaShows.bulkPut(Array.from(incoming.values()));
      const staleKeys = existing
        .filter((row) => !incoming.has(row.slug))
        .map((row) => [row.accountId, row.slug] as [string, string]);
      if (staleKeys.length > 0) {
        await db.hhpandaShows.bulkDelete(staleKeys);
      }
      await db.hhpandaSync.put({
        accountId,
        scope: HHPANDA_SHOWS_SCOPE,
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
 * Best-effort cache upsert for a show picked from online search. Writes only
 * the show row (no sync marker, no episodes) so opening the show folder still
 * triggers hhpanda_fetch_show to fill its episodes.
 */
export async function upsertHhpandaShowSummary(
  accountId: string,
  summary: HhpandaShowSummary,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction("rw", db.hhpandaShows, async () => {
      const existing = await db.hhpandaShows.get([accountId, summary.slug]);
      const postId = existing?.postId ?? summary.postId;
      const thumbnail = existing?.thumbnail ?? summary.thumbnail;
      const enName = existing?.enName ?? summary.enName;
      const modified = existing?.modified ?? summary.modified;
      const coverPath = existing?.coverPath ?? summary.coverPath;
      const showRow: HhpandaShowRow = {
        accountId,
        slug: summary.slug,
        title: summary.title,
        url: summary.url,
        ...(postId !== undefined ? { postId } : {}),
        ...(thumbnail !== undefined ? { thumbnail } : {}),
        ...(enName !== undefined ? { enName } : {}),
        ...(modified !== undefined ? { modified } : {}),
        ...(coverPath !== undefined ? { coverPath } : {}),
        updatedAt: now,
      };
      await db.hhpandaShows.put(showRow);
    });
  } catch (err: unknown) {
    logFailure("upsert-show-failed", err);
    throw toError(err);
  }
}

export interface HhpandaShowUpdateResult {
  /** Number of (ep, sv) rows newly flagged as new in this update. */
  newEpisodes: number;
}

/**
 * Upserts a show page fetched by the incremental updates orchestrator.
 * Never deletes existing episodes (a row missing from the fresh page is kept),
 * preserves existing `isNew` flags, and only flags newly appeared (ep, sv)
 * rows when the show already had cached episodes (a first-seen show is stored
 * silently so a fresh install never gets a wall of badges).
 */
export async function applyHhpandaShowUpdate(
  accountId: string,
  summary: HhpandaShowSummary,
  detail: HhpandaShowDetail,
): Promise<HhpandaShowUpdateResult> {
  const now = Date.now();
  try {
    return await db.transaction(
      "rw",
      db.hhpandaShows,
      db.hhpandaEpisodes,
      db.hhpandaSync,
      async () => {
        const existingShow = await db.hhpandaShows.get([
          accountId,
          detail.slug,
        ]);
        const existingRows = await db.hhpandaEpisodes
          .where("[accountId+showSlug]")
          .equals([accountId, detail.slug])
          .toArray();
        const existingByKey = new Map(
          existingRows.map((row) => [episodeKey(row.ep, row.sv), row]),
        );
        const knownShow = existingRows.length > 0;

        const detailPostId =
          detail.postId !== undefined && /^\d+$/.test(detail.postId)
            ? Number(detail.postId)
            : undefined;
        const postId = summary.postId ?? existingShow?.postId ?? detailPostId;
        const thumbnail =
          summary.thumbnail ?? detail.thumbnail ?? existingShow?.thumbnail;
        const enName = summary.enName ?? existingShow?.enName;
        const modified = summary.modified ?? existingShow?.modified;
        const coverPath = existingShow?.coverPath;
        const showRow: HhpandaShowRow = {
          accountId,
          slug: detail.slug,
          title: summary.title || detail.title,
          url: summary.url || detail.url,
          ...(postId !== undefined ? { postId } : {}),
          ...(thumbnail !== undefined ? { thumbnail } : {}),
          ...(enName !== undefined ? { enName } : {}),
          ...(modified !== undefined ? { modified } : {}),
          ...(coverPath !== undefined ? { coverPath } : {}),
          updatedAt: now,
        };
        await db.hhpandaShows.put(showRow);

        const upserts: HhpandaEpisodeRow[] = [];
        const incomingKeys = new Set<string>();
        let newEpisodes = 0;
        for (const episode of detail.episodes) {
          const key = episodeKey(episode.ep, episode.sv);
          if (incomingKeys.has(key)) continue;
          incomingKeys.add(key);
          const existing = existingByKey.get(key);
          const isNew =
            existing !== undefined
              ? existing.isNew === true
              : knownShow
                ? true
                : undefined;
          if (isNew === true && existing?.isNew !== true) newEpisodes += 1;
          upserts.push({
            accountId,
            showSlug: detail.slug,
            ep: episode.ep,
            sv: episode.sv,
            postId: episode.postId,
            href: episode.href,
            ...(episode.label !== undefined ? { label: episode.label } : {}),
            ...(isNew === true ? { isNew: true } : {}),
            updatedAt: now,
          });
        }
        // Keep rows that vanished from the show page rather than deleting
        // cache the user may still rely on.
        for (const row of existingRows) {
          if (incomingKeys.has(episodeKey(row.ep, row.sv))) continue;
          upserts.push(row);
        }
        if (upserts.length > 0) {
          await db.hhpandaEpisodes.bulkPut(upserts);
        }
        await db.hhpandaSync.put({
          accountId,
          scope: hhpandaShowScope(detail.slug),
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
 * Clears `isNew` only for the (ep, sv) snapshot that was displayed when the
 * user opened the show folder, so a newer episode arriving concurrently keeps
 * its badge.
 */
export async function clearHhpandaEpisodesNew(
  accountId: string,
  showSlug: string,
  snapshot: readonly { ep: string; sv: number }[],
): Promise<number> {
  if (snapshot.length === 0) return 0;
  const snapshotKeys = new Set(
    snapshot.map((entry) => episodeKey(entry.ep, entry.sv)),
  );
  try {
    return await db.transaction("rw", db.hhpandaEpisodes, async () => {
      const rows = await db.hhpandaEpisodes
        .where("[accountId+showSlug]")
        .equals([accountId, showSlug])
        .toArray();
      const cleared: HhpandaEpisodeRow[] = [];
      for (const row of rows) {
        if (row.isNew !== true) continue;
        if (!snapshotKeys.has(episodeKey(row.ep, row.sv))) continue;
        const next: HhpandaEpisodeRow = { ...row };
        delete next.isNew;
        cleared.push(next);
      }
      if (cleared.length > 0) {
        await db.hhpandaEpisodes.bulkPut(cleared);
      }
      return cleared.length;
    });
  } catch (err: unknown) {
    logFailure("clear-new-failed", err);
    throw toError(err);
  }
}

/**
 * Count of distinct flagged-new episodes (`ep` groups, like the show folder
 * list) per show slug for the root badge.
 */
export async function countHhpandaNewEpisodesByShow(
  accountId: string,
): Promise<Record<string, number>> {
  try {
    const rows = await db.hhpandaEpisodes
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

export async function saveHhpandaUpdatesSync(
  accountId: string,
  cursor: string | null,
  now: number = Date.now(),
): Promise<void> {
  try {
    await db.hhpandaSync.put({
      accountId,
      scope: HHPANDA_UPDATES_SCOPE,
      lastSyncedAt: now,
      cursor,
      updatedAt: now,
    });
  } catch (err: unknown) {
    logFailure("save-updates-sync-failed", err);
    throw toError(err);
  }
}

/**
 * Persists the permanent local cover path on an existing show row. Never
 * deletes files or rows; a missing row is a no-op (the file on disk is still
 * reused by the Rust command the next time the show appears in search/list).
 */
export async function updateHhpandaShowCoverPath(
  accountId: string,
  slug: string,
  coverPath: string,
): Promise<void> {
  const trimmed = coverPath.trim();
  if (trimmed === "") return;
  try {
    await db.transaction("rw", db.hhpandaShows, async () => {
      const existing = await db.hhpandaShows.get([accountId, slug]);
      if (existing === undefined) return;
      if (existing.coverPath === trimmed) return;
      await db.hhpandaShows.put({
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

export async function saveHhpandaShow(
  accountId: string,
  detail: HhpandaShowDetail,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction(
      "rw",
      db.hhpandaShows,
      db.hhpandaEpisodes,
      db.hhpandaSync,
      async () => {
        const existing = await db.hhpandaShows.get([accountId, detail.slug]);
        const postId =
          detail.postId !== undefined && /^\d+$/.test(detail.postId)
            ? Number(detail.postId)
            : undefined;
        const thumbnail = existing?.thumbnail ?? detail.thumbnail;
        const showRow: HhpandaShowRow = {
          accountId,
          slug: detail.slug,
          title: detail.title,
          url: detail.url,
          ...(existing?.postId !== undefined
            ? { postId: existing.postId }
            : postId !== undefined
              ? { postId }
              : {}),
          ...(thumbnail !== undefined ? { thumbnail } : {}),
          ...(existing?.enName !== undefined
            ? { enName: existing.enName }
            : {}),
          ...(existing?.modified !== undefined
            ? { modified: existing.modified }
            : {}),
          ...(existing?.coverPath !== undefined
            ? { coverPath: existing.coverPath }
            : {}),
          updatedAt: now,
        };
        await db.hhpandaShows.put(showRow);

        const episodes = new Map<string, HhpandaEpisodeRow>();
        for (const episode of detail.episodes) {
          const key = `${episode.ep}\u0000${String(episode.sv)}`;
          episodes.set(key, {
            accountId,
            showSlug: detail.slug,
            ep: episode.ep,
            sv: episode.sv,
            postId: episode.postId,
            href: episode.href,
            ...(episode.label !== undefined ? { label: episode.label } : {}),
            updatedAt: now,
          });
        }
        await db.hhpandaEpisodes
          .where("[accountId+showSlug]")
          .equals([accountId, detail.slug])
          .delete();
        if (episodes.size > 0) {
          await db.hhpandaEpisodes.bulkPut(Array.from(episodes.values()));
        }
        await db.hhpandaSync.put({
          accountId,
          scope: hhpandaShowScope(detail.slug),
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
