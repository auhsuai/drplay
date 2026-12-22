/**
 * Small engine IPC timing helpers: shared throttle-clock allocation and a
 * bounded-timeout wrapper for promisified mpv IPC calls.
 */

import { STALL_QUERY_TIMEOUT_MS } from "./constants";

/** Shared throttle-clock shape for the engine (one literal, no drift). */
export function freshThrottleClocks(): {
  lastTimeUpdate: { last: number };
  lastProgressEmit: { last: number };
} {
  return { lastTimeUpdate: { last: 0 }, lastProgressEmit: { last: 0 } };
}

/** Bound one promisified mpv IPC call to `timeoutMs` (default:
 *  STALL_QUERY_TIMEOUT_MS). The wrapped promise always gets a handler
 *  attached, so a late reply/rejection after the timeout fired is never an
 *  unhandled rejection. */
export function withStallQueryTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = STALL_QUERY_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`mpv IPC timeout (no reply within ${String(timeoutMs)}ms)`),
      );
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
