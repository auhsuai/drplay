import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import {
  isCanonicalSource3EpisodeId,
  isCanonicalSource3ShowId,
} from "./sourceIds";

export const SOURCE3_LIST_SHOWS_COMMAND = "video_source_3_list_shows";
export const SOURCE3_SEARCH_SHOWS_COMMAND = "video_source_3_search_shows";
export const SOURCE3_FETCH_SHOW_COMMAND = "video_source_3_fetch_show";
export const SOURCE3_CACHE_COVER_COMMAND = "video_source_3_cache_cover";
export const SOURCE3_LIST_SHOWS_TIMEOUT_MS = 65_000;
export const SOURCE3_SEARCH_SHOWS_TIMEOUT_MS = 65_000;
export const SOURCE3_FETCH_SHOW_TIMEOUT_MS = 65_000;
export const SOURCE3_CACHE_COVER_TIMEOUT_MS = 30_000;

const LOG_SOURCE = "video-source-3";

export type Source3ShowSummary = {
  /** Opaque Rust-side show ID (`vs3_` + 24 hex). */
  slug: string;
  title: string;
  originTitle?: string | undefined;
  year?: number | undefined;
  episodeBadge?: string | undefined;
  langBadge?: string | undefined;
  hasCover?: boolean | undefined;
  /** Local permanent cover path (client-side only, from source3CacheCover). */
  coverPath?: string | undefined;
};

export type Source3Server = {
  key: string;
  label: string;
  kind: "hls" | "wrapped_hls";
  episodeCount: number;
};

export type Source3Choice = {
  /** Opaque Rust-side episode choice ID (`ve3_` + 24 hex). */
  id: string;
  serverKey: string;
  serverLabel: string;
  kind: "hls" | "wrapped_hls";
  playable: boolean;
};

export type Source3Episode = {
  key: string;
  label: string;
  choices: Source3Choice[];
};

export type Source3ShowDetail = {
  slug: string;
  title: string;
  originTitle?: string | undefined;
  year?: number | undefined;
  quality?: string | undefined;
  lang?: string | undefined;
  content?: string | undefined;
  categories: string[];
  countries: string[];
  episodeCurrent?: string | undefined;
  episodeTotal?: number | undefined;
  hasCover: boolean;
  servers: Source3Server[];
  episodes: Source3Episode[];
};

export type Source3ApiErrorKind =
  | "gate_disabled"
  | "timeout"
  | "command"
  | "parse"
  | "unknown"
  | "unknown_show"
  | "invalid_id_format"
  | "registry_unavailable"
  | "cover_not_found";

export class Source3ApiError extends Error {
  readonly kind: Source3ApiErrorKind;

  constructor(kind: Source3ApiErrorKind, message: string) {
    super(message);
    this.name = "Source3ApiError";
    this.kind = kind;
  }
}

const EP_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SERVER_KEY_PATTERN = /^[A-Za-z0-9:_-]{1,80}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const text = nonEmptyString(entry);
    if (text !== undefined && !out.includes(text)) out.push(text);
  }
  return out;
}

function allowedKind(value: unknown): "hls" | "wrapped_hls" | undefined {
  return value === "hls" || value === "wrapped_hls" ? value : undefined;
}

