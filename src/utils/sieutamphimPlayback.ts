import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { isCanonicalStpShowId } from "./sourceIds";

export const STP_OPEN_STREAM_COMMAND = "video_source_2_open_stream";
export const STP_CLOSE_STREAM_COMMAND = "video_source_2_close_stream";
export const STP_PROXY_START_COMMAND = "stream_proxy_start";
export const STP_OPEN_STREAM_TIMEOUT_MS = 60_000;
export const STP_CLOSE_STREAM_TIMEOUT_MS = 5_000;
export const STP_PROXY_START_TIMEOUT_MS = 10_000;

export type StpQuality = "1080" | "720" | "360";
export type StpServer = "hx" | "kp";
export type StpEngine = "hx" | "kp";

const LOG_SOURCE = "video-source-2";
const LOCAL_PROXY_PREFIX = "http://127.0.0.1:";
const STP_ROUTE_MARKER = "/v2/";
const PROXY_NOT_STARTED_MESSAGE = "stream proxy is not started";
const DEFAULT_QUALITY: StpQuality = "1080";

export type StpPlaybackErrorKind =
  | "gate_disabled"
  | "no_metadata"
  | "source_unavailable"
  | "timeout"
  | "command"
  | "proxy_start"
  | "proxy_not_started"
  | "parse"
  | "aborted";

export class StpPlaybackError extends Error {
  readonly kind: StpPlaybackErrorKind;
  readonly rustCode: string | undefined;

  constructor(kind: StpPlaybackErrorKind, message?: string, rustCode?: string) {
    const resolvedCode =
      rustCode ?? (message !== undefined ? parseRustCode(message) : undefined);
    super(message ?? kind);
    this.name = "StpPlaybackError";
    this.kind = kind;
    this.rustCode = resolvedCode;
  }
}

export type StpOpenStreamHandle = {
  url: string;
  engine: StpEngine;
  server: StpServer;
  quality: StpQuality;
  title?: string | undefined;
};

export type StpPlaybackSource = {
  trackId: string;
  slug: string;
  ep: string;
  quality: StpQuality;
  engine: StpEngine;
  server: StpServer;
  title?: string | undefined;
  url: string;
};

export type StpPlaybackOptions = {
  /** Explicit quality (menu); "best"/omitted lets Rust pick 1080→720→360. */
  quality?: StpQuality | "best" | undefined;
  /** Explicit server; omitted lets Rust try hx then fall back to kp. */
  server?: StpServer | undefined;
  signal?: AbortSignal | undefined;
};

let currentSource: StpPlaybackSource | null = null;
const listeners = new Set<() => void>();
let proxyStartPromise: Promise<void> | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function parseRustCode(message: string): string | undefined {
  const match = /^([a-z][a-z0-9_]*)\s+\[/i.exec(message.trim());
  return match?.[1]?.toLowerCase();
}

function parseQualityLabel(value: string | undefined): StpQuality | undefined {
  if (value === undefined) return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === "1080" || lower === "1080p") return "1080";
  if (lower === "720" || lower === "720p") return "720";
  if (lower === "360" || lower === "360p") return "360";
  return undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "";
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function abortedError(): Error {
  const error = new Error("Video source 2 playback aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortedError();
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error || error instanceof DOMException) &&
    error.name === "AbortError"
  );
}

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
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

function normalizeHandle(
  raw: unknown,
  requestedQuality: StpQuality | undefined,
): StpOpenStreamHandle {
  if (!isRecord(raw)) {
    throw new StpPlaybackError("parse", "malformed open_stream reply");
  }
  const url = nonEmptyString(raw.url);
  const engine = nonEmptyString(raw.engine);
  if (
    url === undefined ||
    !url.startsWith(LOCAL_PROXY_PREFIX) ||
    !url.includes(STP_ROUTE_MARKER) ||
    (engine !== "hx" && engine !== "kp")
  ) {
    throw new StpPlaybackError("parse", "malformed open_stream reply");
  }
  const rawServer =
    raw.server === undefined || raw.server === null
      ? undefined
      : nonEmptyString(raw.server);
  if (rawServer !== undefined && rawServer !== "hx" && rawServer !== "kp") {
    throw new StpPlaybackError("parse", "malformed open_stream reply");
  }
  const server: StpServer = rawServer ?? engine;
  // kp is one HLS master with no per-quality selection, so the menu treats it
  // as its best/default 1080p entry; hx reports the label Rust actually chose.
  const quality: StpQuality =
    engine === "kp"
      ? DEFAULT_QUALITY
      : (parseQualityLabel(nonEmptyString(raw.quality)) ??
        requestedQuality ??
        DEFAULT_QUALITY);
  const title = nonEmptyString(raw.title);
  return {
    url,
    engine,
    server,
    quality,
    ...(title !== undefined ? { title } : {}),
  };
}

