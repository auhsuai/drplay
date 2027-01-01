import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { isCanonicalStpShowId } from "./sourceIds";
import { sieutamphimFetchShow, sieutamphimListShows } from "./sieutamphimApi";
import {
  STP_SHOWS_SCOPE,
  getStpShow,
  getStpSyncState,
  markStpShowUnopenable,
  saveStpShow,
  saveStpShows,
  stpShowScope,
} from "./sieutamphimIndex";

export const STP_CACHE_TTL_MS = 30 * 60 * 1000;
const LOG_SOURCE = "video-source-2-refresh";

export interface StpRefreshResult {
  ok: boolean;
  fetched: boolean;
  reason?: "unopenable" | "open_failed" | undefined;
}

export interface StpRefreshOptions {
  force?: boolean | undefined;
  now?: number | undefined;
  /** Called only when freshness checks decide a real fetch should start. */
  onFetchStart?: (() => void) | undefined;
}

// One in-flight refresh per account+scope: repeated mounts/renders join the
// same promise instead of issuing duplicate Tauri commands.
const inFlight = new Map<string, Promise<StpRefreshResult>>();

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

export function isStpCacheStale(
  sync: { lastSyncedAt: number } | null,
  nowMs: number,
  ttlMs: number = STP_CACHE_TTL_MS,
): boolean {
  if (sync === null) return true;
  return nowMs - sync.lastSyncedAt > ttlMs;
}

function dedupe(
  key: string,
  work: () => Promise<StpRefreshResult>,
): Promise<StpRefreshResult> {
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;
  const flight = work()
    .catch((err: unknown) => {
      logFailure("refresh-unexpected-failed", err);
      return { ok: false, fetched: false };
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, flight);
  return flight;
}

export function ensureStpShowsFresh(
  accountId: string,
  options: StpRefreshOptions = {},
): Promise<StpRefreshResult> {
  if (!isHhpandaGateEnabled()) {
    return Promise.resolve({ ok: true, fetched: false });
  }
  const key = `${accountId}|${STP_SHOWS_SCOPE}`;
  return dedupe(key, async () => {
    const now = options.now ?? Date.now();
    let sync;
    try {
      sync = await getStpSyncState(accountId, STP_SHOWS_SCOPE);
    } catch {
      return { ok: false, fetched: false };
    }
    if (
      options.force !== true &&
      !isStpCacheStale(sync, now, STP_CACHE_TTL_MS)
    ) {
      return { ok: true, fetched: false };
    }
    try {
      options.onFetchStart?.();
      const shows = await sieutamphimListShows();
      if (!isHhpandaGateEnabled()) return { ok: true, fetched: false };
      await saveStpShows(accountId, shows);
      return { ok: true, fetched: true };
    } catch (err: unknown) {
      logFailure("shows-refresh-failed", err);
      return { ok: false, fetched: false };
    }
  });
}

export function ensureStpShowFresh(
  accountId: string,
  slug: string,
  options: StpRefreshOptions = {},
): Promise<StpRefreshResult> {
  if (!isHhpandaGateEnabled()) {
    return Promise.resolve({ ok: true, fetched: false });
  }
  if (!isCanonicalStpShowId(slug)) {
    return Promise.resolve({
      ok: false,
      fetched: false,
      reason: "unopenable",
    });
  }
  const scope = stpShowScope(slug);
  const key = `${accountId}|${scope}`;
  return dedupe(key, async () => {
    const now = options.now ?? Date.now();
    let sync;
    let row;
    try {
      [row, sync] = await Promise.all([
        getStpShow(accountId, slug),
        getStpSyncState(accountId, scope),
      ]);
      if (row?.unopenable === true || row?.sourceUnavailable === true) {
        return { ok: false, fetched: false, reason: "unopenable" };
      }
    } catch {
      return { ok: false, fetched: false };
    }
    if (
      options.force !== true &&
      !isStpCacheStale(sync, now, STP_CACHE_TTL_MS)
    ) {
      return { ok: true, fetched: false };
    }
    try {
      options.onFetchStart?.();
      let detail;
      try {
        detail = await sieutamphimFetchShow(slug);
      } catch (err: unknown) {
        const kind = classifyError(err);
        if (kind === "invalid_id_format") {
          await markStpShowUnopenable(accountId, slug).catch(() => undefined);
          logFailure("show-refresh-failed", err);
          return { ok: false, fetched: false, reason: "unopenable" };
        }
        if (kind !== "unknown_show") throw err;
        // Registry can be empty/unreadable after a restart while cached opaque
        // IDs still exist. Re-run the catalog once to re-register/flush show
        // IDs, then retry the same opaque ID at most once.
        try {
          await sieutamphimListShows();
        } catch (refreshErr: unknown) {
          logFailure("show-refresh-recover-failed", refreshErr);
          return { ok: false, fetched: false, reason: "open_failed" };
        }
        try {
          detail = await sieutamphimFetchShow(slug);
        } catch (retryErr: unknown) {
          const retryKind = classifyError(retryErr);
          if (
            retryKind === "unknown_show" ||
            retryKind === "invalid_id_format"
          ) {
            await markStpShowUnopenable(accountId, slug).catch(() => undefined);
          }
          if (retryKind === "invalid_id_format") {
            logFailure("show-refresh-failed", retryErr);
            return { ok: false, fetched: false, reason: "unopenable" };
          }
          logFailure("show-refresh-failed", retryErr);
          return { ok: false, fetched: false, reason: "open_failed" };
        }
      }
      if (!isHhpandaGateEnabled()) return { ok: true, fetched: false };
      await saveStpShow(accountId, detail);
      return { ok: true, fetched: true };
    } catch (err: unknown) {
      logFailure("show-refresh-failed", err);
      return { ok: false, fetched: false };
    }
  });
}
