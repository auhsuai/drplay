import { extractGoogleApiReason } from "../driveRangeErrors";
import type { DriveRangeStats } from "./types";

export const driveRangeStats: DriveRangeStats = {
  operations: 0,
  requests: 0,
  retries: 0,
  bytes: 0,
  timeouts: 0,
  networkErrors: 0,
  rateLimited: 0,
  httpErrors: 0,
  aborted: 0,
  breakerRejected: 0,
  queueWaitMs: 0,
  ttfbMs: 0,
  transferMs: 0,
};

/** Test-only: zeroes the aggregate counters (module-level, like the breaker). */
export function resetDriveRangeStatsForTests(): void {
  for (const key of Object.keys(driveRangeStats) as Array<
    keyof DriveRangeStats
  >) {
    driveRangeStats[key] = 0;
  }
}

export function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Structured, one-line failure detail composed from the aggregate counters
 * (Phase C): kind, status, range, retries, bytes and timings. Never includes
 * a token, auth header or metadata content.
 */
export function failureDetail(parts: {
  kind: string;
  status?: number;
  attempt: number;
  queueWaitMs: number;
  ttfbMs: number;
  transferMs: number;
  aborted: boolean;
}): string {
  const total = parts.queueWaitMs + parts.ttfbMs + parts.transferMs;
  return [
    `kind=${parts.kind}`,
    parts.status !== undefined ? `status=${String(parts.status)}` : null,
    `attempts=${String(parts.attempt + 1)}`,
    `queueWaitMs=${String(Math.round(parts.queueWaitMs))}`,
    `ttfbMs=${String(Math.round(parts.ttfbMs))}`,
    `transferMs=${String(Math.round(parts.transferMs))}`,
    `totalMs=${String(Math.round(total))}`,
    `aborted=${String(parts.aborted)}`,
  ]
    .filter((p): p is string => p !== null)
    .join(", ");
}

export function isTimeoutLike(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads a Drive 403 body's `error.errors[].reason` via a clone so the
 * response handed back to the caller keeps its body intact. Any clone/parse
 * failure returns null — an unreadable body is NEVER guessed into a throttle
 * classification (it stays a deterministic http_error, as before).
 */
export async function readRateLimitReason(
  response: Response,
): Promise<string | null> {
  try {
    const cloned = response.clone();
    const body: unknown = await cloned.json();
    return extractGoogleApiReason(body);
  } catch {
    return null;
  }
}
