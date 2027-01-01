import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { isCanonicalSource3ShowId } from "./sourceIds";
import { source3FetchShow, source3ListShows } from "./source3Api";
import {
  SOURCE3_SHOWS_SCOPE,
  getSource3Show,
  getSource3SyncState,
  markSource3ShowUnopenable,
  saveSource3Show,
  saveSource3Shows,
  source3ShowScope,
} from "./source3Index";

export const SOURCE3_CACHE_TTL_MS = 30 * 60 * 1000;
const LOG_SOURCE = "video-source-3-refresh";

export interface Source3RefreshResult {
  ok: boolean;
  fetched: boolean;
  reason?: "unopenable" | "open_failed" | undefined;
}

export interface Source3RefreshOptions {
  force?: boolean | undefined;
  now?: number | undefined;
  /** Called only when freshness checks decide a real fetch should start. */
  onFetchStart?: (() => void) | undefined;
}

const inFlight = new Map<string, Promise<Source3RefreshResult>>();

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

export function isSource3CacheStale(
  sync: { lastSyncedAt: number } | null,
  nowMs: number,
  ttlMs: number = SOURCE3_CACHE_TTL_MS,
): boolean {
  if (sync === null) return true;
  return nowMs - sync.lastSyncedAt > ttlMs;
}

function dedupe(
  key: string,
  work: () => Promise<Source3RefreshResult>,
): Promise<Source3RefreshResult> {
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

export function ensureSource3ShowsFresh(
  accountId: string,
  options: Source3RefreshOptions = {},
): Promise<Source3RefreshResult> {
  if (!isHhpandaGateEnabled()) {
    return Promise.resolve({ ok: true, fetched: false });
  }
  const key = `${accountId}|${SOURCE3_SHOWS_SCOPE}`;
  return dedupe(key, async () => {
    const now = options.now ?? Date.now();
    let sync;
    try {
      sync = await getSource3SyncState(accountId, SOURCE3_SHOWS_SCOPE);
    } catch {
      return { ok: false, fetched: false };
    }
    if (
      options.force !== true &&
      !isSource3CacheStale(sync, now, SOURCE3_CACHE_TTL_MS)
    ) {
      return { ok: true, fetched: false };
    }
    try {
      options.onFetchStart?.();
      const shows = await source3ListShows();
      if (!isHhpandaGateEnabled()) return { ok: true, fetched: false };
      await saveSource3Shows(accountId, shows);
      return { ok: true, fetched: true };
    } catch (err: unknown) {
      logFailure("shows-refresh-failed", err);
      return { ok: false, fetched: false };
    }
  });
}

export function ensureSource3ShowFresh(
  accountId: string,
  showId: string,
  options: Source3RefreshOptions = {},
): Promise<Source3RefreshResult> {
  if (!isHhpandaGateEnabled()) {
    return Promise.resolve({ ok: true, fetched: false });
  }
  if (!isCanonicalSource3ShowId(showId)) {
    return Promise.resolve({
      ok: false,
      fetched: false,
      reason: "unopenable",
    });
  }
  const scope = source3ShowScope(showId);
  const key = `${accountId}|${scope}`;
  return dedupe(key, async () => {
    const now = options.now ?? Date.now();
    let sync;
    let row;
    try {
      [row, sync] = await Promise.all([
        getSource3Show(accountId, showId),
        getSource3SyncState(accountId, scope),
      ]);
      if (row?.unopenable === true || row?.sourceUnavailable === true) {
        return { ok: false, fetched: false, reason: "unopenable" };
      }
    } catch {
      return { ok: false, fetched: false };
    }
    if (
      options.force !== true &&
      !isSource3CacheStale(sync, now, SOURCE3_CACHE_TTL_MS)
    ) {
      return { ok: true, fetched: false };
    }
    try {
      options.onFetchStart?.();
      let detail;
      try {
        detail = await source3FetchShow(showId);
      } catch (err: unknown) {
        const kind = classifyError(err);
        if (kind === "invalid_id_format") {
          await markSource3ShowUnopenable(accountId, showId).catch(
            () => undefined,
          );
          logFailure("show-refresh-failed", err);
          return { ok: false, fetched: false, reason: "unopenable" };
        }
        if (kind !== "unknown_show") throw err;
        // Registry can be empty after a restart while cached opaque IDs still
        // exist. Re-run the catalog once, then retry the same opaque ID once.
        try {
          await source3ListShows();
        } catch (refreshErr: unknown) {
          logFailure("show-refresh-recover-failed", refreshErr);
          return { ok: false, fetched: false, reason: "open_failed" };
        }
        try {
          detail = await source3FetchShow(showId);
        } catch (retryErr: unknown) {
          const retryKind = classifyError(retryErr);
          if (
            retryKind === "unknown_show" ||
            retryKind === "invalid_id_format"
          ) {
            await markSource3ShowUnopenable(accountId, showId).catch(
              () => undefined,
            );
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
      await saveSource3Show(accountId, detail);
      return { ok: true, fetched: true };
    } catch (err: unknown) {
      logFailure("show-refresh-failed", err);
      return { ok: false, fetched: false };
    }
  });
}
