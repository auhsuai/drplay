import { captureError } from "./errorLog";
import { hhpandaFetchShow, hhpandaListShows } from "./hhpandaApi";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import {
  HHPANDA_SHOWS_SCOPE,
  getHhpandaSyncState,
  hhpandaShowScope,
  saveHhpandaShow,
  saveHhpandaShows,
} from "./hhpandaIndex";

export const HHPANDA_CACHE_TTL_MS = 30 * 60 * 1000;
const LOG_SOURCE = "hhpandaRefresh";

export interface HhpandaRefreshResult {
  ok: boolean;
  fetched: boolean;
}

export interface HhpandaRefreshOptions {
  force?: boolean | undefined;
  now?: number | undefined;
  /** Called only when freshness checks decide a real fetch should start. */
  onFetchStart?: (() => void) | undefined;
}

// One in-flight refresh per account+scope: repeated mounts/renders join the
// same promise instead of issuing duplicate Tauri commands.
const inFlight = new Map<string, Promise<HhpandaRefreshResult>>();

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

export function isHhpandaCacheStale(
  sync: { lastSyncedAt: number } | null,
  nowMs: number,
  ttlMs: number = HHPANDA_CACHE_TTL_MS,
): boolean {
  if (sync === null) return true;
  return nowMs - sync.lastSyncedAt > ttlMs;
}

function dedupe(
  key: string,
  work: () => Promise<HhpandaRefreshResult>,
): Promise<HhpandaRefreshResult> {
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

export function ensureHhpandaShowsFresh(
  accountId: string,
  options: HhpandaRefreshOptions = {},
): Promise<HhpandaRefreshResult> {
  if (!isHhpandaGateEnabled()) {
    return Promise.resolve({ ok: true, fetched: false });
  }
  const key = `${accountId}|${HHPANDA_SHOWS_SCOPE}`;
  return dedupe(key, async () => {
    const now = options.now ?? Date.now();
    let sync;
    try {
      sync = await getHhpandaSyncState(accountId, HHPANDA_SHOWS_SCOPE);
    } catch {
      return { ok: false, fetched: false };
    }
    if (
      options.force !== true &&
      !isHhpandaCacheStale(sync, now, HHPANDA_CACHE_TTL_MS)
    ) {
      return { ok: true, fetched: false };
    }
    try {
      options.onFetchStart?.();
      const shows = await hhpandaListShows();
      if (!isHhpandaGateEnabled()) return { ok: true, fetched: false };
      await saveHhpandaShows(accountId, shows);
      return { ok: true, fetched: true };
    } catch (err: unknown) {
      logFailure("shows-refresh-failed", err);
      return { ok: false, fetched: false };
    }
  });
}

export function ensureHhpandaShowFresh(
  accountId: string,
  slug: string,
  options: HhpandaRefreshOptions = {},
): Promise<HhpandaRefreshResult> {
  if (!isHhpandaGateEnabled()) {
    return Promise.resolve({ ok: true, fetched: false });
  }
  const scope = hhpandaShowScope(slug);
  const key = `${accountId}|${scope}`;
  return dedupe(key, async () => {
    const now = options.now ?? Date.now();
    let sync;
    try {
      sync = await getHhpandaSyncState(accountId, scope);
    } catch {
      return { ok: false, fetched: false };
    }
    if (
      options.force !== true &&
      !isHhpandaCacheStale(sync, now, HHPANDA_CACHE_TTL_MS)
    ) {
      return { ok: true, fetched: false };
    }
    try {
      options.onFetchStart?.();
      const detail = await hhpandaFetchShow(slug);
      if (!isHhpandaGateEnabled()) return { ok: true, fetched: false };
      await saveHhpandaShow(accountId, detail);
      return { ok: true, fetched: true };
    } catch (err: unknown) {
      logFailure("show-refresh-failed", err);
      return { ok: false, fetched: false };
    }
  });
}
