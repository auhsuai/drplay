import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { SPORTS_ROOT_SOURCE, sportsSourceId } from "./sportsRoot";

export const SPORTS_OPEN_STREAM_COMMAND = "sports_open_stream";
export const SPORTS_OPEN_STREAM_TIMEOUT_MS = 60_000;
export const SPORTS_CLOSE_STREAM_COMMAND = "sports_close_stream";
export const SPORTS_CLOSE_STREAM_TIMEOUT_MS = 5_000;
export const SPORTS_STREAM_HEALTH_COMMAND = "sports_stream_health";
export const SPORTS_STREAM_HEALTH_TIMEOUT_MS = 5_000;
export const SPORTS_CHANGE_SOURCE_EVENT = "drplay:sports-change-source";

const LOG_SOURCE = "sportsPlayback";
const LOCAL_PROXY_PREFIX = "http://127.0.0.1:";
const SPORTS_ROUTE_MARKER = "/sports/";

export type SportsPlaybackErrorKind =
  | "gate_disabled"
  | "unavailable"
  | "timeout"
  | "network"
  | "command"
  | "parse"
  | "aborted";

export class SportsPlaybackError extends Error {
  readonly kind: SportsPlaybackErrorKind;
  readonly rustCode: string | undefined;

  constructor(
    kind: SportsPlaybackErrorKind,
    message?: string,
    rustCode?: string,
  ) {
    super(message ?? kind);
    this.name = "SportsPlaybackError";
    this.kind = kind;
    this.rustCode = rustCode;
  }
}

export type SportsPlaybackSource = {
  url: string;
  matchId: string;
  sourceId: string;
};

export type SportsPlaybackOptions = {
  signal?: AbortSignal | undefined;
};

export type SportsStreamHealth = {
  active: boolean;
  consecutiveFailures: number;
  /** Estimated delay behind the live edge when the manifest has PDT; null otherwise. */
  liveLatencyMs: number | null;
};

export type SportsPlaybackMessageKey =
  | "sports.playback.gate_disabled"
  | "sports.playback.source_unavailable"
  | "sports.playback.network_error"
  | "sports.playback.open_failed";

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
  const error = new Error("Sports playback aborted");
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

function isLocalSportsUrl(url: string): boolean {
  return (
    url.startsWith(LOCAL_PROXY_PREFIX) && url.includes(SPORTS_ROUTE_MARKER)
  );
}

function normalizeHandle(raw: unknown): { url: string } {
  if (!isRecord(raw)) {
    throw new SportsPlaybackError("parse", "malformed open_stream reply");
  }
  const url = nonEmptyString(raw.url);
  if (url === undefined || !isLocalSportsUrl(url)) {
    throw new SportsPlaybackError("parse", "malformed open_stream reply");
  }
  return { url };
}

function classifyCommandError(error: unknown): SportsPlaybackError {
  if (error instanceof SportsPlaybackError) return error;
  if (isAbortError(error)) return new SportsPlaybackError("aborted");
  if (isTimeoutError(error)) {
    return new SportsPlaybackError("timeout", "open_stream timed out");
  }
  const message = errorMessage(error);
  const rustCode = parseRustCode(message);
  if (
    rustCode === "source_unavailable" ||
    rustCode === "invalid_input" ||
    message.includes("source_unavailable")
  ) {
    return new SportsPlaybackError(
      "unavailable",
      "sports source unavailable",
      rustCode ?? "source_unavailable",
    );
  }
  if (rustCode === "network_error") {
    return new SportsPlaybackError("network", "sports network error", rustCode);
  }
  return new SportsPlaybackError(
    "command",
    "sports open_stream failed",
    rustCode,
  );
}

