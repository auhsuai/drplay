/**
 * Dev-only cleanup for Chromium's unbounded User Timing buffer.
 *
 * React 19 dev emits a `performance.measure()` per component render with the
 * changed props (full strings included) in `detail` and never clears them
 * (react-dom 19.2.8 `logComponentRender`). Chromium retains every User Timing
 * entry for the page lifetime, so a continuously re-rendering app (player
 * time-pos/cache updates) grows renderer memory until OOM; the first visible
 * failure is `DataCloneError: ... measure ... out of memory` (react#34770,
 * react#38932). React never reads old measures back — it passes numeric
 * start/end times — so clearing is safe; the only cost is that the
 * Performance panel's Components track keeps the last interval of history.
 */
export const DEV_PERFORMANCE_CLEANUP_INTERVAL_MS = 5000;

export type UserTimingCleaner = {
  clearMeasures?: () => void;
  clearMarks?: () => void;
};

function runClear(
  target: UserTimingCleaner,
  method: "clearMeasures" | "clearMarks",
): void {
  const fn = target[method];
  if (typeof fn !== "function") return;
  try {
    fn.call(target);
  } catch (error) {
    console.warn(`[dev-perf-cleanup] performance.${method} failed`, error);
  }
}

export function clearUserTiming(perf: unknown): void {
  if (perf === null || typeof perf !== "object") return;
  const target = perf as UserTimingCleaner;
  runClear(target, "clearMeasures");
  runClear(target, "clearMarks");
}

export function startDevPerformanceCleanup(
  perf: unknown = typeof performance !== "undefined" ? performance : undefined,
  intervalMs: number = DEV_PERFORMANCE_CLEANUP_INTERVAL_MS,
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {};
  const timer = setInterval(() => {
    clearUserTiming(perf);
  }, intervalMs);
  return () => {
    clearInterval(timer);
  };
}
