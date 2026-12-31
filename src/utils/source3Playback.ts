import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import {
  isCanonicalSource3EpisodeId,
  isCanonicalSource3ShowId,
} from "./sourceIds";

export const SOURCE3_OPEN_STREAM_COMMAND = "video_source_3_open_stream";
export const SOURCE3_CLOSE_STREAM_COMMAND = "video_source_3_close_stream";
export const SOURCE3_PROXY_START_COMMAND = "stream_proxy_start";
export const SOURCE3_OPEN_STREAM_TIMEOUT_MS = 60_000;
export const SOURCE3_CLOSE_STREAM_TIMEOUT_MS = 5_000;
export const SOURCE3_PROXY_START_TIMEOUT_MS = 10_000;

const LOG_SOURCE = "video-source-3";
const LOCAL_PROXY_PREFIX = "http://127.0.0.1:";
const SOURCE3_ROUTE_MARKER = "/v3/";
const PROXY_NOT_STARTED_MESSAGE = "stream proxy is not started";
const SERVER_KEY_PATTERN = /^[A-Za-z0-9:_-]{1,80}$/;

export type Source3PlaybackErrorKind =
  | "gate_disabled"
  | "no_metadata"
  | "source_unavailable"
  | "timeout"
  | "command"
  | "proxy_start"
  | "proxy_not_started"
  | "parse"
  | "aborted";

export class Source3PlaybackError extends Error {
  readonly kind: Source3PlaybackErrorKind;
  readonly rustCode: string | undefined;

  constructor(
    kind: Source3PlaybackErrorKind,
    message?: string,
    rustCode?: string,
  ) {
    const resolvedCode =
      rustCode ?? (message !== undefined ? parseRustCode(message) : undefined);
    super(message ?? kind);
    this.name = "Source3PlaybackError";
    this.kind = kind;
    this.rustCode = resolvedCode;
  }
}

export type Source3OpenStreamHandle = {
  url: string;
  engine: "hls";
  serverLabel?: string | undefined;
  title?: string | undefined;
  subtitleUrl?: string | undefined;
};

export type Source3PlaybackSource = {
  trackId: string;
  showId: string;
  episodeId: string;
  epKey: string;
  serverKey: string;
  serverLabel: string;
  url: string;
  engine: "hls";
  subtitleUrl?: string | undefined;
  title?: string | undefined;
};

export type Source3PlaybackOptions = {
  signal?: AbortSignal | undefined;
};