async function openStpStreamOnce(
  showId: string,
  ep: string,
  server: StpServer | null,
  quality: StpQuality | null,
): Promise<StpOpenStreamHandle> {
  try {
    const raw = await invokeWithTimeout<unknown>(
      STP_OPEN_STREAM_COMMAND,
      { showId, ep, server, quality },
      STP_OPEN_STREAM_TIMEOUT_MS,
    );
    return normalizeHandle(raw, quality ?? undefined);
  } catch (error: unknown) {
    if (error instanceof StpPlaybackError) throw error;
    if (isTimeoutError(error)) {
      throw new StpPlaybackError("timeout", "open_stream timed out");
    }
    const message = errorMessage(error);
    if (message.includes(PROXY_NOT_STARTED_MESSAGE)) {
      throw new StpPlaybackError("proxy_not_started", message);
    }
    const rustCode = parseRustCode(message);
    throw new StpPlaybackError(
      "command",
      rustCode ?? "open_stream failed",
      rustCode,
    );
  }
}

async function ensureStpProxyStarted(): Promise<void> {
  if (proxyStartPromise === null) {
    const started = invokeWithTimeout<unknown>(
      STP_PROXY_START_COMMAND,
      undefined,
      STP_PROXY_START_TIMEOUT_MS,
    ).then((raw) => {
      const valid =
        isRecord(raw) &&
        typeof raw.port === "number" &&
        nonEmptyString(raw.capability) !== undefined;
      if (!valid) {
        throw new StpPlaybackError("proxy_start", "malformed proxy info");
      }
    });
    proxyStartPromise = started.catch((error: unknown) => {
      proxyStartPromise = null;
      logWarn(
        `video-source-2-proxy-start-failed:${isTimeoutError(error) ? "timeout" : "command"}`,
      );
      throw new StpPlaybackError("proxy_start", "proxy start failed");
    });
  }
  await proxyStartPromise;
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      logWarn("video-source-2-playback-listener-failed");
    }
  }
}

export function getCurrentStpPlayback(): StpPlaybackSource | null {
  return currentSource;
}

