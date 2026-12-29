import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";

export const HHPANDA_LIST_SHOWS_COMMAND = "hhpanda_list_shows";
export const HHPANDA_FETCH_UPDATES_COMMAND = "hhpanda_fetch_updates";
export const HHPANDA_FETCH_SHOW_COMMAND = "hhpanda_fetch_show";
export const HHPANDA_SEARCH_SHOWS_COMMAND = "hhpanda_search_shows";
export const HHPANDA_CACHE_COVER_COMMAND = "hhpanda_cache_cover";
export const HHPANDA_LIST_SHOWS_TIMEOUT_MS = 45_000;
export const HHPANDA_FETCH_UPDATES_TIMEOUT_MS = 45_000;
export const HHPANDA_FETCH_SHOW_TIMEOUT_MS = 25_000;
export const HHPANDA_SEARCH_SHOWS_TIMEOUT_MS = 15_000;
export const HHPANDA_CACHE_COVER_TIMEOUT_MS = 30_000;

const LOG_SOURCE = "hhpanda";
const SLUG_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
const EP_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type HhpandaShowSummary = {
  slug: string;
  title: string;
  url: string;
  postId?: number | undefined;
  thumbnail?: string | undefined;
  enName?: string | undefined;
  modified?: string | undefined;
  /** Local permanent cover path from hhpanda_cache_cover (client-side only). */
  coverPath?: string | undefined;
};

export type HhpandaEpisode = {
  postId: string;
  ep: string;
  sv: 1 | 2;
  href: string;
  label?: string | undefined;
};

export type HhpandaShowDetail = {
  slug: string;
  title: string;
  url: string;
  postId?: string | undefined;
  thumbnail?: string | undefined;
  episodes: HhpandaEpisode[];
};

export type HhpandaUpdatesPage = {
  shows: HhpandaShowSummary[];
  latestModified?: string | undefined;
};

export type HhpandaApiErrorKind =
  | "gate_disabled"
  | "timeout"
  | "command"
  | "parse"
  | "unknown"
  | "cover_not_found";

export class HhpandaApiError extends Error {
  readonly kind: HhpandaApiErrorKind;

