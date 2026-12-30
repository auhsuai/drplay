import type { TelegramErrorCode } from "./types";
import { TELEGRAM_MANIFEST_ERROR_CODES } from "../telegramManifest";

const TELEGRAM_ERROR_CODES: readonly string[] = [
  "not_configured",
  "invalid_phone",
  "invalid_code",
  "code_expired",
  "password_invalid",
  "flood_wait",
  "premium_flood_wait",
  "network",
  "sign_up_required",
  "restart_required",
  "server_error",
  "io_error",
  "invalid_peer",
  "invalid_request",
  "file_not_found",
  "file_reference_error",
  "file_reference_expired",
  "file_reference_invalid",
  "file_migrate",
  "cdn_redirect",
  "cdn_verify_failed",
  "cdn_error",
  "transfer_failed",
  "cache_error",
  "scheduler_error",
  "cancelled",
  "already_in_progress",
  "unknown_download",
  "waiting",
  "file_missing",
  "forbidden",
  "rate_limited",
  "unauthorized",
  "auth_refresh",
  "idle_timeout",
  "invalid_path",
  "already_exists",
  "insufficient_space",
  "size_mismatch",
  "checksum_mismatch",
  "publish_failed",
  "io",
  "http_status",
  ...TELEGRAM_MANIFEST_ERROR_CODES,
];

export class TelegramCommandError extends Error {
  readonly code: TelegramErrorCode;
  readonly retryAfterSecs: number | null;
  readonly hint: string | null;

  constructor(
    code: TelegramErrorCode,
    details: { retryAfterSecs?: number | null; hint?: string | null } = {},
  ) {
    super(code);
    this.name = "TelegramCommandError";
    this.code = code;
    this.retryAfterSecs = details.retryAfterSecs ?? null;
    this.hint = details.hint ?? null;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isTelegramErrorCode(value: string): value is TelegramErrorCode {
  return TELEGRAM_ERROR_CODES.includes(value);
}

/** Map any invoke rejection to the backend's structured error payload. */
export function normalizeTelegramError(err: unknown): TelegramCommandError {
  if (err instanceof TelegramCommandError) return err;
  if (isRecord(err) && typeof err.code === "string") {
    return new TelegramCommandError(
      isTelegramErrorCode(err.code) ? err.code : "server_error",
      {
        retryAfterSecs: readNumber(err.retryAfterSecs),
        hint: readString(err.hint),
      },
    );
  }
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const code: TelegramErrorCode =
    /network|offline|connection|failed to fetch|unreachable/i.test(message)
      ? "network"
      : "server_error";
  return new TelegramCommandError(code);
}

