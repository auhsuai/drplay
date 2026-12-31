import { db } from "../db/db";
import type {
  Source3EpisodeRow,
  Source3ServerRow,
  Source3ShowRow,
  Source3SyncStateRow,
} from "../db/db";
import { captureError } from "./errorLog";
import type {
  Source3ShowDetail,
  Source3ShowSummary,
} from "./source3Api";

const SOURCE = "video-source-3-index";
export const SOURCE3_SHOWS_SCOPE = "shows";

export function source3ShowScope(showId: string): string {
  return `show:${showId}`;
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

export async function listSource3Shows(
  accountId: string,
): Promise<Source3ShowRow[]> {
  try {
    return await db.source3Shows.where("accountId").equals(accountId).toArray();
  } catch (err: unknown) {
    logFailure("list-shows-failed", err);
    throw toError(err);
  }
}

export async function getSource3Show(
  accountId: string,
  slug: string,
): Promise<Source3ShowRow | null> {
  try {
    return (await db.source3Shows.get([accountId, slug])) ?? null;
  } catch (err: unknown) {
    logFailure("get-show-failed", err);
    throw toError(err);
  }
}

export async function listSource3Servers(
  accountId: string,
  showSlug: string,
): Promise<Source3ServerRow[]> {
  try {
    return await db.source3Servers
      .where("[accountId+showSlug]")
      .equals([accountId, showSlug])
      .toArray();
  } catch (err: unknown) {
    logFailure("list-servers-failed", err);
    throw toError(err);
  }
}

export async function listSource3ServerEpisodes(
  accountId: string,
  showSlug: string,
  serverKey: string,
): Promise<Source3EpisodeRow[]> {
  try {
    return await db.source3Episodes
      .where("[accountId+showSlug+serverKey]")
      .equals([accountId, showSlug, serverKey])
      .toArray();
  } catch (err: unknown) {
    logFailure("list-episodes-failed", err);
    throw toError(err);
  }
}

export async function getSource3SyncState(
  accountId: string,
  scope: string,
): Promise<Source3SyncStateRow | null> {
  try {
    return (await db.source3Sync.get([accountId, scope])) ?? null;
  } catch (err: unknown) {
    logFailure("sync-state-read-failed", err);
    throw toError(err);
  }
}

export async function saveSource3Shows(
  accountId: string,
  shows: readonly Source3ShowSummary[],
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction(
      "rw",
      db.source3Shows,
      db.source3Servers,
      db.source3Episodes,
      db.source3Sync,
      async () => {
        const existing = await db.source3Shows
          .where("accountId")
          .equals(accountId)
          .toArray();
        const existingBySlug = new Map(existing.map((row) => [row.slug, row]));
        const incoming = new Map<string, Source3ShowRow>();
        for (const show of shows) {
          const previous = existingBySlug.get(show.slug);
          const coverPath = previous?.coverPath ?? show.coverPath;
          incoming.set(show.slug, {
            accountId,
            slug: show.slug,
            title: show.title,
            ...(show.originTitle !== undefined
              ? { originTitle: show.originTitle }
              : {}),
            ...(show.year !== undefined ? { year: show.year } : {}),
            ...(show.episodeBadge !== undefined
              ? { episodeBadge: show.episodeBadge }
              : {}),
            ...(show.langBadge !== undefined
              ? { langBadge: show.langBadge }
              : {}),
            ...(show.hasCover !== undefined ? { hasCover: show.hasCover } : {}),
            ...(coverPath !== undefined ? { coverPath } : {}),
            updatedAt: now,
          });
        }
        await db.source3Shows.bulkPut(Array.from(incoming.values()));
        const stale = existing.filter((row) => !incoming.has(row.slug));
        if (stale.length > 0) {
          const staleIds = stale.map((row) => row.slug);
          await db.source3Shows.bulkDelete(
            stale.map((row) => [row.accountId, row.slug] as [string, string]),
          );
          for (const showId of staleIds) {
            await db.source3Servers
              .where("[accountId+showSlug]")
              .equals([accountId, showId])
              .delete();
            await db.source3Episodes
              .where("[accountId+showSlug]")
              .equals([accountId, showId])
              .delete();
          }
        }
        await db.source3Sync.put({
          accountId,
          scope: SOURCE3_SHOWS_SCOPE,
          lastSyncedAt: now,
          cursor: null,
          updatedAt: now,
        });
      },
    );
  } catch (err: unknown) {
    logFailure("save-shows-failed", err);
    throw toError(err);
  }
}

export async function upsertSource3ShowSummary(
  accountId: string,
  summary: Source3ShowSummary,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction("rw", db.source3Shows, async () => {
      const existing = await db.source3Shows.get([accountId, summary.slug]);
      const coverPath = summary.coverPath ?? existing?.coverPath;
      const hasCover = summary.hasCover ?? existing?.hasCover;
      const row: Source3ShowRow = {
        accountId,
        slug: summary.slug,
        title: summary.title,
        ...(summary.originTitle !== undefined
          ? { originTitle: summary.originTitle }
          : existing?.originTitle !== undefined
            ? { originTitle: existing.originTitle }
            : {}),
        ...(summary.year !== undefined
          ? { year: summary.year }
          : existing?.year !== undefined
            ? { year: existing.year }
            : {}),
        ...(summary.episodeBadge !== undefined
          ? { episodeBadge: summary.episodeBadge }
          : existing?.episodeBadge !== undefined
            ? { episodeBadge: existing.episodeBadge }
            : {}),
        ...(summary.langBadge !== undefined
          ? { langBadge: summary.langBadge }
          : existing?.langBadge !== undefined
            ? { langBadge: existing.langBadge }
            : {}),
        ...(hasCover !== undefined ? { hasCover } : {}),
        ...(coverPath !== undefined ? { coverPath } : {}),
        updatedAt: now,
      };
      await db.source3Shows.put(row);
    });
  } catch (err: unknown) {
    logFailure("upsert-show-failed", err);
    throw toError(err);
  }
}

