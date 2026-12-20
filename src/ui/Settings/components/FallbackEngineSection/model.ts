import {
  ENGINE_KINDS,
  ERROR_CODE_SEPARATOR,
  ERROR_MESSAGE_KEYS,
  FALLBACK_ERROR_CODES,
  FALLBACK_STAGES,
  GENERIC_ERROR_KEY,
  PROGRESS_STAGES,
  UNAVAILABLE_REASONS,
  UNKNOWN_ERROR_CODE,
} from "./constants";
import type {
  ErrorKey,
  FallbackProgress,
  FallbackStatus,
  WireError,
} from "./types";

export function isOneOf<T extends string>(
  allowed: readonly T[],
  value: unknown,
): value is T {
  return (
    typeof value === "string" && (allowed as readonly string[]).includes(value)
  );
}

export function describeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    // JSON.stringify is typed `string` but returns undefined for undefined,
    // functions and symbols; the cast documents the real runtime shape.
    const serialized = JSON.stringify(value) as string | undefined;
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

export function parseWireError(value: unknown): WireError {
  const raw = describeValue(value);
  const separatorIndex = raw.indexOf(ERROR_CODE_SEPARATOR);
  if (separatorIndex <= 0) return { code: UNKNOWN_ERROR_CODE, raw };
  return { code: raw.slice(0, separatorIndex), raw };
}

export function errorMessageKey(code: string): ErrorKey {
  // An unrecognized slug (backend drift, a wrapper error) must never render a
  // raw key: it degrades to the generic message plus the raw text.
  if (!isOneOf(FALLBACK_ERROR_CODES, code)) {
    return GENERIC_ERROR_KEY;
  }
  return ERROR_MESSAGE_KEYS[code];
}

/**
 * The DTO is camelCase with optional fields OMITTED when absent, so a missing
 * field is normal. Anything that is not a well-formed status (a drifted wire
 * shape, a non-Tauri invoke) is rejected instead of rendered half-parsed.
 */
export function parseStatus(value: unknown): FallbackStatus | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const stage = record["stage"];
  const engine = record["engine"];
  const pinnedVersion = record["pinnedVersion"];
  if (!isOneOf(FALLBACK_STAGES, stage)) return null;
  if (!isOneOf(ENGINE_KINDS, engine)) return null;
  if (typeof pinnedVersion !== "string") return null;

  const status: FallbackStatus = { stage, engine, pinnedVersion };
  const version = record["version"];
  if (typeof version === "string") status.version = version;
  const size = record["size"];
  if (typeof size === "number") status.size = size;
  const reason = record["reason"];
  if (typeof reason === "string") status.reason = reason;
  if (isOneOf(UNAVAILABLE_REASONS, record["unavailableReason"])) {
    status.unavailableReason = record["unavailableReason"];
  }
  return status;
}

// Fields are always present on the wire and null when unknown; a null percent
// must stay null (an indeterminate bar), never become 0.
export function parseProgress(value: unknown): FallbackProgress | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const stage = record["stage"];
  if (!isOneOf(PROGRESS_STAGES, stage)) return null;
  const downloaded = record["downloaded"];
  const total = record["total"];
  const percent = record["percent"];
  return {
    stage,
    downloaded: typeof downloaded === "number" ? downloaded : null,
    total: typeof total === "number" ? total : null,
    percent: typeof percent === "number" ? percent : null,
  };
}
