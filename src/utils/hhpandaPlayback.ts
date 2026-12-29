import { invoke } from "@tauri-apps/api/core";
import type { Track, TrackHhpandaSource } from "../types";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { getHhpandaPreference } from "./hhpandaPreferences";

export const HHPANDA_OPEN_STREAM_COMMAND = "hhpanda_open_stream";
export const HHPANDA_CLOSE_STREAM_COMMAND = "hhpanda_close_stream";
export const HHPANDA_PROXY_START_COMMAND = "stream_proxy_start";
export const HHPANDA_OPEN_STREAM_TIMEOUT_MS = 60_000;
export const HHPANDA_CLOSE_STREAM_TIMEOUT_MS = 5_000;
export const HHPANDA_PROXY_START_TIMEOUT_MS = 10_000;

export type HhpandaQuality = "1080" | "4k" | "auto";
export type HhpandaAudioSource = 1 | 2;

export const HHPANDA_DEFAULT_QUALITY: HhpandaQuality = "4k";
// Default auto-fallback chain: highest quality first (4K), then 1080. Attempted
// per audio source (sv1 Vietsub before sv2 Thuyết Minh). "auto" is not used by
// default because its resolver order tries 1080 before 4K.
export const HHPANDA_QUALITY_FALLBACK_CHAIN: readonly HhpandaQuality[] = [
  "4k",
  "1080",
];

const LOG_SOURCE = "hhpanda";
const LOCAL_PROXY_PREFIX = "http://127.0.0.1:";
const HHPANDA_ROUTE_MARKER = "/hh/";
const PROXY_NOT_STARTED_MESSAGE = "stream proxy is not started";
const FALLBACK_RUST_CODES: ReadonlySet<string> = new Set([
  "quality_unavailable",
  "playback_failed",
  "player_failed",
  "embed_failed",
  "network_error",
]);

export type HhpandaPlaybackErrorKind =
  | "gate_disabled"
  | "no_metadata"
  | "no_sources"
  | "timeout"
  | "command"
  | "proxy_start"
  | "proxy_not_started"
  | "parse"
  | "aborted";

export class HhpandaPlaybackError extends Error {
  readonly kind: HhpandaPlaybackErrorKind;
  readonly rustCode: string | undefined;

  constructor(
    kind: HhpandaPlaybackErrorKind,
    message?: string,
    rustCode?: string,
  ) {
    const resolvedCode =
      rustCode ?? (message !== undefined ? parseRustCode(message) : undefined);
    super(message ?? kind);
    this.name = "HhpandaPlaybackError";
    this.kind = kind;
    this.rustCode = resolvedCode;
  }
}

export type HhpandaOpenStreamHandle = {
  url: string;
  engine: string;
  qtype: string;
  sv: HhpandaAudioSource;
  title?: string | undefined;
};

export type HhpandaPlaybackSource = {
  trackId: string;
  postId: string;
  ep: string;
  sv: HhpandaAudioSource;
  quality: HhpandaQuality;
  engine: string;
  qtype: string;
  title?: string | undefined;
  url: string;
};

export type HhpandaPlaybackOptions = {
  /** Explicit audio source (Slice 5 menu); disables sv fallback. */
  sv?: HhpandaAudioSource | undefined;
  /** Explicit quality (Slice 5 menu); disables quality fallback. */
  quality?: HhpandaQuality | undefined;
  signal?: AbortSignal | undefined;
};

let currentSource: HhpandaPlaybackSource | null = null;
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
  const error = new Error("HHPanda playback aborted");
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
  fallbackSv: HhpandaAudioSource,
): HhpandaOpenStreamHandle {
  if (!isRecord(raw)) {
    throw new HhpandaPlaybackError("parse", "malformed open_stream reply");
  }
  const url = nonEmptyString(raw.url);
  const engine = nonEmptyString(raw.engine);
  const qtype = nonEmptyString(raw.qtype);
  const sv = raw.sv === 1 || raw.sv === 2 ? raw.sv : fallbackSv;
  if (
    url === undefined ||
    !url.startsWith(LOCAL_PROXY_PREFIX) ||
    !url.includes(HHPANDA_ROUTE_MARKER) ||
    engine === undefined ||
    qtype === undefined ||
    (raw.sv !== undefined && raw.sv !== 1 && raw.sv !== 2)
  ) {
    throw new HhpandaPlaybackError("parse", "malformed open_stream reply");
  }
  const title = nonEmptyString(raw.title);
  return {
    url,
    engine,
    qtype,
    sv,
    ...(title !== undefined ? { title } : {}),
  };
}