function normalizeSummary(raw: unknown): Source3ShowSummary | null {
  if (!isRecord(raw)) return null;
  const slug = nonEmptyString(raw.id);
  const title = nonEmptyString(raw.title);
  if (
    slug === undefined ||
    title === undefined ||
    !isCanonicalSource3ShowId(slug)
  ) {
    return null;
  }
  const originTitle = nonEmptyString(raw.originTitle);
  const year = optionalNumber(raw.year);
  const episodeBadge = nonEmptyString(raw.episodeBadge);
  const langBadge = nonEmptyString(raw.langBadge);
  return {
    slug,
    title,
    ...(originTitle !== undefined ? { originTitle } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(episodeBadge !== undefined ? { episodeBadge } : {}),
    ...(langBadge !== undefined ? { langBadge } : {}),
    hasCover: raw.hasCover === true,
  };
}

function normalizeList(raw: unknown): Source3ShowSummary[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: Source3ShowSummary[] = [];
  for (const entry of raw) {
    const summary = normalizeSummary(entry);
    if (summary === null || seen.has(summary.slug)) continue;
    seen.add(summary.slug);
    out.push(summary);
  }
  return out;
}

function normalizeServer(raw: unknown): Source3Server | null {
  if (!isRecord(raw)) return null;
  const key = nonEmptyString(raw.key);
  const label = nonEmptyString(raw.label);
  const kind = allowedKind(raw.kind);
  const count = optionalNumber(raw.episodeCount);
  if (
    key === undefined ||
    label === undefined ||
    kind === undefined ||
    count === undefined ||
    !SERVER_KEY_PATTERN.test(key) ||
    count < 0
  ) {
    return null;
  }
  return { key, label, kind, episodeCount: Math.floor(count) };
}

function normalizeDetail(raw: unknown): Source3ShowDetail | null {
  if (!isRecord(raw)) return null;
  const slug = nonEmptyString(raw.id);
  const title = nonEmptyString(raw.title);
  if (
    slug === undefined ||
    title === undefined ||
    !isCanonicalSource3ShowId(slug) ||
    !Array.isArray(raw.episodes)
  ) {
    return null;
  }
  const servers = new Map<string, Source3Server>();
  if (Array.isArray(raw.servers)) {
    for (const entry of raw.servers) {
      const server = normalizeServer(entry);
      if (server !== null && !servers.has(server.key)) {
        servers.set(server.key, server);
      }
    }
  }
  const episodes: Source3Episode[] = [];
  const seenEp = new Set<string>();
  const referencedServers = new Set<string>();
  for (const entry of raw.episodes) {
    if (!isRecord(entry)) continue;
    const key = nonEmptyString(entry.key);
    if (key === undefined || !EP_KEY_PATTERN.test(key) || seenEp.has(key)) {
      continue;
    }
    if (!Array.isArray(entry.choices)) continue;
    const label = nonEmptyString(entry.label) ?? key;
    const choices: Source3Choice[] = [];
    const seenChoices = new Set<string>();
    for (const rawChoice of entry.choices) {
      if (!isRecord(rawChoice) || rawChoice.playable !== true) continue;
      const id = nonEmptyString(rawChoice.id);
      const serverKey = nonEmptyString(rawChoice.serverKey);
      const kind = allowedKind(rawChoice.kind);
      if (
        id === undefined ||
        !isCanonicalSource3EpisodeId(id) ||
        serverKey === undefined ||
        kind === undefined ||
        seenChoices.has(id)
      ) {
        continue;
      }
      const server = servers.get(serverKey);
      if (server === undefined) continue;
      const serverLabel =
        nonEmptyString(rawChoice.serverLabel) ?? server.label;
      seenChoices.add(id);
      referencedServers.add(serverKey);
      choices.push({
        id,
        serverKey,
        serverLabel,
        kind,
        playable: true,
      });
    }
    if (choices.length === 0) continue;
    seenEp.add(key);
    episodes.push({ key, label, choices });
  }
  const visibleServers = Array.from(servers.values()).filter(
    (server) => referencedServers.has(server.key),
  );
  if (visibleServers.length === 0 || episodes.length === 0) {
    // A detail with no supported/playable server is hidden entirely.
    return { ...emptyDetail(slug, title, raw) };
  }
  const originTitle = nonEmptyString(raw.originTitle);
  const year = optionalNumber(raw.year);
  const quality = nonEmptyString(raw.quality);
  const lang = nonEmptyString(raw.lang);
  const content = nonEmptyString(raw.content);
  const episodeCurrent = nonEmptyString(raw.episodeCurrent);
  const episodeTotal = optionalNumber(raw.episodeTotal);
  return {
    slug,
    title,
    ...(originTitle !== undefined ? { originTitle } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(quality !== undefined ? { quality } : {}),
    ...(lang !== undefined ? { lang } : {}),
    ...(content !== undefined ? { content } : {}),
    categories: stringList(raw.categories),
    countries: stringList(raw.countries),
    ...(episodeCurrent !== undefined ? { episodeCurrent } : {}),
    ...(episodeTotal !== undefined ? { episodeTotal } : {}),
    hasCover: raw.hasCover === true,
    servers: visibleServers,
    episodes,
  };
}

function emptyDetail(
  slug: string,
  title: string,
  raw: Record<string, unknown>,
): Source3ShowDetail {
  const originTitle = nonEmptyString(raw.originTitle);
  const year = optionalNumber(raw.year);
  const quality = nonEmptyString(raw.quality);
  const lang = nonEmptyString(raw.lang);
  const content = nonEmptyString(raw.content);
  const episodeCurrent = nonEmptyString(raw.episodeCurrent);
  const episodeTotal = optionalNumber(raw.episodeTotal);
  return {
    slug,
    title,
    ...(originTitle !== undefined ? { originTitle } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(quality !== undefined ? { quality } : {}),
    ...(lang !== undefined ? { lang } : {}),
    ...(content !== undefined ? { content } : {}),
    categories: stringList(raw.categories),
    countries: stringList(raw.countries),
    ...(episodeCurrent !== undefined ? { episodeCurrent } : {}),
    ...(episodeTotal !== undefined ? { episodeTotal } : {}),
    hasCover: raw.hasCover === true,
    servers: [],
    episodes: [],
  };
}

function classifyError(error: unknown): Source3ApiErrorKind {
  if (error instanceof Source3ApiError) return error.kind;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (typeof error === "string" || error instanceof Error) return "command";
  return "unknown";
}

function errorText(error: unknown): string {
  return typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : "";
}

function rustErrorCode(error: unknown): string | undefined {
  const match = /^([a-z][a-z0-9_]*)\s+\[/i.exec(errorText(error).trim());
  return match?.[1]?.toLowerCase();
}

function isCoverNotFoundError(error: unknown): boolean {
  return (
    rustErrorCode(error) === "cover_not_found" ||
    errorText(error).includes("cover_not_found")
  );
}

function isUnknownShowIdError(error: unknown): boolean {
  return rustErrorCode(error) === "unknown_show_id";
}

function isInvalidIdFormatError(error: unknown): boolean {
  return rustErrorCode(error) === "invalid_id_format";
}

function isRegistryUnavailableError(error: unknown): boolean {
  return rustErrorCode(error) === "registry_unavailable";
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
    return await Promise.race([invoke<T>(command, args), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runCommand<T>(
  label: "list-shows" | "search-shows" | "fetch-show" | "cache-cover",
  command: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  normalize: (raw: unknown) => T | null,
): Promise<T> {
  if (!isHhpandaGateEnabled()) {
    throw new Source3ApiError("gate_disabled", `${command} skipped: gate off`);
  }
  try {
    const raw = await invokeWithTimeout<unknown>(command, args, timeoutMs);
    const value = normalize(raw);
    if (value === null) {
      throw new Source3ApiError("parse", `${command} returned malformed data`);
    }
    return value;
  } catch (error: unknown) {
    if (isCoverNotFoundError(error)) {
      throw new Source3ApiError("cover_not_found", `${command} cover not found`);
    }
    if (isUnknownShowIdError(error)) {
      const kind = "unknown_show";
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `video-source-3-${label}-failed:${kind}`,
      });
      throw new Source3ApiError(kind, `${command} failed (unknown_show)`);
    }
    if (isInvalidIdFormatError(error)) {
      const kind = "invalid_id_format";
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `video-source-3-${label}-failed:${kind}`,
      });
      throw new Source3ApiError(kind, `${command} failed (${kind})`);
    }
    if (isRegistryUnavailableError(error)) {
      const kind = "registry_unavailable";
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `video-source-3-${label}-failed:${kind}`,
      });
      throw new Source3ApiError(kind, `${command} failed (${kind})`);
    }
    const kind = classifyError(error);
    if (error instanceof Source3ApiError && error.kind === kind) throw error;
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `video-source-3-${label}-failed:${kind}`,
    });
    throw new Source3ApiError(kind, `${command} failed (${kind})`);
  }
}

