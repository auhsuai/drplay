/**
 * Download speed setting for HHPanda / SieuTamPhim / Rophim episode downloads.
 *
 * Stored as JSON `{ speed: "slow" | "medium" | "fast" }` under
 * `MEDIA_DOWNLOAD_SPEED_KEY` (on the settings-sync allowlist). Storage and
 * cloud documents are untrusted input: missing, corrupt, or legacy cooldown
 * shapes safely fall back to the `medium` default.
 */

import { captureError } from "./errorLog";
import {
  MEDIA_DOWNLOAD_SPEED_KEY,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "./storageKeys";

export const MEDIA_DOWNLOAD_SPEEDS = ["slow", "medium", "fast"] as const;
export type MediaDownloadSpeed = (typeof MEDIA_DOWNLOAD_SPEEDS)[number];

export const DEFAULT_MEDIA_DOWNLOAD_SPEED: MediaDownloadSpeed = "medium";

/** Fired in THIS window by every valid write (the DOM storage event is cross-window only). */
export const MEDIA_DOWNLOAD_SPEED_CHANGED_EVENT =
  "drplay-media-download-speed-changed";

const LOG_SOURCE = "mediaDownloadSpeed";
const READ_LABEL = "media-download-speed-read";
const WRITE_LABEL = "media-download-speed-write";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
  return error instanceof Error || error instanceof DOMException
    ? error.name
    : "unknown";
}

function isSpeed(value: unknown): value is MediaDownloadSpeed {
  return (
    typeof value === "string" &&
    (MEDIA_DOWNLOAD_SPEEDS as readonly string[]).includes(value)
  );
}

/** Validate an already-decoded config object. Pure: no writes, no logging. */
export function parseMediaDownloadSpeed(
  raw: unknown,
): MediaDownloadSpeed | null {
  if (!isRecord(raw)) return null;
  const speed = raw["speed"];
  return isSpeed(speed) ? speed : null;
}

/** Pure parse of the string stored in localStorage / synced in the settings doc. */
export function parseMediaDownloadSpeedValue(
  value: string,
): MediaDownloadSpeed | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return parseMediaDownloadSpeed(parsed);
}

export function serializeMediaDownloadSpeed(speed: MediaDownloadSpeed): string {
  return JSON.stringify({ speed });
}

/** Synchronous read; corrupt or legacy storage falls back to `medium`. */
export function getMediaDownloadSpeed(): MediaDownloadSpeed {
  const raw = safeLocalStorageGet(
    MEDIA_DOWNLOAD_SPEED_KEY,
    READ_LABEL,
    LOG_SOURCE,
  );
  if (raw === null || raw === "") return DEFAULT_MEDIA_DOWNLOAD_SPEED;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `media-download-speed-parse-failed:json:${errorName(error)}`,
    });
    return DEFAULT_MEDIA_DOWNLOAD_SPEED;
  }
  const speed = parseMediaDownloadSpeed(parsed);
  if (speed === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "media-download-speed-parse-failed:shape",
    });
    return DEFAULT_MEDIA_DOWNLOAD_SPEED;
  }
  return speed;
}

function dispatchSpeedChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(MEDIA_DOWNLOAD_SPEED_CHANGED_EVENT));
}

function writeAndDispatch(speed: MediaDownloadSpeed): void {
  safeLocalStorageSet(
    MEDIA_DOWNLOAD_SPEED_KEY,
    serializeMediaDownloadSpeed(speed),
    WRITE_LABEL,
    LOG_SOURCE,
  );
  dispatchSpeedChanged();
}

/** Validate + persist a setting change. Invalid input leaves storage untouched. */
export function setMediaDownloadSpeed(speed: MediaDownloadSpeed): boolean {
  if (!isSpeed(speed)) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "media-download-speed-set-invalid",
    });
    return false;
  }
  writeAndDispatch(speed);
  return true;
}

/**
 * Apply a value delivered by settings sync. Validates before writing; returns
 * false for an unusable payload so the sync layer can count it invalid.
 */
export function applyMediaDownloadSpeedValue(value: string): boolean {
  const speed = parseMediaDownloadSpeedValue(value);
  if (speed === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "media-download-speed-apply-failed",
    });
    return false;
  }
  writeAndDispatch(speed);
  return true;
}

/**
 * Subscribe from BOTH directions: this window's setter event and the DOM
 * `storage` event (other windows; `key === null` is a full clear -> re-read).
 */
export function subscribeMediaDownloadSpeed(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== MEDIA_DOWNLOAD_SPEED_KEY) return;
    listener();
  };
  window.addEventListener(MEDIA_DOWNLOAD_SPEED_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(MEDIA_DOWNLOAD_SPEED_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}
