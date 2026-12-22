import { captureError } from "./errorLog";
import { safeLocalStorageGet, safeLocalStorageSet } from "./storageKeys";

/**
 * Persistent, app-wide display filter for file/folder browsing. Unlike the
 * session-only search filter (which lives in component state), this view
 * setting is serialized as versioned JSON and survives reloads/restarts.
 */
export const DISPLAY_FILTER_KEY = "drplay_display_filter";
export const DISPLAY_FILTER_CHANGED_EVENT = "display-filter-changed";
export const DISPLAY_FILTER_VERSION = 1;

const LOG_SOURCE = "displayFilter";

interface StoredDisplayFilter {
  readonly version: typeof DISPLAY_FILTER_VERSION;
  readonly query: string;
}

function errorName(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

function logParseFailure(reason: string): void {
  void captureError({
    level: "warn",
    source: LOG_SOURCE,
    message: `display-filter-parse-failed:${reason}`,
  });
}

function parseStoredQuery(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    logParseFailure(errorName(err));
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    logParseFailure("invalid-shape");
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.version !== DISPLAY_FILTER_VERSION ||
    typeof record.query !== "string"
  ) {
    logParseFailure("invalid-shape");
    return null;
  }
  return record.query;
}

export function readDisplayFilterQuery(): string {
  const raw = safeLocalStorageGet(
    DISPLAY_FILTER_KEY,
    "display-filter-read",
    LOG_SOURCE,
  );
  if (raw === null) return "";
  return parseStoredQuery(raw) ?? "";
}

function dispatchDisplayFilterChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(DISPLAY_FILTER_CHANGED_EVENT));
}

export function writeDisplayFilterQuery(query: string): void {
  const payload: StoredDisplayFilter = {
    version: DISPLAY_FILTER_VERSION,
    query,
  };
  safeLocalStorageSet(
    DISPLAY_FILTER_KEY,
    JSON.stringify(payload),
    "display-filter-write",
    LOG_SOURCE,
  );
  dispatchDisplayFilterChanged();
}

/**
 * Subscribes to same-window writes (custom event) and cross-window writes
 * (DOM storage event for our key only). Mirrors displaySettings so every
 * mounted view follows the panel immediately; returns the disposer.
 */
export function subscribeDisplayFilter(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Window-less runtime: nothing was bound.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== DISPLAY_FILTER_KEY) return;
    listener();
  };
  window.addEventListener(DISPLAY_FILTER_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(DISPLAY_FILTER_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}