async function openHhpandaStreamOnce(
  postId: string,
  ep: string,
  sv: HhpandaAudioSource,
  quality: HhpandaQuality,
): Promise<HhpandaOpenStreamHandle> {
  try {
    const raw = await invokeWithTimeout<unknown>(
      HHPANDA_OPEN_STREAM_COMMAND,
      { postId, ep, sv, quality },
      HHPANDA_OPEN_STREAM_TIMEOUT_MS,
    );
    return normalizeHandle(raw, sv);
  } catch (error: unknown) {
    if (error instanceof HhpandaPlaybackError) throw error;
    if (isTimeoutError(error)) {
      throw new HhpandaPlaybackError("timeout", "open_stream timed out");
    }
    const message = errorMessage(error);
    if (message.includes(PROXY_NOT_STARTED_MESSAGE)) {
      throw new HhpandaPlaybackError("proxy_not_started", message);
    }
    const rustCode = parseRustCode(message);
    throw new HhpandaPlaybackError(
      "command",
      rustCode ?? "open_stream failed",
      rustCode,
    );
  }
}

async function ensureHhpandaProxyStarted(): Promise<void> {
  if (proxyStartPromise === null) {
    const started = invokeWithTimeout<unknown>(
      HHPANDA_PROXY_START_COMMAND,
      undefined,
      HHPANDA_PROXY_START_TIMEOUT_MS,
    ).then((raw) => {
      const valid =
        isRecord(raw) &&
        typeof raw.port === "number" &&
        nonEmptyString(raw.capability) !== undefined;
      if (!valid) {
        throw new HhpandaPlaybackError("proxy_start", "malformed proxy info");
      }
    });
    proxyStartPromise = started.catch((error: unknown) => {
      proxyStartPromise = null;
      logWarn(
        `hhpanda-proxy-start-failed:${isTimeoutError(error) ? "timeout" : "command"}`,
      );
      throw new HhpandaPlaybackError("proxy_start", "proxy start failed");
    });
  }
  await proxyStartPromise;
}

function shouldFallback(error: HhpandaPlaybackError): boolean {
  if (error.kind === "command") {
    return (
      error.rustCode !== undefined && FALLBACK_RUST_CODES.has(error.rustCode)
    );
  }
  return error.kind === "timeout";
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      logWarn("hhpanda-playback-listener-failed");
    }
  }
}

export function getCurrentHhpandaPlayback(): HhpandaPlaybackSource | null {
  return currentSource;
}

