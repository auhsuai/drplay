// Upload limits + error slugs (P10): the two pieces of upload vocabulary that
// are VALUES rather than types, split out of `uploadJobTypes.ts` so that file
// stays under the 350-line budget.
//
// Moved, not rewritten: `uploadJobTypes.ts` still re-exports every name below,
// so no importer had to change. Nothing here touches storage, the network or
// module state.

/** Drive's per-file ceiling (mirrors Rust `MAX_FILE_BYTES` in
 *  `file_upload/constants.rs`). Checked BEFORE the engine is invoked, so an
 *  impossible file never takes a slot. */
export const MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024 * 1024 * 1024;

/** The stable error slugs `UploadErrorDto` may carry: the eleven
 *  `UploadError::code` values plus the registry's `already_in_progress`.
 *  Renaming one here without renaming it in Rust breaks the UI message table. */
export const UPLOAD_ERROR_CODES = [
  "cancelled",
  "paused",
  "session_expired",
  "too_large",
  "empty_file",
  "auth",
  "rate_limited",
  "network",
  "server",
  "io",
  "invalid_response",
  "verification_failed",
  "already_in_progress",
] as const;

export type UploadErrorCode = (typeof UPLOAD_ERROR_CODES)[number];
