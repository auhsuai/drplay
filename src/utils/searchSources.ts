import { captureError } from "./errorLog";
import { safeLocalStorageGet, safeLocalStorageSet } from "./storageKeys";
import type { RootSource } from "./rootFolders";

/**
 * Persistent search-source filter for Root Folders. Shared by web show search,
 * the local Drive/Telegram worker and the remote Drive half; internal searches
 * inside a concrete tree ignore it.
 */
export interface SearchSources {
  readonly web: boolean;
  readonly drive: boolean;
  readonly telegram: boolean;
}

export type SearchSourceKey = keyof SearchSources;

export const SEARCH_SOURCES_KEY = "drplay_search_sources";
export const SEARCH_SOURCES_CHANGED_EVENT = "search-sources-changed";
export const SEARCH_SOURCES_VERSION = 1;

export const DEFAULT_SEARCH_SOURCES: SearchSources = {
  web: true,
  drive: false,
  telegram: false,
};

const LOG_SOURCE = "searchSources";

interface StoredSearchSources {
  readonly version: typeof SEARCH_SOURCES_VERSION;
  readonly web: boolean;
  readonly drive: boolean;
  readonly telegram: boolean;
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
    message: `search-sources-parse-failed:${reason}`,
  });
}

function parseStoredSources(raw: string): SearchSources | null {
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
    record.version !== SEARCH_SOURCES_VERSION ||
    typeof record.web !== "boolean" ||
    typeof record.drive !== "boolean" ||
    typeof record.telegram !== "boolean"
  ) {
    logParseFailure("invalid-shape");
    return null;
  }
  return {
    web: record.web,
    drive: record.drive,
    telegram: record.telegram,
  };
}

export function readSearchSources(): SearchSources {
  const raw = safeLocalStorageGet(
    SEARCH_SOURCES_KEY,
    "search-sources-read",
    LOG_SOURCE,
  );
  if (raw === null) return DEFAULT_SEARCH_SOURCES;
  return parseStoredSources(raw) ?? DEFAULT_SEARCH_SOURCES;
}

function dispatchSearchSourcesChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(SEARCH_SOURCES_CHANGED_EVENT));
}

export function writeSearchSources(sources: SearchSources): void {
  const payload: StoredSearchSources = {
    version: SEARCH_SOURCES_VERSION,
    web: sources.web,
    drive: sources.drive,
    telegram: sources.telegram,
  };
  safeLocalStorageSet(
    SEARCH_SOURCES_KEY,
    JSON.stringify(payload),
    "search-sources-write",
    LOG_SOURCE,
  );
  dispatchSearchSourcesChanged();
}

/**
 * Subscribes to same-window writes (custom event) and cross-window writes
 * (DOM storage event for our key only), same contract as displayFilter.
 */
export function subscribeSearchSources(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Window-less runtime: nothing was bound.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== SEARCH_SOURCES_KEY) return;
    listener();
  };
  window.addEventListener(SEARCH_SOURCES_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(SEARCH_SOURCES_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

export function searchSourceForRootSource(source: RootSource): SearchSourceKey {
  switch (source) {
    case "telegram":
      return "telegram";
    case "google":
    case "shared":
      return "drive";
    case "hhpanda":
    case "sieutamphim":
    case "source3":
    case "sports":
      return "web";
  }
}

export function isRootAllowedBySearchSources(
  source: RootSource,
  sources: SearchSources,
): boolean {
  return sources[searchSourceForRootSource(source)];
}
