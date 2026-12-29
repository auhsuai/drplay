import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";

export const STP_GET_BASE_URL_COMMAND = "sieutamphim_get_base_url";
export const STP_LIST_SHOWS_COMMAND = "sieutamphim_list_shows";
export const STP_SEARCH_SHOWS_COMMAND = "sieutamphim_search_shows";
export const STP_FETCH_SHOW_COMMAND = "sieutamphim_fetch_show";
export const STP_FETCH_UPDATES_COMMAND = "sieutamphim_fetch_updates";
export const STP_CACHE_COVER_COMMAND = "sieutamphim_cache_cover";
export const STP_GET_BASE_URL_TIMEOUT_MS = 65_000;
export const STP_LIST_SHOWS_TIMEOUT_MS = 65_000;
export const STP_SEARCH_SHOWS_TIMEOUT_MS = 65_000;
export const STP_FETCH_SHOW_TIMEOUT_MS = 45_000;
export const STP_FETCH_UPDATES_TIMEOUT_MS = 65_000;
export const STP_CACHE_COVER_TIMEOUT_MS = 30_000;

const LOG_SOURCE = "sieutamphim";
const SLUG_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
const EP_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type StpShowSummary = {
  slug: string;
  title: string;
  url?: string | undefined;
  poster?: string | undefined;
  lastmod?: string | undefined;
  /** Local permanent cover path from sieutamphim_cache_cover (client-side only). */
  coverPath?: string | undefined;
};

export type StpEpisode = {
  ep: string;
  label?: string | undefined;
  servers: string[];
  hasHx: boolean;
  hasKp: boolean;
};

export type StpShowDetail = {
  slug: string;
  title: string;
  url?: string | undefined;
  poster?: string | undefined;
  currentEp?: string | undefined;
  servers?: string[] | undefined;
  episodes: StpEpisode[];
};

export type StpUpdatesPage = {
  shows: StpShowSummary[];
  latestModified?: string | undefined;
};

export type StpApiErrorKind =
  | "gate_disabled"
  | "timeout"
  | "command"
  | "parse"
  | "unknown"
  | "cover_not_found";

export class StpApiError extends Error {
  readonly kind: StpApiErrorKind;

  constructor(kind: StpApiErrorKind, message: string) {
    super(message);
    this.name = "StpApiError";
    this.kind = kind;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function normalizeServers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    const server = nonEmptyString(entry);
    if (server !== undefined && !out.includes(server)) out.push(server);
  }
  return out;
}

function normalizeSummary(raw: unknown): StpShowSummary | null {
  if (!isRecord(raw)) return null;
  const slug = nonEmptyString(raw.slug);
  const title = nonEmptyString(raw.title);
  if (
    slug === undefined ||
    title === undefined ||
    !SLUG_PATTERN.test(slug)
  ) {
    return null;
  }
  const url = nonEmptyString(raw.url);
  const poster = nonEmptyString(raw.poster);
  const lastmod = nonEmptyString(raw.lastmod);
  return {
    slug,
    title,
    ...(url !== undefined ? { url } : {}),
    ...(poster !== undefined ? { poster } : {}),
    ...(lastmod !== undefined ? { lastmod } : {}),
  };
}

function normalizeList(raw: unknown): StpShowSummary[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: StpShowSummary[] = [];
  for (const entry of raw) {
    const summary = normalizeSummary(entry);
    if (summary === null || seen.has(summary.slug)) continue;
    seen.add(summary.slug);
    out.push(summary);
  }
  return out;
}

function normalizeUpdates(raw: unknown): StpUpdatesPage | null {
  if (!isRecord(raw) || !Array.isArray(raw.shows)) return null;
  const shows = normalizeList(raw.shows);
  if (shows === null) return null;
  const latestModified = nonEmptyString(raw.latestModified);
  return {
    shows,
    ...(latestModified !== undefined ? { latestModified } : {}),
  };
}

function normalizeEpisode(raw: unknown): StpEpisode | null {
  if (!isRecord(raw)) return null;
  const ep = nonEmptyString(raw.ep);
  if (ep === undefined || !EP_PATTERN.test(ep)) return null;
  const label = nonEmptyString(raw.label);
  return {
    ep,
    ...(label !== undefined ? { label } : {}),
    servers: normalizeServers(raw.servers),
    hasHx: raw.hasHx === true,
    hasKp: raw.hasKp === true,
  };
}

