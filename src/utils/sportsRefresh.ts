import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import {
  sportsListMatches,
  sportsProbeHealth,
  type SportsMatch,
} from "./sportsApi";
import {
  hasOverdueUpcomingSportsMatch,
  SPORTS_HEALTH_PROBE_INTERVAL_MS,
} from "./sportsFixtures";
import {
  applySportsListResult,
  getSportsSyncState,
  listSportsFixtures,
  SPORTS_FIXTURES_SCOPE,
  updateSportsHealth,
} from "./sportsIndex";
import { notifySportsHalftimeTransitions } from "./sportsNotification";
import type { SportsFixtureRow } from "../db/types";

export { SPORTS_HEALTH_PROBE_INTERVAL_MS } from "./sportsFixtures";

/** Cache freshness for the listing hook (matches the active poll cadence). */
export const SPORTS_CACHE_TTL_MS = 60_000;
/** Max simultaneous sports_probe_health calls (avoids hammering providers). */
export const SPORTS_HEALTH_PROBE_CONCURRENCY = 2;

const LOG_SOURCE = "sportsRefresh";

export interface SportsRefreshResult {
  ok: boolean;
  fetched: boolean;
  halftimeTransitions: SportsMatch[];
}

export interface SportsRefreshOptions {
  force?: boolean | undefined;
  now?: number | undefined;
  /** Called only when freshness checks decide a real fetch should start. */
  onFetchStart?: (() => void) | undefined;
}

export interface SportsProbeOptions {
  force?: boolean | undefined;
  now?: number | undefined;
}

export interface SportsProbeResult {
  ok: boolean;
  probed: number;
}

export interface SportsCycleOptions extends SportsRefreshOptions {
  forceProbe?: boolean | undefined;
}

// One in-flight list refresh per account+scope: repeated mounts/renders join
// the same promise instead of issuing duplicate Tauri commands.
const inFlight = new Map<string, Promise<SportsRefreshResult>>();
// Last probe attempt per account+match (throttle). Attempts are recorded before
// the await so a slow probe is never issued twice in the same window.
const lastProbeAttempt = new Map<string, number>();

export function __resetSportsRefreshForTests(): void {
  inFlight.clear();
  lastProbeAttempt.clear();
}

function classifyError(err: unknown): string {
  if (typeof err === "object" && err !== null && "kind" in err) {
    const kind = (err as { kind?: unknown }).kind;
    if (typeof kind === "string") return kind;
  }
  const name = err instanceof Error ? err.name : typeof err;
  return name;
}

function logFailure(label: string, err: unknown): void {
  void captureError({
    level: "warn",
    source: LOG_SOURCE,
    message: `${label}: ${classifyError(err)}`,
  });
}

export function isSportsCacheStale(
  sync: { lastSyncedAt: number } | null,
  nowMs: number,
  ttlMs: number = SPORTS_CACHE_TTL_MS,
): boolean {
  if (sync === null) return true;
  return nowMs - sync.lastSyncedAt > ttlMs;
}

const EMPTY_FAIL: SportsRefreshResult = {
  ok: false,
  fetched: false,
  halftimeTransitions: [],
};
const EMPTY_SKIP: SportsRefreshResult = {
  ok: true,
  fetched: false,
  halftimeTransitions: [],
};