export function source3ListShows(): Promise<Source3ShowSummary[]> {
  return runCommand(
    "list-shows",
    SOURCE3_LIST_SHOWS_COMMAND,
    {},
    SOURCE3_LIST_SHOWS_TIMEOUT_MS,
    normalizeList,
  );
}

export function source3SearchShows(
  query: string,
): Promise<Source3ShowSummary[]> {
  const trimmed = query.trim();
  if (trimmed === "") return Promise.resolve([]);
  return runCommand(
    "search-shows",
    SOURCE3_SEARCH_SHOWS_COMMAND,
    { query: trimmed },
    SOURCE3_SEARCH_SHOWS_TIMEOUT_MS,
    normalizeList,
  );
}

export function source3FetchShow(showId: string): Promise<Source3ShowDetail> {
  if (!isCanonicalSource3ShowId(showId)) {
    return Promise.reject(
      new Source3ApiError(
        "invalid_id_format",
        `${SOURCE3_FETCH_SHOW_COMMAND} failed (invalid_id_format)`,
      ),
    );
  }
  return runCommand(
    "fetch-show",
    SOURCE3_FETCH_SHOW_COMMAND,
    { showId },
    SOURCE3_FETCH_SHOW_TIMEOUT_MS,
    normalizeDetail,
  );
}

export function source3CacheCover(id: string): Promise<string> {
  if (!isCanonicalSource3ShowId(id)) {
    return Promise.reject(
      new Source3ApiError(
        "invalid_id_format",
        `${SOURCE3_CACHE_COVER_COMMAND} failed (invalid_id_format)`,
      ),
    );
  }
  return runCommand(
    "cache-cover",
    SOURCE3_CACHE_COVER_COMMAND,
    { id },
    SOURCE3_CACHE_COVER_TIMEOUT_MS,
    (raw) => nonEmptyString(raw) ?? null,
  );
}
