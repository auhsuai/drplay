import { type UploadErrorCode } from "./uploadJobTypes";

// Upload error → translation key (P6).
//
// The Rust command reports a stable slug (`UploadError::code`, plus the
// registry's `already_in_progress`) and never prose the user reads: one code is
// one sentence per locale, so a new code cannot ship in one language only.
//
// The table is `satisfies`-checked against the code union, so forgetting a code
// is a compile error rather than a silent "unknown" at runtime — the fallback
// exists for a code this build has never heard of (an older UI, a newer engine).

const UPLOAD_ERROR_KEYS = {
  cancelled: "upload.errors.cancelled",
  paused: "upload.errors.paused",
  session_expired: "upload.errors.session_expired",
  too_large: "upload.errors.too_large",
  empty_file: "upload.errors.empty_file",
  auth: "upload.errors.auth",
  rate_limited: "upload.errors.rate_limited",
  network: "upload.errors.network",
  server: "upload.errors.server",
  io: "upload.errors.io",
  invalid_response: "upload.errors.invalid_response",
  verification_failed: "upload.errors.verification_failed",
  already_in_progress: "upload.errors.already_in_progress",
  not_downloadable: "upload.errors.not_downloadable",
  copy_too_large: "upload.errors.copy_too_large",
  source_changed: "upload.errors.source_changed",
  drive_not_found: "upload.errors.drive_not_found",
  telegram_forbidden: "upload.errors.telegram_forbidden",
  telegram_topic_invalid: "upload.errors.telegram_topic_invalid",
  flood_wait: "upload.errors.flood_wait",
  telegram_auth: "upload.errors.telegram_auth",
  telegram_target_unavailable: "upload.errors.telegram_target_unavailable",
  telegram_rejected: "upload.errors.telegram_rejected",
  copy_invalid_response: "upload.errors.copy_invalid_response",
  copy_failed: "upload.errors.copy_failed",
  unknown: "upload.errors.unknown",
} as const satisfies Record<
  UploadErrorCode | "unknown",
  `upload.errors.${string}`
>;

/** Every key a caller may pass to i18next for an upload failure. */
export type UploadErrorKey =
  (typeof UPLOAD_ERROR_KEYS)[keyof typeof UPLOAD_ERROR_KEYS];

/** The table as a lookup the Rust-supplied code cannot steer: a `Map` has no
 *  prototype chain, so a hostile/odd code such as `__proto__` or `toString`
 *  reads as "unknown" instead of resolving to an `Object.prototype` member. */
const KEY_BY_CODE: ReadonlyMap<string, UploadErrorKey> = new Map(
  Object.entries(UPLOAD_ERROR_KEYS),
);

/**
 * The locale key for one error code.
 *
 * Never throws and never returns an empty string: a code this build does not
 * know (a newer engine, a corrupted row) reads as the generic failure message,
 * because "something went wrong while uploading" is always true and a missing
 * translation is not.
 *
 * The parameter is `string` on purpose — the runtime value comes from Rust and
 * from persisted rows, neither of which the type system can vouch for.
 */
export function uploadErrorKey(code: string): UploadErrorKey {
  return KEY_BY_CODE.get(code) ?? UPLOAD_ERROR_KEYS.unknown;
}
