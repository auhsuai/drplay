import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import {
  latestModifiedIso,
  parseHhpandaIsoMs,
  shiftIsoSeconds,
} from "./hhpandaUpdates";
import {
  sieutamphimFetchShow,
  sieutamphimFetchUpdates,
} from "./sieutamphimApi";
import {
  STP_UPDATES_SCOPE,
  applyStpShowUpdate,
  getStpSyncState,
  saveStpShows,
  saveStpUpdatesSync,
} from "./sieutamphimIndex";

/** Poll cadence for the background scheduler (sitemap is heavier than WP REST). */
export const STP_UPDATE_POLL_MS = 30 * 60_000;
/** Focus/visibility re-check only runs when the updates cache is older than this. */
export const STP_UPDATE_STALE_MS = 5 * 60_000;
/** Upper bound on shows fetched/upserted per cycle (keeps network cheap). */
export const STP_UPDATES_MAX_SHOWS_PER_RUN = 50;

const LOG_SOURCE = "video-source-2-updates";

export interface StpUpdateResult {
  ok: boolean;
  /** Shows fetched + upserted in this cycle. */
  shows: number;
  /** Newly flagged episode rows in this cycle. */
  newEpisodes: number;
}

const inFlight = new Map<string, Promise<StpUpdateResult>>();

function classifyError(err: unknown): string {
  if (typeof err === "object" && err !== null && "kind" in err) {
    const kind = (err as { kind?: unknown }).kind;
    if (typeof kind === "string") return kind;
  }
  return err instanceof Error ? err.name : typeof err;
}

function logFailure(label: string, err: unknown): void {
  void captureError({
    level: "warn",
    source: LOG_SOURCE,
    message: `${label}: ${classifyError(err)}`,
  });
}

export function isStpUpdatesStale(
  sync: { lastSyncedAt: number } | null,
  nowMs: number,
  staleMs: number = STP_UPDATE_STALE_MS,
): boolean {
  if (sync === null) return true;
  return nowMs - sync.lastSyncedAt > staleMs;
}

/**
 * Advances the cursor only when the candidate parses and is strictly newer
 * than the stored cursor, so a stale sitemap never rolls the cursor back.
 */
function advanceCursor(
  cursor: string,
  candidate: string | null | undefined,
): string {
  const value = typeof candidate === "string" ? candidate.trim() : "";
  if (value === "") return cursor;
  const candidateMs = parseHhpandaIsoMs(value);
  if (candidateMs === null) return cursor;
  const cursorMs = parseHhpandaIsoMs(cursor);
  if (cursorMs !== null && candidateMs <= cursorMs) return cursor;
  return value;
}

async function persistLastAttempt(
  accountId: string,
  cursor: string | null,
): Promise<void> {
  try {
    await saveStpUpdatesSync(accountId, cursor);
  } catch {
    // saveStpUpdatesSync already logged the Dexie failure.
  }
}

async function runBaseline(accountId: string): Promise<StpUpdateResult> {
  let page: Awaited<ReturnType<typeof sieutamphimFetchUpdates>>;
  try {
    page = await sieutamphimFetchUpdates(null);
  } catch (err: unknown) {
    logFailure("baseline-fetch-failed", err);
    await persistLastAttempt(accountId, null);
    return { ok: false, shows: 0, newEpisodes: 0 };
  }
  if (!isHhpandaGateEnabled()) {
    return { ok: true, shows: 0, newEpisodes: 0 };
  }
  try {
    await saveStpShows(accountId, page.shows);
  } catch (err: unknown) {
    logFailure("baseline-save-failed", err);
    return { ok: false, shows: 0, newEpisodes: 0 };
  }
  const cursor =
    page.latestModified ??
    latestModifiedIso(page.shows.map((show) => show.lastmod));
  await persistLastAttempt(accountId, cursor);
  return { ok: true, shows: page.shows.length, newEpisodes: 0 };
}

