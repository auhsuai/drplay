/**
 * Per-show HHPanda playback preferences (audio source + quality).
 *
 * Stored as a JSON settings value under `HHPANDA_PREFERENCES_KEY`, which is on
 * the settings-sync allowlist, so the existing settings doc carries it to the
 * cloud and back. Every read goes through this module and validates field by
 * field: localStorage / cloud documents are untrusted input.
 */

import { captureError } from "./errorLog";
import {
  HHPANDA_PREFERENCES_KEY,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "./storageKeys";

export const HHPANDA_PREFERENCES_DOC_VERSION = 1;
export const HHPANDA_MAX_PREFERENCES = 100;

const LOG_SOURCE = "hhpandaPreferences";
const READ_LABEL = "hhpanda-prefs-read";
const WRITE_LABEL = "hhpanda-prefs-write";
const MAX_SLUG_LEN = 200;
const SLUG_PATTERN = /^[A-Za-z0-9_-]+$/;

export type HhpandaPreferenceQuality = "1080" | "4k";

export type HhpandaPreference = {
  sv: 1 | 2;
  quality: HhpandaPreferenceQuality;
  updatedAt?: string | undefined;
};

export type HhpandaPreferencesDoc = {
  v: 1;
  prefs: Record<string, HhpandaPreference>;
};

function emptyDoc(): HhpandaPreferencesDoc {
  return { v: HHPANDA_PREFERENCES_DOC_VERSION, prefs: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidSlug(slug: string): boolean {
  return (
    slug.length > 0 && slug.length <= MAX_SLUG_LEN && SLUG_PATTERN.test(slug)
  );
}

function parsePreference(raw: unknown): HhpandaPreference | null {
  if (!isRecord(raw)) return null;
  const sv = raw["sv"];
  const quality = raw["quality"];
  if (sv !== 1 && sv !== 2) return null;
  if (quality !== "1080" && quality !== "4k") return null;
  const updatedAtRaw = raw["updatedAt"];
  const updatedAt =
    typeof updatedAtRaw === "string" && updatedAtRaw.trim() !== ""
      ? updatedAtRaw
      : undefined;
  return {
    sv,
    quality,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/**
 * Validate a raw document. Invalid entries are dropped (counted); a malformed
 * root returns `null`. Pure: no writes, no logging.
 */
function parseDoc(
  raw: unknown,
): { doc: HhpandaPreferencesDoc; dropped: number } | null {
  if (!isRecord(raw)) return null;
  if (raw["v"] !== HHPANDA_PREFERENCES_DOC_VERSION) return null;
  const prefsRaw = raw["prefs"];
  if (!isRecord(prefsRaw)) return null;

  const entries: Array<[string, HhpandaPreference]> = [];
  let dropped = 0;
  for (const [slug, value] of Object.entries(prefsRaw)) {
    if (entries.length >= HHPANDA_MAX_PREFERENCES || !isValidSlug(slug)) {
      dropped += 1;
      continue;
    }
    const pref = parsePreference(value);
    if (pref === null) {
      dropped += 1;
      continue;
    }
    entries.push([slug, pref]);
  }
  // `Object.fromEntries` defines own properties, so a slug named `__proto__`
  // cannot mutate the prototype.
  return {
    doc: {
      v: HHPANDA_PREFERENCES_DOC_VERSION,
      prefs: Object.fromEntries(entries),
    },
    dropped,
  };
}

/** Pure parse of an already-decoded document. */
export function parseHhpandaPreferences(
  raw: unknown,
): HhpandaPreferencesDoc | null {
  return parseDoc(raw)?.doc ?? null;
}

/** Pure parse of the string stored in localStorage / synced in the settings doc. */
export function parseHhpandaPreferencesValue(
  value: string,
): HhpandaPreferencesDoc | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return parseHhpandaPreferences(parsed);
}

function errorName(error: unknown): string {
  return error instanceof Error || error instanceof DOMException
    ? error.name
    : "unknown";
}

/** Synchronous mirror read; corrupt storage falls back to an empty document. */
export function readHhpandaPreferences(): HhpandaPreferencesDoc {
  const raw = safeLocalStorageGet(
    HHPANDA_PREFERENCES_KEY,
    READ_LABEL,
    LOG_SOURCE,
  );
  if (raw === null || raw === "") return emptyDoc();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `hhpanda-prefs-parse-failed:json:${errorName(error)}`,
    });
    return emptyDoc();
  }
  const result = parseDoc(parsed);
  if (result === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "hhpanda-prefs-parse-failed:shape",
    });
    return emptyDoc();
  }
  return result.doc;
}

export function getHhpandaPreference(slug: string): HhpandaPreference | null {
  if (!isValidSlug(slug)) return null;
  const prefs = readHhpandaPreferences().prefs;
  return Object.prototype.hasOwnProperty.call(prefs, slug)
    ? (prefs[slug] ?? null)
    : null;
}

function timestampOf(updatedAt: string | undefined): number {
  if (updatedAt === undefined) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Keep the newest `HHPANDA_MAX_PREFERENCES` entries by `updatedAt`. */
function trimPreferences(
  entries: Array<[string, HhpandaPreference]>,
): Array<[string, HhpandaPreference]> {
  if (entries.length <= HHPANDA_MAX_PREFERENCES) return entries;
  return [...entries]
    .sort((a, b) => timestampOf(b[1].updatedAt) - timestampOf(a[1].updatedAt))
    .slice(0, HHPANDA_MAX_PREFERENCES);
}

/**
 * Record (or overwrite) the playback preference for one show. Called by the
 * menu switch path after it succeeds; the settings poll picks the storage change
 * up and pushes it with the rest of the settings document.
 */
export function setHhpandaPreference(
  slug: string,
  input: { sv: 1 | 2; quality: HhpandaPreferenceQuality },
): HhpandaPreference | null {
  if (!isValidSlug(slug)) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "hhpanda-prefs-set-invalid-slug",
    });
    return null;
  }
  const validated = parsePreference(input);
  if (validated === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "hhpanda-prefs-set-invalid-value",
    });
    return null;
  }
  const next: HhpandaPreference = {
    sv: validated.sv,
    quality: validated.quality,
    updatedAt: new Date().toISOString(),
  };
  const current = readHhpandaPreferences();
  const entries = Object.entries(current.prefs).filter(([key]) => key !== slug);
  entries.push([slug, next]);
  const doc: HhpandaPreferencesDoc = {
    v: HHPANDA_PREFERENCES_DOC_VERSION,
    prefs: Object.fromEntries(trimPreferences(entries)),
  };
  safeLocalStorageSet(
    HHPANDA_PREFERENCES_KEY,
    JSON.stringify(doc),
    WRITE_LABEL,
    LOG_SOURCE,
  );
  return next;
}

/**
 * Apply a preference document delivered by settings sync. Validates and
 * normalizes before writing; returns false for an unusable payload so the sync
 * layer can count it invalid without touching the stored value.
 */
export function applyHhpandaPreferencesValue(value: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `hhpanda-prefs-apply-failed:json:${errorName(error)}`,
    });
    return false;
  }
  const result = parseDoc(parsed);
  if (result === null) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "hhpanda-prefs-apply-failed:shape",
    });
    return false;
  }
  if (result.dropped > 0) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `hhpanda-prefs-entries-dropped:count=${String(result.dropped)}`,
    });
  }
  safeLocalStorageSet(
    HHPANDA_PREFERENCES_KEY,
    JSON.stringify(result.doc),
    WRITE_LABEL,
    LOG_SOURCE,
  );
  return true;
}
