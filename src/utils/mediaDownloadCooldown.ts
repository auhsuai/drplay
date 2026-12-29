/**
 * Cooldown between HHPanda / SieuTamPhim episode downloads.
 *
 * Stored as JSON under `MEDIA_DOWNLOAD_COOLDOWN_KEY`, which is on the
 * settings-sync allowlist, so the existing settings document carries it to the
 * cloud and back. Every read validates the shape: localStorage / cloud
 * documents are untrusted input and invalid data falls back to the safe
 * default (random 20–40 seconds).
 */

import { captureError } from "./errorLog";
import {
  MEDIA_DOWNLOAD_COOLDOWN_KEY,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "./storageKeys";

export const MEDIA_DOWNLOAD_COOLDOWN_MODES = [
  "random",
  "custom",
  "off",
] as const;
export type MediaDownloadCooldownMode =
  (typeof MEDIA_DOWNLOAD_COOLDOWN_MODES)[number];

export type MediaDownloadCooldownConfig =
  | { mode: "random" }
  | { mode: "custom"; minSecs: number; maxSecs: number }
  | { mode: "off" };

/** Default random range, matching the original backend cooldown. */
export const MEDIA_DOWNLOAD_COOLDOWN_MIN_SECS = 20;
export const MEDIA_DOWNLOAD_COOLDOWN_MAX_SECS = 40;
/** Largest delay the user may configure (one hour). */
export const MEDIA_DOWNLOAD_COOLDOWN_LIMIT_SECS = 3600;

export const DEFAULT_MEDIA_DOWNLOAD_COOLDOWN_CONFIG: MediaDownloadCooldownConfig =
  { mode: "random" };

/** Fired in THIS window by every valid write (the DOM storage event is cross-window only). */
export const MEDIA_DOWNLOAD_COOLDOWN_CHANGED_EVENT =
  "drplay-media-download-cooldown-changed";

const LOG_SOURCE = "mediaDownloadCooldown";
const READ_LABEL = "media-download-cooldown-read";
const WRITE_LABEL = "media-download-cooldown-write";
const DECIMAL_SECONDS_PATTERN = /^\d+(?:\.\d+)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
  return error instanceof Error || error instanceof DOMException
    ? error.name
    : "unknown";
}

function defaultConfig(): MediaDownloadCooldownConfig {
  return { mode: "random" };
}

/** Validate an already-decoded config object. Pure: no writes, no logging. */
export function parseMediaDownloadCooldown(
  raw: unknown,
): MediaDownloadCooldownConfig | null {
  if (!isRecord(raw)) return null;
  const mode = raw["mode"];
  if (mode === "random") return { mode: "random" };
  if (mode === "off") return { mode: "off" };
  if (mode !== "custom") return null;
  const minSecs = raw["minSecs"];
  const maxSecs = raw["maxSecs"];
  if (
    typeof minSecs !== "number" ||
    typeof maxSecs !== "number" ||
    !Number.isFinite(minSecs) ||
    !Number.isFinite(maxSecs) ||
    minSecs < 0 ||
    maxSecs < 0 ||
    minSecs > MEDIA_DOWNLOAD_COOLDOWN_LIMIT_SECS ||
    maxSecs > MEDIA_DOWNLOAD_COOLDOWN_LIMIT_SECS ||
    maxSecs < minSecs
  ) {
    return null;
  }
  return { mode: "custom", minSecs, maxSecs };
}

/** Pure parse of the string stored in localStorage / synced in the settings doc. */
export function parseMediaDownloadCooldownValue(
  value: string,
): MediaDownloadCooldownConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return parseMediaDownloadCooldown(parsed);
}

export function serializeMediaDownloadCooldown(
  config: MediaDownloadCooldownConfig,
): string {
  if (config.mode === "custom") {
    return JSON.stringify({
      mode: "custom",
      minSecs: config.minSecs,
      maxSecs: config.maxSecs,
    });
  }
  return JSON.stringify({ mode: config.mode });
}

/**
 * Parse the settings input: one number ("25", "20.5") is a fixed delay,
 * "12.5-30.5" is a random range. Returns `null` for anything invalid so the UI
 * can show an inline error without persisting a bad value.
 */