export function sportsPlaybackErrorCode(error: unknown): string {
  if (error instanceof SportsPlaybackError) {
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

export function sportsPlaybackMessageKey(
  error: unknown,
): SportsPlaybackMessageKey {
  const kind =
    error instanceof SportsPlaybackError
      ? error.kind
      : isRecord(error) && typeof error.kind === "string"
        ? (error.kind as SportsPlaybackErrorKind)
        : undefined;
  if (kind === "gate_disabled") return "sports.playback.gate_disabled";
  if (kind === "unavailable") return "sports.playback.source_unavailable";
  if (kind === "timeout" || kind === "network") {
    return "sports.playback.network_error";
  }
  return "sports.playback.open_failed";
}

/**
 * Opens a live sports stream relay for the track's registered source. The
 * returned URL is localhost-only; upstream URLs and Referers stay in Rust.
 */
export async function resolveSportsPlaybackSource(
  track: Track,
  options: SportsPlaybackOptions = {},
): Promise<SportsPlaybackSource> {
  if (!isHhpandaGateEnabled()) {
    throw new SportsPlaybackError("gate_disabled");
  }
  const meta = track.sports;
  const matchId = meta?.matchId.trim() ?? "";
  const sourceId = meta?.sourceId.trim() ?? "";
  if (matchId === "" || sourceId === "") {
    throw new SportsPlaybackError("unavailable", "missing sports metadata");
  }
  throwIfAborted(options.signal);
  try {
    const raw = await invokeWithTimeout<unknown>(
      SPORTS_OPEN_STREAM_COMMAND,
      { matchId, sourceId },
      SPORTS_OPEN_STREAM_TIMEOUT_MS,
    );
    const handle = normalizeHandle(raw);
    if (options.signal?.aborted === true) throw abortedError();
    return { url: handle.url, matchId, sourceId };
  } catch (error: unknown) {
    if (isAbortError(error)) throw error;
    const failure = classifyCommandError(error);
    logWarn(`sports-open-stream-failed:${sportsPlaybackErrorCode(failure)}`);
    throw failure;
  }
}

export function requestSportsChangeSource(matchId?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(SPORTS_CHANGE_SOURCE_EVENT, {
      detail: { matchId: matchId ?? null },
    }),
  );
}

function normalizeHealth(raw: unknown): SportsStreamHealth {
  if (!isRecord(raw)) {
    throw new SportsPlaybackError("parse", "malformed stream health reply");
  }
  const active = raw.active;
  const consecutiveFailures = raw.consecutiveFailures;
  if (
    typeof active !== "boolean" ||
    typeof consecutiveFailures !== "number" ||
    !Number.isInteger(consecutiveFailures) ||
    consecutiveFailures < 0
  ) {
    throw new SportsPlaybackError("parse", "malformed stream health reply");
  }
  const rawLatency = raw.liveLatencyMs;
  const liveLatencyMs =
    typeof rawLatency === "number" && Number.isFinite(rawLatency)
      ? Math.max(0, rawLatency)
      : null;
  return { active, consecutiveFailures, liveLatencyMs };
}

/** Reads the relay's per-session consecutive upstream segment error count. */
export async function sportsStreamHealth(
  url: string,
  options: SportsPlaybackOptions = {},
): Promise<SportsStreamHealth> {
  if (!isLocalSportsUrl(url)) {
    throw new SportsPlaybackError("parse", "malformed sports stream url");
  }
  throwIfAborted(options.signal);
  try {
    const raw = await invokeWithTimeout<unknown>(
      SPORTS_STREAM_HEALTH_COMMAND,
      { url },
      SPORTS_STREAM_HEALTH_TIMEOUT_MS,
    );
    return normalizeHealth(raw);
  } catch (error: unknown) {
    if (isAbortError(error)) throw error;
    const failure = classifyCommandError(error);
    logWarn(`sports-stream-health-failed:${sportsPlaybackErrorCode(failure)}`);
    throw failure;
  }
}

/** Best-effort grace-close of a sports relay session when leaving a stream. */
export async function closeSportsPlaybackStream(url: string): Promise<boolean> {
  if (!isLocalSportsUrl(url)) return false;
  try {
    const raw = await invokeWithTimeout<unknown>(
      SPORTS_CLOSE_STREAM_COMMAND,
      { url },
      SPORTS_CLOSE_STREAM_TIMEOUT_MS,
    );
    return raw === true;
  } catch (error: unknown) {
    const failure = classifyCommandError(error);
    logWarn(`sports-close-stream-failed:${sportsPlaybackErrorCode(failure)}`);
    return false;
  }
}

/** Builds a fresh synthetic track for another source; never reuses a stream URL. */
export function buildSportsSourceTrack(
  track: Track,
  source: {
    id: string;
    name: string;
    language?: "vi" | "en" | null | undefined;
  },
): Track {
  const meta = track.sports;
  if (meta === undefined) {
    return { ...track, streamUrl: "" };
  }
  return {
    ...track,
    id: sportsSourceId(meta.matchId, source.id),
    artist: `${meta.leagueName} · ${source.name}`,
    streamUrl: "",
    source: SPORTS_ROOT_SOURCE,
    originalName: track.originalName ?? `${track.title}.mp4`,
    sports: {
      ...meta,
      sourceId: source.id,
      sourceName: source.name,
      language: source.language ?? null,
    },
  };
}
