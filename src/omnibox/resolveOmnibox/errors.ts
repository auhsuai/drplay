import { classifyDriveError } from "../../utils/driveApi";
import { captureError } from "../../utils/errorLog";
import type { OmniboxErrorCode } from "./types";

const OMNIBOX_SOURCE = "omniboxResolver";

export class OmniboxResolveError extends Error {
  readonly code: OmniboxErrorCode;

  constructor(code: OmniboxErrorCode) {
    super(code);
    this.name = "OmniboxResolveError";
    this.code = code;
  }
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new DOMException("aborted", "AbortError");
  }
}

export function isAbortLike(err: unknown): boolean {
  return (
    (err instanceof DOMException || err instanceof Error) &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

export function logResolveFailure(operation: string, reason: string): void {
  void captureError({
    level: "warn",
    source: OMNIBOX_SOURCE,
    message: `omnibox-resolve-failed op=${operation} reason=${reason}`,
  });
}

export function driveErrorCode(err: unknown): OmniboxErrorCode {
  if (err instanceof OmniboxResolveError) return err.code;
  // Status first: existing helpers throw "Failed to fetch ... (404)", and
  // classifyDriveError's network substring check would otherwise win.
  const message = err instanceof Error ? err.message : "";
  const statusMatch = message.match(/\((\d{3})\)/);
  if (statusMatch !== null) {
    const status = statusMatch[1];
    if (status === "401") return "unauthenticated";
    if (status === "403") return "permission";
    if (status === "404" || status === "410") return "notFound";
  }
  const tag = classifyDriveError(err);
  if (tag === "http-401") return "unauthenticated";
  if (tag === "http-403") return "permission";
  if (tag === "http-404" || tag === "http-410") return "notFound";
  return "network";
}