async function runUpdate(
  accountId: string,
  cursor: string,
): Promise<StpUpdateResult> {
  let page: Awaited<ReturnType<typeof sieutamphimFetchUpdates>>;
  try {
    page = await sieutamphimFetchUpdates(cursor);
  } catch (err: unknown) {
    logFailure("updates-fetch-failed", err);
    await persistLastAttempt(accountId, cursor);
    return { ok: false, shows: 0, newEpisodes: 0 };
  }
  if (!isHhpandaGateEnabled()) {
    return { ok: true, shows: 0, newEpisodes: 0 };
  }

  const selected = page.shows.slice(0, STP_UPDATES_MAX_SHOWS_PER_RUN);
  const truncated = page.shows.length > STP_UPDATES_MAX_SHOWS_PER_RUN;
  let processed = 0;
  let newEpisodes = 0;
  let failed = false;
  let lastProcessedLastmod: string | null = null;
  for (const show of selected) {
    if (!isHhpandaGateEnabled()) {
      // Gate turned off mid-run: keep the old cursor, next run retries.
      return { ok: true, shows: processed, newEpisodes };
    }
    try {
      const detail = await sieutamphimFetchShow(show.slug);
      if (!isHhpandaGateEnabled()) {
        return { ok: true, shows: processed, newEpisodes };
      }
      const applied = await applyStpShowUpdate(accountId, show, detail);
      processed += 1;
      newEpisodes += applied.newEpisodes;
      if (show.lastmod !== undefined) lastProcessedLastmod = show.lastmod;
    } catch (err: unknown) {
      failed = true;
      logFailure("show-update-failed", err);
    }
  }

  let nextCursor = cursor;
  if (!failed) {
    if (truncated) {
      // Walk forward from just before the oldest processed show; overlapping
      // shows are harmless because the upsert is idempotent.
      const shifted =
        lastProcessedLastmod === null
          ? null
          : shiftIsoSeconds(lastProcessedLastmod, -1);
      if (shifted !== null) nextCursor = advanceCursor(cursor, shifted);
    } else {
      nextCursor = advanceCursor(
        cursor,
        page.latestModified ?? lastProcessedLastmod,
      );
    }
  }
  try {
    await saveStpUpdatesSync(accountId, nextCursor);
  } catch (err: unknown) {
    logFailure("updates-sync-save-failed", err);
    return { ok: false, shows: processed, newEpisodes };
  }
  return { ok: !failed, shows: processed, newEpisodes };
}

async function work(accountId: string): Promise<StpUpdateResult> {
  let sync;
  try {
    sync = await getStpSyncState(accountId, STP_UPDATES_SCOPE);
  } catch (err: unknown) {
    logFailure("updates-state-read-failed", err);
    return { ok: false, shows: 0, newEpisodes: 0 };
  }
  if (!isHhpandaGateEnabled()) {
    return { ok: true, shows: 0, newEpisodes: 0 };
  }
  const cursor = sync?.cursor?.trim() ?? "";
  if (cursor === "") return runBaseline(accountId);
  return runUpdate(accountId, cursor);
}

/**
 * Incremental SieuTamPhim update: fetches sitemap entries newer than the stored
 * cursor, refreshes each show page, and flags new episode rows only for shows
 * that already had episodes cached. Only touches Dexie (never the player). The
 * cursor advances only when every show in the cycle succeeded.
 */
export function runSieutamphimIncrementalUpdate(
  accountId: string,
): Promise<StpUpdateResult> {
  if (!isHhpandaGateEnabled()) {
    return Promise.resolve({ ok: true, shows: 0, newEpisodes: 0 });
  }
  const existing = inFlight.get(accountId);
  if (existing !== undefined) return existing;
  const flight = work(accountId)
    .catch((err: unknown) => {
      logFailure("update-unexpected-failed", err);
      return { ok: false, shows: 0, newEpisodes: 0 };
    })
    .finally(() => {
      inFlight.delete(accountId);
    });
  inFlight.set(accountId, flight);
  return flight;
}