export function subscribeHhpandaPlayback(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type HhpandaPlaybackMessageKey =
  | "hhpanda.playback.gate_disabled"
  | "hhpanda.playback.unavailable"
  | "hhpanda.playback.proxy_failed"
  | "hhpanda.playback.network_error"
  | "hhpanda.playback.quality_unavailable"
  | "hhpanda.playback.playback_failed";

export function hhpandaPlaybackMessageKey(
  error: unknown,
): HhpandaPlaybackMessageKey {
  const kind =
    error instanceof HhpandaPlaybackError
      ? error.kind
      : isRecord(error) && typeof error.kind === "string"
        ? (error.kind as HhpandaPlaybackErrorKind)
        : undefined;
  const rustCode =
    error instanceof HhpandaPlaybackError
      ? error.rustCode
      : isRecord(error) && typeof error.rustCode === "string"
        ? error.rustCode
        : undefined;
  if (kind === "gate_disabled") return "hhpanda.playback.gate_disabled";
  if (kind === "no_metadata" || kind === "no_sources") {
    return "hhpanda.playback.unavailable";
  }
  if (kind === "proxy_start" || kind === "proxy_not_started") {
    return "hhpanda.playback.proxy_failed";
  }
  if (kind === "timeout") return "hhpanda.playback.network_error";
  if (kind === "command") {
    if (rustCode === "quality_unavailable") {
      return "hhpanda.playback.quality_unavailable";
    }
    if (rustCode === "network_error") return "hhpanda.playback.network_error";
    return "hhpanda.playback.playback_failed";
  }
  return "hhpanda.playback.playback_failed";
}

export async function closeHhpandaStream(url: string): Promise<void> {
  if (url === "") return;
  try {
    await invokeWithTimeout<unknown>(
      HHPANDA_CLOSE_STREAM_COMMAND,
      { url },
      HHPANDA_CLOSE_STREAM_TIMEOUT_MS,
    );
  } catch (error: unknown) {
    logWarn(
      `hhpanda-close-stream-failed:${isTimeoutError(error) ? "timeout" : "command"}`,
    );
  }
}

type HhpandaCandidate = {
  source: TrackHhpandaSource;
  quality: HhpandaQuality;
};

/** The chosen quality first, then the default chain order for the other one. */
function qualityOrderFrom(
  preferred: HhpandaQuality,
): readonly HhpandaQuality[] {
  return [
    preferred,
    ...HHPANDA_QUALITY_FALLBACK_CHAIN.filter((q) => q !== preferred),
  ];
}

function buildHhpandaCandidates(
  orderedSources: readonly TrackHhpandaSource[],
  options: HhpandaPlaybackOptions,
  preference: { sv: 1 | 2; quality: "1080" | "4k" } | null,
): HhpandaCandidate[] {
  const candidates: HhpandaCandidate[] = [];
  if (options.sv !== undefined || options.quality !== undefined) {
    const sources =
      options.sv !== undefined
        ? orderedSources.filter((source) => source.sv === options.sv)
        : orderedSources;
    if (sources.length === 0) {
      throw new HhpandaPlaybackError("no_metadata");
    }
    const qualities =
      options.quality !== undefined
        ? [options.quality]
        : HHPANDA_QUALITY_FALLBACK_CHAIN;
    for (const source of sources) {
      for (const quality of qualities) candidates.push({ source, quality });
    }
    return candidates;
  }

  if (preference === null) {
    for (const source of orderedSources) {
      for (const quality of HHPANDA_QUALITY_FALLBACK_CHAIN) {
        candidates.push({ source, quality });
      }
    }
    return candidates;
  }

  // Stored preference: the chosen source and quality first (4K may downgrade to
  // 1080 on the same source), then the other sources keeping the chosen quality
  // first so the user's intent is honored as far as the episode allows.
  const qualities = qualityOrderFrom(preference.quality);
  const preferredSource = orderedSources.find(
    (source) => source.sv === preference.sv,
  );
  if (preferredSource !== undefined) {
    for (const quality of qualities) {
      candidates.push({ source: preferredSource, quality });
    }
  }
  for (const source of orderedSources) {
    if (source.sv === preference.sv) continue;
    for (const quality of qualities) {
      candidates.push({ source, quality });
    }
  }
  return candidates;
}

export type HhpandaDownloadCandidate = {
  postId: string;
  sv: HhpandaAudioSource;
  quality: HhpandaQuality;
};

/**
 * Ordered resolve candidates for a download, using the exact same stored
 * preference/fallback chain as playback (sv1/4K→1080 then sv2, with the stored
 * source+quality first when present). Empty when the track has no HHPanda
 * episode metadata; pure, no playback state touched.
 */
export function buildHhpandaDownloadCandidates(
  track: Track,
): HhpandaDownloadCandidate[] {
  const meta = track.hhpanda;
  if (
    meta === undefined ||
    typeof meta.ep !== "string" ||
    meta.ep.trim() === "" ||
    !Array.isArray(meta.sources) ||
    meta.sources.length === 0
  ) {
    return [];
  }
  const orderedSources = [...meta.sources].sort((a, b) => a.sv - b.sv);
  const slug = typeof meta.slug === "string" ? meta.slug.trim() : "";
  const preference = getHhpandaPreference(slug);
  return buildHhpandaCandidates(orderedSources, {}, preference).map(
    ({ source, quality }) => ({
      postId: source.postId,
      sv: source.sv,
      quality,
    }),
  );
}

/**
 * Resolve and open an HHPanda stream relay session for `track`.
 * With no pinned axis the stored per-show preference is used when present;
 * otherwise the default chain is sv1 → sv2, each trying 4K then 1080. Passing
 * `sv` and/or `quality` pins that axis (no fallback on a pinned axis) and skips
 * the stored preference. The previous session is closed only after the new one
 * opens.
 */
export async function resolveHhpandaPlaybackSource(
  track: Track,
  options: HhpandaPlaybackOptions = {},
): Promise<HhpandaPlaybackSource> {
  if (!isHhpandaGateEnabled()) {
    throw new HhpandaPlaybackError("gate_disabled");
  }
  const meta = track.hhpanda;
  if (
    meta === undefined ||
    typeof meta.ep !== "string" ||
    meta.ep.trim() === ""
  ) {
    throw new HhpandaPlaybackError("no_metadata");
  }
  if (!Array.isArray(meta.sources) || meta.sources.length === 0) {
    throw new HhpandaPlaybackError("no_metadata");
  }
  throwIfAborted(options.signal);

  const orderedSources = [...meta.sources].sort((a, b) => a.sv - b.sv);
  const slug = typeof meta.slug === "string" ? meta.slug.trim() : "";
  const explicit = options.sv !== undefined || options.quality !== undefined;
  const preference = explicit ? null : getHhpandaPreference(slug);
  const candidates = buildHhpandaCandidates(
    orderedSources,
    options,
    preference,
  );

  let lastError: HhpandaPlaybackError | null = null;
  for (const { source, quality } of candidates) {
    throwIfAborted(options.signal);
    let handle: HhpandaOpenStreamHandle;
    try {
      handle = await openHhpandaStreamOnce(
        source.postId,
        meta.ep,
        source.sv,
        quality,
      );
    } catch (firstError: unknown) {
      if (isAbortError(firstError)) throw firstError;
      let failure =
        firstError instanceof HhpandaPlaybackError
          ? firstError
          : new HhpandaPlaybackError("command");
      if (failure.kind === "proxy_not_started") {
        await ensureHhpandaProxyStarted();
        throwIfAborted(options.signal);
        try {
          handle = await openHhpandaStreamOnce(
            source.postId,
            meta.ep,
            source.sv,
            quality,
          );
        } catch (retryError: unknown) {
          if (isAbortError(retryError)) throw retryError;
          failure =
            retryError instanceof HhpandaPlaybackError
              ? retryError
              : new HhpandaPlaybackError("command");
          logWarn(
            `hhpanda-open-stream-failed:${failure.rustCode ?? failure.kind}`,
          );
          lastError = failure;
          if (!shouldFallback(failure)) throw failure;
          continue;
        }
      } else {
        logWarn(
          `hhpanda-open-stream-failed:${failure.rustCode ?? failure.kind}`,
        );
        lastError = failure;
        if (!shouldFallback(failure)) throw failure;
        continue;
      }
    }
    throwIfAborted(options.signal);

    if (
      preference !== null &&
      (source.sv !== preference.sv || quality !== preference.quality)
    ) {
      // Slug and URL are deliberately left out of the log line.
      logWarn(
        `hhpanda-preference-fallback:preferred=sv${String(preference.sv)}/${preference.quality}:actual=sv${String(source.sv)}/${quality}`,
      );
    }

    const next: HhpandaPlaybackSource = {
      trackId: track.id,
      postId: source.postId,
      ep: meta.ep,
      sv: handle.sv,
      quality,
      engine: handle.engine,
      qtype: handle.qtype,
      ...(handle.title !== undefined ? { title: handle.title } : {}),
      url: handle.url,
    };
    const previous = currentSource;
    currentSource = next;
    if (previous !== null && previous.url !== next.url) {
      void closeHhpandaStream(previous.url);
    }
    notifyListeners();
    return next;
  }
  throw lastError ?? new HhpandaPlaybackError("no_metadata");
}

/**
 * Slice 5 hook: re-open an explicit source/quality pair (no fallback). The
 * caller updates the current track with the new `url` and reloads playback
 * at the current time-pos.
 */
export async function switchHhpandaSource(
  track: Track,
  options: {
    sv: HhpandaAudioSource;
    quality: HhpandaQuality;
    signal?: AbortSignal | undefined;
  },
): Promise<HhpandaPlaybackSource> {
  return resolveHhpandaPlaybackSource(track, {
    sv: options.sv,
    quality: options.quality,
    signal: options.signal,
  });
}

/** Best-effort session release; `trackId` limits it to that track's session. */
export function releaseHhpandaPlayback(trackId?: string): void {
  const current = currentSource;
  if (current === null) return;
  if (trackId !== undefined && current.trackId !== trackId) return;
  currentSource = null;
  void closeHhpandaStream(current.url);
  notifyListeners();
}

export function __resetHhpandaPlaybackForTests(): void {
  currentSource = null;
  listeners.clear();
  proxyStartPromise = null;
}