let currentSource: Source3PlaybackSource | null = null;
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

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "";
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function abortedError(): Error {
  const error = new Error("Video source 3 playback aborted");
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

function isLocalSource3Url(url: string): boolean {
  return (
    url.startsWith(LOCAL_PROXY_PREFIX) && url.includes(SOURCE3_ROUTE_MARKER)
  );
}

function normalizeHandle(raw: unknown): Source3OpenStreamHandle {
  if (!isRecord(raw)) {
    throw new Source3PlaybackError("parse", "malformed open_stream reply");
  }
  const url = nonEmptyString(raw.url);
  const engine = nonEmptyString(raw.engine);
  if (
    url === undefined ||
    !isLocalSource3Url(url) ||
    engine !== "hls"
  ) {
    throw new Source3PlaybackError("parse", "malformed open_stream reply");
  }
  const subtitleUrl = nonEmptyString(raw.subtitleUrl);
  if (subtitleUrl !== undefined && !isLocalSource3Url(subtitleUrl)) {
    throw new Source3PlaybackError("parse", "malformed open_stream reply");
  }
  const serverLabel = nonEmptyString(raw.serverLabel);
  const title = nonEmptyString(raw.title);
  return {
    url,
    engine,
    ...(serverLabel !== undefined ? { serverLabel } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(subtitleUrl !== undefined ? { subtitleUrl } : {}),
  };
}

async function openSource3StreamOnce(
  episodeId: string,
): Promise<Source3OpenStreamHandle> {
  try {
    const raw = await invokeWithTimeout<unknown>(
      SOURCE3_OPEN_STREAM_COMMAND,
      { episodeId },
      SOURCE3_OPEN_STREAM_TIMEOUT_MS,
    );
    return normalizeHandle(raw);
  } catch (error: unknown) {
    if (error instanceof Source3PlaybackError) throw error;
    if (isTimeoutError(error)) {
      throw new Source3PlaybackError("timeout", "open_stream timed out");
    }
    const message = errorMessage(error);
    if (message.includes(PROXY_NOT_STARTED_MESSAGE)) {
      throw new Source3PlaybackError("proxy_not_started", message);
    }
    const rustCode = parseRustCode(message);
    throw new Source3PlaybackError(
      "command",
      rustCode ?? "open_stream failed",
      rustCode,
    );
  }
}

async function ensureSource3ProxyStarted(): Promise<void> {
  if (proxyStartPromise === null) {
    const started = invokeWithTimeout<unknown>(
      SOURCE3_PROXY_START_COMMAND,
      undefined,
      SOURCE3_PROXY_START_TIMEOUT_MS,
    ).then((raw) => {
      const valid =
        isRecord(raw) &&
        typeof raw.port === "number" &&
        nonEmptyString(raw.capability) !== undefined;
      if (!valid) {
        throw new Source3PlaybackError("proxy_start", "malformed proxy info");
      }
    });
    proxyStartPromise = started.catch((error: unknown) => {
      proxyStartPromise = null;
      logWarn(
        `video-source-3-proxy-start-failed:${isTimeoutError(error) ? "timeout" : "command"}`,
      );
      throw new Source3PlaybackError("proxy_start", "proxy start failed");
    });
  }
  await proxyStartPromise;
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      logWarn("video-source-3-playback-listener-failed");
    }
  }
}

export function getCurrentSource3Playback(): Source3PlaybackSource | null {
  return currentSource;
}