export function subscribeStpPlayback(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type StpPlaybackMessageKey =
  | "stp.playback.gate_disabled"
  | "stp.playback.unavailable"
  | "stp.playback.proxy_failed"
  | "stp.playback.network_error"
  | "stp.playback.quality_unavailable"
  | "stp.playback.server_unavailable"
  | "stp.playback.base_url_unavailable"
  | "stp.playback.resolve_failed"
  | "stp.playback.playback_failed";

export function stpPlaybackErrorCode(error: unknown): string {
  if (error instanceof StpPlaybackError) {
    return error.rustCode ?? error.kind;
  }
  if (isRecord(error)) {
    const rustCode =
      typeof error.rustCode === "string" ? error.rustCode : undefined;
    const kind = typeof error.kind === "string" ? error.kind : undefined;
    return rustCode ?? kind ?? "unknown";
  }
  return "unknown";
}

export function stpPlaybackMessageKey(error: unknown): StpPlaybackMessageKey {
  const kind =
    error instanceof StpPlaybackError
      ? error.kind
      : isRecord(error) && typeof error.kind === "string"
        ? (error.kind as StpPlaybackErrorKind)
        : undefined;
  const rustCode =
    error instanceof StpPlaybackError
      ? error.rustCode
      : isRecord(error) && typeof error.rustCode === "string"
        ? error.rustCode
        : undefined;
  if (kind === "gate_disabled") return "stp.playback.gate_disabled";
  if (kind === "no_metadata" || kind === "source_unavailable") {
    return "stp.playback.unavailable";
  }
  if (kind === "proxy_start" || kind === "proxy_not_started") {
    return "stp.playback.proxy_failed";
  }
  if (kind === "timeout") return "stp.playback.network_error";
  if (kind === "command") {
    if (rustCode === "quality_unavailable") {
      return "stp.playback.quality_unavailable";
    }
    if (rustCode === "server_unavailable") {
      return "stp.playback.server_unavailable";
    }
    if (rustCode === "base_url_unavailable") {
      return "stp.playback.base_url_unavailable";
    }
    if (rustCode === "network_error") return "stp.playback.network_error";
    if (rustCode === "resolve_failed") return "stp.playback.resolve_failed";
    if (
      rustCode === "invalid_id_format" ||
      rustCode === "unknown_show_id" ||
      rustCode === "registry_unavailable" ||
      rustCode === "source_unavailable"
    ) {
      return "stp.playback.unavailable";
    }
    return "stp.playback.playback_failed";
  }
  return "stp.playback.playback_failed";
}

export async function closeStpStream(url: string): Promise<void> {
  if (url === "") return;
  try {
    await invokeWithTimeout<unknown>(
      STP_CLOSE_STREAM_COMMAND,
      { url },
      STP_CLOSE_STREAM_TIMEOUT_MS,
    );
  } catch (error: unknown) {
    logWarn(
      `video-source-2-close-stream-failed:${isTimeoutError(error) ? "timeout" : "command"}`,
    );
  }
}

/**
 * Resolve and open a SieuTamPhim relay session for `track`. With no explicit
 * quality the Rust resolver picks the highest available (1080→720→360); with
 * no explicit server it tries hx and falls back to kp. Explicit quality caps
 * the Rust selection (it may step down to a lower available label, never up).
 * The previous session is closed only after the new one opens.
 */
export async function resolveStpPlaybackSource(
  track: Track,
  options: StpPlaybackOptions = {},
): Promise<StpPlaybackSource> {
  if (!isHhpandaGateEnabled()) {
    throw new StpPlaybackError("gate_disabled");
  }
  if (track.sourceUnavailable === true) {
    throw new StpPlaybackError("source_unavailable");
  }
  const meta = track.stp;
  const slug =
    meta !== undefined && typeof meta.slug === "string" ? meta.slug.trim() : "";
  const ep =
    meta !== undefined && typeof meta.ep === "string" ? meta.ep.trim() : "";
  if (slug === "" || ep === "") {
    throw new StpPlaybackError("no_metadata");
  }
  if (!isCanonicalStpShowId(slug)) {
    throw new StpPlaybackError("source_unavailable");
  }
  throwIfAborted(options.signal);

  const explicitQuality =
    options.quality === undefined || options.quality === "best"
      ? undefined
      : options.quality;
  const server = options.server ?? null;
  let handle: StpOpenStreamHandle;
  try {
    handle = await openStpStreamOnce(slug, ep, server, explicitQuality ?? null);
  } catch (firstError: unknown) {
    if (isAbortError(firstError)) throw firstError;
    if (
      firstError instanceof StpPlaybackError &&
      firstError.kind === "proxy_not_started"
    ) {
      await ensureStpProxyStarted();
      throwIfAborted(options.signal);
      try {
        handle = await openStpStreamOnce(
          slug,
          ep,
          server,
          explicitQuality ?? null,
        );
      } catch (retryError: unknown) {
        if (isAbortError(retryError)) throw retryError;
        const failure =
          retryError instanceof StpPlaybackError
            ? retryError
            : new StpPlaybackError("command");
        logWarn(
          `video-source-2-open-stream-failed:${failure.rustCode ?? failure.kind}`,
        );
        throw failure;
      }
    } else {
      const failure =
        firstError instanceof StpPlaybackError
          ? firstError
          : new StpPlaybackError("command");
      logWarn(
        `video-source-2-open-stream-failed:${failure.rustCode ?? failure.kind}`,
      );
      throw failure;
    }
  }
  if (options.signal?.aborted === true) {
    void closeStpStream(handle.url);
    throw abortedError();
  }

  const next: StpPlaybackSource = {
    trackId: track.id,
    slug,
    ep,
    quality: handle.quality,
    engine: handle.engine,
    server: handle.server,
    ...(handle.title !== undefined ? { title: handle.title } : {}),
    url: handle.url,
  };
  const previous = currentSource;
  currentSource = next;
  if (previous !== null && previous.url !== next.url) {
    void closeStpStream(previous.url);
  }
  notifyListeners();
  return next;
}

/**
 * Re-open an explicit quality (menu switch). Same no-fallback contract as
 * HHPanda: Rust may still return a lower available label for an explicit cap;
 * the caller persists the effective quality returned here.
 */
export async function switchStpSource(
  track: Track,
  options: {
    quality: StpQuality;
    server?: StpServer | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<StpPlaybackSource> {
  return resolveStpPlaybackSource(track, {
    quality: options.quality,
    server: options.server,
    signal: options.signal,
  });
}

/** Best-effort session release; `trackId` limits it to that track's session. */
export function releaseStpPlayback(trackId?: string): void {
  const current = currentSource;
  if (current === null) return;
  if (trackId !== undefined && current.trackId !== trackId) return;
  currentSource = null;
  void closeStpStream(current.url);
  notifyListeners();
}

export function __resetStpPlaybackForTests(): void {
  currentSource = null;
  listeners.clear();
  proxyStartPromise = null;
}