export async function updateSource3ShowCoverPath(
  accountId: string,
  slug: string,
  coverPath: string,
): Promise<void> {
  const trimmed = coverPath.trim();
  if (trimmed === "") return;
  try {
    await db.transaction("rw", db.source3Shows, async () => {
      const existing = await db.source3Shows.get([accountId, slug]);
      if (existing === undefined || existing.coverPath === trimmed) return;
      await db.source3Shows.put({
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

export async function markSource3ShowUnopenable(
  accountId: string,
  showId: string,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction(
      "rw",
      db.source3Shows,
      db.source3Servers,
      db.source3Episodes,
      async () => {
        const show = await db.source3Shows.get([accountId, showId]);
        if (show !== undefined && show.unopenable !== true) {
          await db.source3Shows.put({ ...show, unopenable: true, updatedAt: now });
        }
        const servers = await db.source3Servers
          .where("[accountId+showSlug]")
          .equals([accountId, showId])
          .toArray();
        const changedServers = servers
          .filter((row) => row.unopenable !== true)
          .map((row) => ({ ...row, unopenable: true }));
        if (changedServers.length > 0) {
          await db.source3Servers.bulkPut(changedServers);
        }
        const episodes = await db.source3Episodes
          .where("[accountId+showSlug]")
          .equals([accountId, showId])
          .toArray();
        const changedEpisodes = episodes
          .filter((row) => row.unopenable !== true)
          .map((row) => ({ ...row, unopenable: true }));
        if (changedEpisodes.length > 0) {
          await db.source3Episodes.bulkPut(changedEpisodes);
        }
      },
    );
  } catch (err: unknown) {
    logFailure("mark-show-unopenable-failed", err);
    throw toError(err);
  }
}

export async function clearSource3Episodes(
  accountId: string,
  showId: string,
): Promise<void> {
  try {
    await db.transaction(
      "rw",
      db.source3Servers,
      db.source3Episodes,
      async () => {
        await db.source3Servers
          .where("[accountId+showSlug]")
          .equals([accountId, showId])
          .delete();
        await db.source3Episodes
          .where("[accountId+showSlug]")
          .equals([accountId, showId])
          .delete();
      },
    );
  } catch (err: unknown) {
    logFailure("clear-episodes-failed", err);
    throw toError(err);
  }
}

export async function saveSource3Show(
  accountId: string,
  detail: Source3ShowDetail,
): Promise<void> {
  const now = Date.now();
  try {
    await db.transaction(
      "rw",
      db.source3Shows,
      db.source3Servers,
      db.source3Episodes,
      db.source3Sync,
      async () => {
        const existing = await db.source3Shows.get([accountId, detail.slug]);
        const hasCover = detail.hasCover;
        const row: Source3ShowRow = {
          accountId,
          slug: detail.slug,
          title: detail.title,
          ...(detail.originTitle !== undefined
            ? { originTitle: detail.originTitle }
            : {}),
          ...(detail.year !== undefined ? { year: detail.year } : {}),
          ...(detail.episodeCurrent !== undefined
            ? { episodeBadge: detail.episodeCurrent }
            : existing?.episodeBadge !== undefined
              ? { episodeBadge: existing.episodeBadge }
              : {}),
          ...(detail.lang !== undefined
            ? { langBadge: detail.lang }
            : existing?.langBadge !== undefined
              ? { langBadge: existing.langBadge }
              : {}),
          hasCover,
          ...(existing?.coverPath !== undefined
            ? { coverPath: existing.coverPath }
            : {}),
          updatedAt: now,
        };
        await db.source3Shows.put(row);

        await db.source3Servers
          .where("[accountId+showSlug]")
          .equals([accountId, detail.slug])
          .delete();
        await db.source3Episodes
          .where("[accountId+showSlug]")
          .equals([accountId, detail.slug])
          .delete();

        const serverRows: Source3ServerRow[] = detail.servers.map((server) => ({
          accountId,
          showSlug: detail.slug,
          serverKey: server.key,
          label: server.label,
          kind: server.kind,
          episodeCount: server.episodeCount,
          updatedAt: now,
        }));
        if (serverRows.length > 0) {
          await db.source3Servers.bulkPut(serverRows);
        }

        const episodeRows: Source3EpisodeRow[] = [];
        for (const episode of detail.episodes) {
          for (const server of detail.servers) {
            const choices = episode.choices.filter(
              (choice) =>
                choice.serverKey === server.key &&
                choice.playable &&
                choice.id.length > 0,
            );
            if (choices.length === 0) continue;
            episodeRows.push({
              accountId,
              showSlug: detail.slug,
              serverKey: server.key,
              epKey: episode.key,
              label: episode.label,
              choices: choices.map((choice) => ({ ...choice })),
              updatedAt: now,
            });
          }
        }
        if (episodeRows.length > 0) {
          await db.source3Episodes.bulkPut(episodeRows);
        }
        await db.source3Sync.put({
          accountId,
          scope: source3ShowScope(detail.slug),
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