function dedupe(
  key: string,
  work: () => Promise<SportsRefreshResult>,
): Promise<SportsRefreshResult> {
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;
  const flight = work()
    .catch((err: unknown) => {
      logFailure("sports-refresh-unexpected-failed", err);
      return EMPTY_FAIL;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, flight);
  return flight;
}

/**
 * Fetch the sports fixture list and merge it into Dexie. Gate-OFF and TTL
 * freshness short-circuit without invoking the Rust command, unless cached
 * rows contain an overdue upcoming match that needs reconciling; a failed
 * fetch keeps the cached rows and logs one classified warning.
 */
export function ensureSportsFresh(
  accountId: string,
  options: SportsRefreshOptions = {},
): Promise<SportsRefreshResult> {
  if (!isHhpandaGateEnabled()) return Promise.resolve(EMPTY_SKIP);
  const key = `${accountId}|${SPORTS_FIXTURES_SCOPE}`;
  return dedupe(key, async () => {
    const now = options.now ?? Date.now();
    let sync;
    try {
      sync = await getSportsSyncState(accountId, SPORTS_FIXTURES_SCOPE);
    } catch {
      return EMPTY_FAIL;
    }
    if (
      options.force !== true &&
      !isSportsCacheStale(sync, now, SPORTS_CACHE_TTL_MS)
    ) {
      try {
        const rows = await listSportsFixtures(accountId);
        if (!hasOverdueUpcomingSportsMatch(rows, now)) {
          return EMPTY_SKIP;
        }
      } catch {
        return EMPTY_FAIL;
      }
    }
    try {
      options.onFetchStart?.();
      const result = await sportsListMatches();
      if (!isHhpandaGateEnabled()) return EMPTY_SKIP;
      const merged = await applySportsListResult(accountId, result, now);
      if (isHhpandaGateEnabled()) {
        notifySportsHalftimeTransitions(merged.halftimeTransitions);
      }
      return {
        ok: true,
        fetched: true,
        halftimeTransitions: merged.halftimeTransitions,
      };
    } catch (err: unknown) {
      logFailure("sports-refresh-failed", err);
      return EMPTY_FAIL;
    }
  });
}

async function probeOne(
  accountId: string,
  row: SportsFixtureRow,
  now: number,
): Promise<boolean> {
  if (!isHhpandaGateEnabled()) return false;
  try {
    const health = await sportsProbeHealth(row.id);
    if (!isHhpandaGateEnabled()) return false;
    return await updateSportsHealth(accountId, row.id, health, now);
  } catch (err: unknown) {
    logFailure("sports-health-probe-failed", err);
    throw err;
  }
}

/**
 * Probe health for live/halftime rows only (bounded concurrency, per-match
 * throttle). A row with no probed health stays undefined so the UI shows the
 * default red LED. Individual failures are logged and never abort the batch.
 */
export async function probeSportsHealth(
  accountId: string,
  rows: readonly SportsFixtureRow[],
  options: SportsProbeOptions = {},
): Promise<SportsProbeResult> {
  if (!isHhpandaGateEnabled()) return { ok: true, probed: 0 };
  const now = options.now ?? Date.now();
  const force = options.force === true;
  const targets: SportsFixtureRow[] = [];
  for (const row of rows) {
    if (row.status !== "live" && row.status !== "halftime") continue;
    const key = `${accountId}|${row.id}`;
    const last = lastProbeAttempt.get(key);
    if (
      !force &&
      last !== undefined &&
      now - last < SPORTS_HEALTH_PROBE_INTERVAL_MS
    ) {
      continue;
    }
    if (
      !force &&
      typeof row.healthCheckedAt === "number" &&
      row.healthCheckedAt <= now &&
      now - row.healthCheckedAt < SPORTS_HEALTH_PROBE_INTERVAL_MS
    ) {
      continue;
    }
    lastProbeAttempt.set(key, now);
    targets.push(row);
  }
  if (targets.length === 0) return { ok: true, probed: 0 };

  let cursor = 0;
  let probed = 0;
  let failed = false;
  const workerCount = Math.min(SPORTS_HEALTH_PROBE_CONCURRENCY, targets.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < targets.length) {
      const row = targets[cursor];
      cursor += 1;
      if (row === undefined) break;
      if (!isHhpandaGateEnabled()) return;
      try {
        const updated = await probeOne(accountId, row, now);
        if (updated) probed += 1;
      } catch {
        // Already logged in probeOne; keep probing the remaining rows.
        failed = true;
      }
    }
  });
  await Promise.all(workers);
  return { ok: !failed, probed };
}

/**
 * One full scheduler/manual cycle: force a list refresh (TTL bypassed), then
 * probe health for the live/halftime rows currently cached. Health probes stay
 * throttled unless forceProbe is set (manual refresh).
 */
export async function runSportsRefreshCycle(
  accountId: string,
  options: SportsCycleOptions = {},
): Promise<SportsRefreshResult> {
  if (!isHhpandaGateEnabled()) return EMPTY_SKIP;
  const now = options.now ?? Date.now();
  const list = await ensureSportsFresh(accountId, {
    force: options.force ?? true,
    now,
  });
  if (!list.ok) return list;
  if (!isHhpandaGateEnabled()) return list;
  try {
    const rows = await listSportsFixtures(accountId);
    if (!isHhpandaGateEnabled()) return list;
    await probeSportsHealth(accountId, rows, {
      now,
      force: options.forceProbe === true,
    });
  } catch (err: unknown) {
    logFailure("sports-cycle-rows-failed", err);
  }
  return list;
}