export function subscribeSource3Playback(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type Source3PlaybackMessageKey =
  | "source3.playback.gate_disabled"
  | "source3.playback.unavailable"
  | "source3.playback.proxy_failed"
  | "source3.playback.network_error"
  | "source3.playback.playback_failed";

export function source3PlaybackErrorCode(error: unknown): string {
  if (error instanceof Source3PlaybackError) {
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

export function source3PlaybackMessageKey(
  error: unknown,
): Source3PlaybackMessageKey {
  const kind =
    error instanceof Source3PlaybackError
      ? error.kind
      : isRecord(error) && typeof error.kind === "string"
        ? (error.kind as Source3PlaybackErrorKind)
        : undefined;
  const rustCode =
    error instanceof Source3PlaybackError
      ? error.rustCode
      : isRecord(error) && typeof error.rustCode === "string"
        ? error.rustCode
        : undefined;
  if (kind === "gate_disabled") return "source3.playback.gate_disabled";
  if (kind === "no_metadata" || kind === "source_unavailable") {
    return "source3.playback.unavailable";
  }
  if (kind === "proxy_start" || kind === "proxy_not_started") {
    return "source3.playback.proxy_failed";
  }
  if (kind === "timeout") return "source3.playback.network_error";
  if (kind === "command") {
    if (
      rustCode === "invalid_id_format" ||
      rustCode === "unknown_show_id" ||
      rustCode === "unknown_episode_id" ||
      rustCode === "registry_unavailable" ||
      rustCode === "source_unavailable"
    ) {
      return "source3.playback.unavailable";
    }
    return "source3.playback.playback_failed";
  }
  return "source3.playback.playback_failed";
}

export async function closeSource3Stream(url: string): Promise<void> {
  if (url === "") return;
  try {
    await invokeWithTimeout<unknown>(
      SOURCE3_CLOSE_STREAM_COMMAND,
      { url },
      SOURCE3_CLOSE_STREAM_TIMEOUT_MS,
    );
  } catch (error: unknown) {
    logWarn(
      `video-source-3-close-stream-failed:${isTimeoutError(error) ? "timeout" : "command"}`,
    );
  }
}

export async function resolveSource3PlaybackSource(
  track: Track,
  options: Source3PlaybackOptions = {},
): Promise<Source3PlaybackSource> {
  if (!isHhpandaGateEnabled()) {
    throw new Source3PlaybackError("gate_disabled");
  }
  if (track.sourceUnavailable === true) {
    throw new Source3PlaybackError("source_unavailable");
  }
  const meta = track.source3;
  const showId =
    meta !== undefined && typeof meta.showId === "string"
      ? meta.showId.trim()
      : "";
  const episodeId =
    meta !== undefined && typeof meta.episodeId === "string"
      ? meta.episodeId.trim()
      : "";
  const epKey =
    meta !== undefined && typeof meta.epKey === "string"
      ? meta.epKey.trim()
      : "";
  const serverKey =
    meta !== undefined && typeof meta.serverKey === "string"
      ? meta.serverKey.trim()
      : "";
  const serverLabel =
    meta !== undefined && typeof meta.serverLabel === "string"
      ? meta.serverLabel.trim()
      : "";
  if (
    showId === "" ||
    episodeId === "" ||
    epKey === "" ||
    serverKey === "" ||
    serverLabel === ""
  ) {
    throw new Source3PlaybackError("no_metadata");
  }
  if (
    !isCanonicalSource3ShowId(showId) ||
    !isCanonicalSource3EpisodeId(episodeId) ||
    !SERVER_KEY_PATTERN.test(serverKey)
  ) {
    throw new Source3PlaybackError("source_unavailable");
  }
  throwIfAborted(options.signal);

  let handle: Source3OpenStreamHandle;
  try {
    handle = await openSource3StreamOnce(episodeId);
  } catch (firstError: unknown) {
    if (isAbortError(firstError)) throw firstError;
    if (
      firstError instanceof Source3PlaybackError &&
      firstError.kind === "proxy_not_started"
    ) {
      await ensureSource3ProxyStarted();
      throwIfAborted(options.signal);
      try {
        handle = await openSource3StreamOnce(episodeId);
      } catch (retryError: unknown) {
        if (isAbortError(retryError)) throw retryError;
        const failure =
          retryError instanceof Source3PlaybackError
            ? retryError
            : new Source3PlaybackError("command");
        logWarn(
          `video-source-3-open-stream-failed:${failure.rustCode ?? failure.kind}`,
        );
        throw failure;
      }
    } else {
      const failure =
        firstError instanceof Source3PlaybackError
          ? firstError
          : new Source3PlaybackError("command");
      logWarn(
        `video-source-3-open-stream-failed:${failure.rustCode ?? failure.kind}`,
      );
      throw failure;
    }
  }
  if (options.signal?.aborted === true) {
    void closeSource3Stream(handle.url);
    throw abortedError();
  }

  const next: Source3PlaybackSource = {
    trackId: track.id,
    showId,
    episodeId,
    epKey,
    serverKey,
    serverLabel,
    url: handle.url,
    engine: handle.engine,
    ...(handle.subtitleUrl !== undefined
      ? { subtitleUrl: handle.subtitleUrl }
      : {}),
    ...(handle.title !== undefined ? { title: handle.title } : {}),
  };
  const previous = currentSource;
  currentSource = next;
  if (previous !== null && previous.url !== next.url) {
    void closeSource3Stream(previous.url);
  }
  notifyListeners();
  return next;
}

/** Best-effort session release; `trackId` limits it to that track's session. */
export function releaseSource3Playback(trackId?: string): void {
  const current = currentSource;
  if (current === null) return;
  if (trackId !== undefined && current.trackId !== trackId) return;
  currentSource = null;
  void closeSource3Stream(current.url);
  notifyListeners();
}

export function __resetSource3PlaybackForTests(): void {
  currentSource = null;
  listeners.clear();
  proxyStartPromise = null;
}
