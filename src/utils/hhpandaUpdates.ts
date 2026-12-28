import { captureError } from "./errorLog";
import {
  hhpandaFetchShow,
  hhpandaFetchUpdates,
  hhpandaListShows,
  type HhpandaShowSummary,
} from "./hhpandaApi";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import {
  HHPANDA_UPDATES_SCOPE,
  applyHhpandaShowUpdate,
  getHhpandaSyncState,
  saveHhpandaShows,
  saveHhpandaUpdatesSync,
} from "./hhpandaIndex";

/** Poll cadence for the background scheduler. */
export const HHPANDA_UPDATE_POLL_MS = 15 * 60_000;
/** Focus/visibility re-check only runs when the updates cache is older than this. */
export const HHPANDA_UPDATE_STALE_MS = 5 * 60_000;
/** Upper bound on show pages fetched/upserted per cycle (keeps network cheap). */
export const HHPANDA_UPDATES_MAX_SHOWS_PER_RUN = 50;

const LOG_SOURCE = "hhpandaUpdates";
const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;

export interface HhpandaUpdateResult {
  ok: boolean;
  /** Shows fetched + upserted in this cycle. */
  shows: number;
  /** Newly flagged (ep, sv) rows in this cycle. */
  newEpisodes: number;
}

const inFlight = new Map<string, Promise<HhpandaUpdateResult>>();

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

export function parseHhpandaIsoMs(value: string): number | null {
  const match = ISO_PATTERN.exec(value.trim());
  if (match === null) return null;
  const [
    ,
    yearStr,
    monthStr,
    dayStr,
    hourStr,
    minuteStr,
    secondStr,
    frac,
    zonePart,
  ] = match;
  if (
    yearStr === undefined ||
    monthStr === undefined ||
    dayStr === undefined ||
    hourStr === undefined ||
    minuteStr === undefined ||
    secondStr === undefined
  ) {
    return null;
  }
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = Number(secondStr);
  if (
    !Number.isInteger(year) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const fraction = frac ?? "";
  const zone = zonePart ?? "Z";
  const parsed = Date.parse(
    `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minuteStr}:${secondStr}${fraction}${zone}`,
  );
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Latest `modified` by parsed instant (first wins on ties). When nothing
 * parses, keeps the first non-empty value (WP order-desc puts newest first).
 */
export function latestModifiedIso(
  values: readonly (string | undefined | null)[],
): string | null {
  let bestMs: number | null = null;
  let best: string | null = null;
  let fallback: string | null = null;
  for (const raw of values) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value === "") continue;
    if (fallback === null) fallback = value;
    const parsed = parseHhpandaIsoMs(value);
    if (parsed === null) continue;
    if (bestMs === null || parsed > bestMs) {
      bestMs = parsed;
      best = value;
    }
  }
  return best ?? fallback;
}

export function shiftIsoSeconds(
  value: string,
  deltaSeconds: number,
): string | null {
  const match = ISO_PATTERN.exec(value.trim());
  if (match === null) return null;
  const parsed = parseHhpandaIsoMs(value);
  if (parsed === null) return null;
  const shifted = new Date(parsed + deltaSeconds * 1000);
  if (Number.isNaN(shifted.getTime())) return null;
  if (match[8] === undefined) {
    // Preserve the site-local "no offset" shape WordPress returned.
    return shifted.toISOString().slice(0, 19);
  }
  return shifted.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function isHhpandaUpdatesStale(
  sync: { lastSyncedAt: number } | null,
  nowMs: number,
  staleMs: number = HHPANDA_UPDATE_STALE_MS,
): boolean {
  if (sync === null) return true;
  return nowMs - sync.lastSyncedAt > staleMs;
}

async function persistLastAttempt(
  accountId: string,
  cursor: string | null,
): Promise<void> {
  try {
    await saveHhpandaUpdatesSync(accountId, cursor);
  } catch {
    // saveHhpandaUpdatesSync already logged the Dexie failure.
  }
}

async function runBaseline(accountId: string): Promise<HhpandaUpdateResult> {
  let shows: HhpandaShowSummary[];
  try {
    shows = await hhpandaListShows();
  } catch (err: unknown) {
    logFailure("baseline-list-failed", err);
    await persistLastAttempt(accountId, null);
    return { ok: false, shows: 0, newEpisodes: 0 };
  }
  if (!isHhpandaGateEnabled()) {
    return { ok: true, shows: 0, newEpisodes: 0 };
  }
  try {
    await saveHhpandaShows(accountId, shows);
  } catch (err: unknown) {
    logFailure("baseline-save-failed", err);
    return { ok: false, shows: 0, newEpisodes: 0 };
  }
  const cursor = latestModifiedIso(shows.map((show) => show.modified));
  await persistLastAttempt(accountId, cursor);
  return { ok: true, shows: shows.length, newEpisodes: 0 };
}

async function runUpdate(
  accountId: string,
  cursor: string,
): Promise<HhpandaUpdateResult> {
  let page: Awaited<ReturnType<typeof hhpandaFetchUpdates>>;
  try {
    page = await hhpandaFetchUpdates(cursor);
  } catch (err: unknown) {
    logFailure("updates-fetch-failed", err);
    await persistLastAttempt(accountId, cursor);
    return { ok: false, shows: 0, newEpisodes: 0 };
  }
  if (!isHhpandaGateEnabled()) {
    return { ok: true, shows: 0, newEpisodes: 0 };
  }

  const selected = page.shows.slice(0, HHPANDA_UPDATES_MAX_SHOWS_PER_RUN);
  const truncated = page.shows.length > HHPANDA_UPDATES_MAX_SHOWS_PER_RUN;
  let processed = 0;
  let newEpisodes = 0;
  let failed = false;
  let lastProcessedModified: string | null = null;
  for (const show of selected) {
    if (!isHhpandaGateEnabled()) {
      // Gate turned off mid-run: keep the old cursor, next run retries.
      return { ok: true, shows: processed, newEpisodes };
    }
    try {
      const detail = await hhpandaFetchShow(show.slug);
      if (!isHhpandaGateEnabled()) {
        return { ok: true, shows: processed, newEpisodes };
      }
      const applied = await applyHhpandaShowUpdate(accountId, show, detail);
      processed += 1;
      newEpisodes += applied.newEpisodes;
      if (show.modified !== undefined) lastProcessedModified = show.modified;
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
        lastProcessedModified === null
          ? null
          : shiftIsoSeconds(lastProcessedModified, -1);
      if (shifted !== null) nextCursor = shifted;
    } else {
      nextCursor = page.latestModified ?? lastProcessedModified ?? cursor;
    }
  }
  try {
    await saveHhpandaUpdatesSync(accountId, nextCursor);
  } catch (err: unknown) {
    logFailure("updates-sync-save-failed", err);
    return { ok: false, shows: processed, newEpisodes };
  }
  return { ok: !failed, shows: processed, newEpisodes };
}

async function work(accountId: string): Promise<HhpandaUpdateResult> {
  let sync;
  try {
    sync = await getHhpandaSyncState(accountId, HHPANDA_UPDATES_SCOPE);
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
 * Incremental HHPanda update: fetches changed shows since the stored cursor,
 * refreshes each show page, and flags new (ep, sv) rows only for shows that
 * already had episodes cached. Only touches Dexie (never the player). The
 * cursor advances only when every show in the cycle succeeded.
 */
export function runHhpandaIncrementalUpdate(
  accountId: string,
): Promise<HhpandaUpdateResult> {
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