export function parseMediaDownloadCooldownInput(
  raw: string,
): MediaDownloadCooldownConfig | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parts = trimmed.split("-");
  if (parts.length > 2) return null;
  const parsePart = (part: string): number | null => {
    const text = part.trim();
    if (!DECIMAL_SECONDS_PATTERN.test(text)) return null;
    const seconds = Number(text);
    if (
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      seconds > MEDIA_DOWNLOAD_COOLDOWN_LIMIT_SECS
    ) {
      return null;
    }
    return seconds;
  };
  const minSecs = parsePart(parts[0] ?? "");
  if (minSecs === null) return null;
  if (parts.length === 1) {
    return { mode: "custom", minSecs, maxSecs: minSecs };
  }
  const maxSecs = parsePart(parts[1] ?? "");
  if (maxSecs === null || maxSecs < minSecs) return null;
  return { mode: "custom", minSecs, maxSecs };
}

/** Inverse of `parseMediaDownloadCooldownInput` for pre-filling the field. */
export function formatMediaDownloadCooldownInput(
  config: MediaDownloadCooldownConfig,
): string {
  if (config.mode !== "custom") return "";
  return config.minSecs === config.maxSecs
    ? String(config.minSecs)
    : `${String(config.minSecs)}-${String(config.maxSecs)}`;
}

/** Synchronous read; corrupt storage falls back to the random 20–40s default. */
export function getMediaDownloadCooldownConfig(): MediaDownloadCooldownConfig {
  const raw = safeLocalStorageGet(
    MEDIA_DOWNLOAD_COOLDOWN_KEY,
    READ_LABEL,
    LOG_SOURCE,
  );
  if (raw === null || raw === "") return defaultConfig();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `media-download-cooldown-parse-failed:json:${errorName(error)}`,
    });
    return defaultConfig();
  }
  const config = parseMediaDownloadCooldown(parsed);
  if (config === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "media-download-cooldown-parse-failed:shape",
    });
    return defaultConfig();
  }
  return config;
}

function dispatchCooldownChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(MEDIA_DOWNLOAD_COOLDOWN_CHANGED_EVENT));
}

function writeAndDispatch(config: MediaDownloadCooldownConfig): void {
  safeLocalStorageSet(
    MEDIA_DOWNLOAD_COOLDOWN_KEY,
    serializeMediaDownloadCooldown(config),
    WRITE_LABEL,
    LOG_SOURCE,
  );
  dispatchCooldownChanged();
}

/** Validate + persist a setting change. Invalid input leaves storage untouched. */
export function setMediaDownloadCooldown(
  config: MediaDownloadCooldownConfig,
): boolean {
  const validated = parseMediaDownloadCooldown(config);
  if (validated === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "media-download-cooldown-set-invalid",
    });
    return false;
  }
  writeAndDispatch(validated);
  return true;
}

/**
 * Apply a value delivered by settings sync. Validates before writing; returns
 * false for an unusable payload so the sync layer can count it invalid.
 */
export function applyMediaDownloadCooldownValue(value: string): boolean {
  const config = parseMediaDownloadCooldownValue(value);
  if (config === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "media-download-cooldown-apply-failed",
    });
    return false;
  }
  writeAndDispatch(config);
  return true;
}

/**
 * Subscribe from BOTH directions: this window's setter event and the DOM
 * `storage` event (other windows; `key === null` is a full clear -> re-read).
 */
export function subscribeMediaDownloadCooldown(
  listener: () => void,
): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== MEDIA_DOWNLOAD_COOLDOWN_KEY) return;
    listener();
  };
  window.addEventListener(MEDIA_DOWNLOAD_COOLDOWN_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(MEDIA_DOWNLOAD_COOLDOWN_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

export type MediaDownloadCooldownPayload = {
  minSecs: number;
  maxSecs: number;
};

/** Explicit wire payload for the Rust commands (random/off resolved here). */
export function toMediaDownloadCooldownPayload(
  config: MediaDownloadCooldownConfig,
): MediaDownloadCooldownPayload {
  if (config.mode === "random") {
    return {
      minSecs: MEDIA_DOWNLOAD_COOLDOWN_MIN_SECS,
      maxSecs: MEDIA_DOWNLOAD_COOLDOWN_MAX_SECS,
    };
  }
  if (config.mode === "off") return { minSecs: 0, maxSecs: 0 };
  return { minSecs: config.minSecs, maxSecs: config.maxSecs };
}