  constructor(kind: HhpandaApiErrorKind, message: string) {
    super(message);
    this.name = "HhpandaApiError";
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

function normalizeSummary(raw: unknown): HhpandaShowSummary | null {
  if (!isRecord(raw)) return null;
  const slug = nonEmptyString(raw.slug);
  const title = nonEmptyString(raw.title);
  const url = nonEmptyString(raw.url);
  if (
    slug === undefined ||
    title === undefined ||
    url === undefined ||
    !SLUG_PATTERN.test(slug)
  ) {
    return null;
  }
  const postId =
    typeof raw.postId === "number" &&
    Number.isInteger(raw.postId) &&
    raw.postId > 0
      ? raw.postId
      : undefined;
  const thumbnail = nonEmptyString(raw.thumbnail);
  const enName = nonEmptyString(raw.enName);
  const modified = nonEmptyString(raw.modified);
  return {
    slug,
    title,
    url,
    ...(postId !== undefined ? { postId } : {}),
    ...(thumbnail !== undefined ? { thumbnail } : {}),
    ...(enName !== undefined ? { enName } : {}),
    ...(modified !== undefined ? { modified } : {}),
  };
}

function normalizeList(raw: unknown): HhpandaShowSummary[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: HhpandaShowSummary[] = [];
  for (const entry of raw) {
    const summary = normalizeSummary(entry);
    if (summary === null || seen.has(summary.slug)) continue;
    seen.add(summary.slug);
    out.push(summary);
  }
  return out;
}

function normalizeUpdatesPage(raw: unknown): HhpandaUpdatesPage | null {
  if (!isRecord(raw)) return null;
  const shows = normalizeList(raw.shows);
  if (shows === null) return null;
  const latestModified = nonEmptyString(raw.latestModified);
  return {
    shows,
    ...(latestModified !== undefined ? { latestModified } : {}),
  };
}

function normalizeEpisode(raw: unknown): HhpandaEpisode | null {
  if (!isRecord(raw)) return null;
  const postId = nonEmptyString(raw.postId);
  const ep = nonEmptyString(raw.ep);
  const sv = raw.sv;
  const href = nonEmptyString(raw.href);
  if (
    postId === undefined ||
    ep === undefined ||
    href === undefined ||
    !EP_PATTERN.test(ep) ||
    (sv !== 1 && sv !== 2)
  ) {
    return null;
  }
  const label = nonEmptyString(raw.label);
  return {
    postId,
    ep,
    sv,
    href,
    ...(label !== undefined ? { label } : {}),
  };
}

function normalizeDetail(raw: unknown): HhpandaShowDetail | null {
  if (!isRecord(raw)) return null;
  const slug = nonEmptyString(raw.slug);
  const title = nonEmptyString(raw.title);
  const url = nonEmptyString(raw.url);
  if (
    slug === undefined ||
    title === undefined ||
    url === undefined ||
    !SLUG_PATTERN.test(slug) ||
    !Array.isArray(raw.episodes)
  ) {
    return null;
  }
  const episodes: HhpandaEpisode[] = [];
  const seen = new Set<string>();
  for (const entry of raw.episodes) {
    const episode = normalizeEpisode(entry);
    if (episode === null) continue;
    const key = `${episode.ep}\u0000${String(episode.sv)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    episodes.push(episode);
  }
  const postId = nonEmptyString(raw.postId);
  const thumbnail = nonEmptyString(raw.thumbnail);
  return {
    slug,
    title,
    url,
    ...(postId !== undefined ? { postId } : {}),
    ...(thumbnail !== undefined ? { thumbnail } : {}),
    episodes,
  };
}

function classifyError(error: unknown): HhpandaApiErrorKind {
  if (error instanceof HhpandaApiError) return error.kind;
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
  args: Record<string, unknown> | undefined,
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
    const call =
      args === undefined ? invoke<T>(command) : invoke<T>(command, args);
    return await Promise.race([call, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runCommand<T>(
  label:
    | "list-shows"
    | "fetch-updates"
    | "fetch-show"
    | "search-shows"
    | "cache-cover",
  command: string,
  args: Record<string, unknown> | undefined,
  timeoutMs: number,
  normalize: (raw: unknown) => T | null,
): Promise<T> {
  if (!isHhpandaGateEnabled()) {
    throw new HhpandaApiError("gate_disabled", `${command} skipped: gate off`);
  }
  try {
    const raw = await invokeWithTimeout<unknown>(command, args, timeoutMs);
    const value = normalize(raw);
    if (value === null) {
      throw new HhpandaApiError("parse", `${command} returned malformed data`);
    }
    return value;
  } catch (error: unknown) {
    if (isCoverNotFoundError(error)) {
      // Permanent 404/410 poster miss: already logged at debug Rust-side, so
      // skip captureError and let the cover queue mark the slug as skipped.
      throw new HhpandaApiError("cover_not_found", `${command} cover not found`);
    }
    const kind = classifyError(error);
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `hhpanda-${label}-failed:${kind}`,
    });
    if (error instanceof HhpandaApiError && error.kind === kind) throw error;
    throw new HhpandaApiError(kind, `${command} failed (${kind})`);
  }
}

export function hhpandaListShows(): Promise<HhpandaShowSummary[]> {
  return runCommand(
    "list-shows",
    HHPANDA_LIST_SHOWS_COMMAND,
    undefined,
    HHPANDA_LIST_SHOWS_TIMEOUT_MS,
    normalizeList,
  );
}

export function hhpandaFetchUpdates(
  modifiedAfter?: string | null,
): Promise<HhpandaUpdatesPage> {
  const cursor = typeof modifiedAfter === "string" ? modifiedAfter.trim() : "";
  return runCommand(
    "fetch-updates",
    HHPANDA_FETCH_UPDATES_COMMAND,
    { modifiedAfter: cursor === "" ? null : cursor },
    HHPANDA_FETCH_UPDATES_TIMEOUT_MS,
    normalizeUpdatesPage,
  );
}

export function hhpandaFetchShow(
  slugOrUrl: string,
): Promise<HhpandaShowDetail> {
  return runCommand(
    "fetch-show",
    HHPANDA_FETCH_SHOW_COMMAND,
    { slugOrUrl },
    HHPANDA_FETCH_SHOW_TIMEOUT_MS,
    normalizeDetail,
  );
}

function normalizeCoverPath(raw: unknown): string | null {
  return nonEmptyString(raw) ?? null;
}

export function hhpandaCacheCover(slug: string, url: string): Promise<string> {
  return runCommand(
    "cache-cover",
    HHPANDA_CACHE_COVER_COMMAND,
    { slug, url },
    HHPANDA_CACHE_COVER_TIMEOUT_MS,
    normalizeCoverPath,
  );
}

export function hhpandaSearchShows(
  query: string,
): Promise<HhpandaShowSummary[]> {
  const trimmed = query.trim();
  if (trimmed === "") return Promise.resolve([]);
  return runCommand(
    "search-shows",
    HHPANDA_SEARCH_SHOWS_COMMAND,
    { query: trimmed },
    HHPANDA_SEARCH_SHOWS_TIMEOUT_MS,
    normalizeList,
  );
}
