import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEV_PERFORMANCE_CLEANUP_INTERVAL_MS,
  clearUserTiming,
  startDevPerformanceCleanup,
} from "./devPerformanceCleanup";

describe("devPerformanceCleanup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clears React user timing entries on each interval and stops when disposed", () => {
    const perf = { clearMeasures: vi.fn(), clearMarks: vi.fn() };
    const stop = startDevPerformanceCleanup(perf, 5000);

    vi.advanceTimersByTime(4999);
    expect(perf.clearMeasures).not.toHaveBeenCalled();
    expect(perf.clearMarks).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(perf.clearMeasures).toHaveBeenCalledTimes(1);
    expect(perf.clearMarks).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5000);
    expect(perf.clearMeasures).toHaveBeenCalledTimes(2);

    stop();
    vi.advanceTimersByTime(15000);
    expect(perf.clearMeasures).toHaveBeenCalledTimes(2);
  });

  it("uses the 5s default interval (React 19.2 dev accumulation bound)", () => {
    const perf = { clearMeasures: vi.fn(), clearMarks: vi.fn() };
    const stop = startDevPerformanceCleanup(perf);

    vi.advanceTimersByTime(DEV_PERFORMANCE_CLEANUP_INTERVAL_MS);
    expect(perf.clearMeasures).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does not throw when performance or its clear methods are missing", () => {
    expect(() => {
      clearUserTiming(undefined);
    }).not.toThrow();
    expect(() => {
      clearUserTiming(null);
    }).not.toThrow();
    expect(() => {
      clearUserTiming({});
    }).not.toThrow();
  });

  it("calls only the methods that exist", () => {
    const clearMeasures = vi.fn();
    clearUserTiming({ clearMeasures });
    expect(clearMeasures).toHaveBeenCalledTimes(1);
  });

  it("keeps running the other method and warns when one clear throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const perf = {
      clearMeasures: vi.fn(() => {
        throw new Error("boom");
      }),
      clearMarks: vi.fn(),
    };

    expect(() => {
      clearUserTiming(perf);
    }).not.toThrow();
    expect(perf.clearMarks).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("ignores non-positive or non-finite intervals", () => {
    const perf = { clearMeasures: vi.fn(), clearMarks: vi.fn() };
    startDevPerformanceCleanup(perf, 0)();
    startDevPerformanceCleanup(perf, -1)();
    startDevPerformanceCleanup(perf, Number.NaN)();

    vi.advanceTimersByTime(60000);
    expect(perf.clearMeasures).not.toHaveBeenCalled();
  });
});