function normalizeDetail(raw: unknown): StpShowDetail | null {
  if (!isRecord(raw)) return null;
  const slug = nonEmptyString(raw.slug);
  const title = nonEmptyString(raw.title);
  if (
    slug === undefined ||
    title === undefined ||
    !SLUG_PATTERN.test(slug) ||
    !Array.isArray(raw.episodes)
  ) {
    return null;
  }
  const episodes: StpEpisode[] = [];
  const seen = new Set<string>();
  for (const entry of raw.episodes) {
    const episode = normalizeEpisode(entry);
    if (episode === null) continue;
    const key = episode.ep.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    episodes.push(episode);
  }
  const url = nonEmptyString(raw.url);
  const poster = nonEmptyString(raw.poster);
  const currentEp = nonEmptyString(raw.currentEp);
  const servers = normalizeServers(raw.servers);
  return {
    slug,
    title,
    ...(url !== undefined ? { url } : {}),
    ...(poster !== undefined ? { poster } : {}),
    ...(currentEp !== undefined ? { currentEp } : {}),
    ...(servers.length > 0 ? { servers } : {}),
    episodes,
  };
}

function classifyError(error: unknown): StpApiErrorKind {
  if (error instanceof StpApiError) return error.kind;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (typeof error === "string" || error instanceof Error) return "command";
  return "unknown";
}

function isCoverNotFoundError(error: unknown): boolean {
  const text =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : "";
  return text.includes("cover_not_found");
}

async function invokeWithTimeout<T>(
  command: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new Error(`${command} timed out`);
        timeoutError.name = "TimeoutError";
        reject(timeoutError);
      }, timeoutMs);
    });
    return await Promise.race([
      invoke<T>(command, args),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runCommand<T>(
  label:
    | "get-base-url"
    | "list-shows"
    | "fetch-updates"
    | "search-shows"
    | "fetch-show"
    | "cache-cover",
  command: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  normalize: (raw: unknown) => T | null,
): Promise<T> {
  if (!isHhpandaGateEnabled()) {
    throw new StpApiError("gate_disabled", `${command} skipped: gate off`);
  }
  try {
    const raw = await invokeWithTimeout<unknown>(command, args, timeoutMs);
    const value = normalize(raw);
    if (value === null) {
      throw new StpApiError("parse", `${command} returned malformed data`);
    }
    return value;
  } catch (error: unknown) {
    if (isCoverNotFoundError(error)) {
      // Permanent 404/410 poster miss: already logged at debug Rust-side, so
      // skip captureError and let the cover queue mark the slug as skipped.
      throw new StpApiError("cover_not_found", `${command} cover not found`);
    }
    const kind = classifyError(error);
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `stp-${label}-failed:${kind}`,
    });
    if (error instanceof StpApiError && error.kind === kind) throw error;
    throw new StpApiError(kind, `${command} failed (${kind})`);
  }
}

export function sieutamphimGetBaseUrl(baseOverride?: string): Promise<string> {
  return runCommand(
    "get-base-url",
    STP_GET_BASE_URL_COMMAND,
    { baseOverride: baseOverride ?? null },
    STP_GET_BASE_URL_TIMEOUT_MS,
    (raw) => nonEmptyString(raw) ?? null,
  );
}

export function sieutamphimListShows(
  baseOverride?: string,
): Promise<StpShowSummary[]> {
  return runCommand(
    "list-shows",
    STP_LIST_SHOWS_COMMAND,
    { baseOverride: baseOverride ?? null },
    STP_LIST_SHOWS_TIMEOUT_MS,
    normalizeList,
  );
}

export function sieutamphimFetchUpdates(
  modifiedAfter?: string | null,
  baseOverride?: string,
): Promise<StpUpdatesPage> {
  return runCommand(
    "fetch-updates",
    STP_FETCH_UPDATES_COMMAND,
    { modifiedAfter: modifiedAfter ?? null, baseOverride: baseOverride ?? null },
    STP_FETCH_UPDATES_TIMEOUT_MS,
    normalizeUpdates,
  );
}

export function sieutamphimFetchShow(
  slugOrUrl: string,
  baseOverride?: string,
): Promise<StpShowDetail> {
  return runCommand(
    "fetch-show",
    STP_FETCH_SHOW_COMMAND,
    { slugOrUrl, baseOverride: baseOverride ?? null },
    STP_FETCH_SHOW_TIMEOUT_MS,
    normalizeDetail,
  );
}

export function sieutamphimSearchShows(
  query: string,
): Promise<StpShowSummary[]> {
  const trimmed = query.trim();
  if (trimmed === "") return Promise.resolve([]);
  return runCommand(
    "search-shows",
    STP_SEARCH_SHOWS_COMMAND,
    { query: trimmed, baseOverride: null },
    STP_SEARCH_SHOWS_TIMEOUT_MS,
    normalizeList,
  );
}

export function sieutamphimCacheCover(
  slug: string,
  poster: string,
): Promise<string> {
  return runCommand(
    "cache-cover",
    STP_CACHE_COVER_COMMAND,
    { slug, poster, baseOverride: null },
    STP_CACHE_COVER_TIMEOUT_MS,
    (raw) => nonEmptyString(raw) ?? null,
  );
}
