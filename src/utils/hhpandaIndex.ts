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

export function hhpandaShowScope(slug: string): string {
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
      const incoming = new Map<string, HhpandaShowRow>();
      for (const show of shows) {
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
      const showRow: HhpandaShowRow = {
        accountId,
        slug: summary.slug,
        title: summary.title,
        url: summary.url,
        ...(postId !== undefined ? { postId } : {}),
        ...(thumbnail !== undefined ? { thumbnail } : {}),
        ...(enName !== undefined ? { enName } : {}),
        ...(modified !== undefined ? { modified } : {}),
        updatedAt: now,
      };
      await db.hhpandaShows.put(showRow);
    });
  } catch (err: unknown) {
    logFailure("upsert-show-failed", err);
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
          ...(existing?.thumbnail !== undefined
            ? { thumbnail: existing.thumbnail }
            : {}),
          ...(existing?.enName !== undefined
            ? { enName: existing.enName }
            : {}),
          ...(existing?.modified !== undefined
            ? { modified: existing.modified }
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
