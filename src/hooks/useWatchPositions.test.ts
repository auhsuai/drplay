// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { WatchPosition } from "../utils/history";
import { useWatchPositions } from "./useWatchPositions";

// The hook's only data source is the bulk read; the IDB contract itself is
// covered by history.test.ts, so this file asserts the READ SCHEDULE (one read
// per distinct id set) and the state mapping.
const mocks = vi.hoisted(() => ({
  getWatchPositions: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("../utils/history", () => ({
  getWatchPositions: mocks.getWatchPositions,
}));
vi.mock("../utils/errorLog", () => ({ captureError: mocks.captureError }));

function positionsOf(entries: Record<string, WatchPosition>) {
  return new Map(Object.entries(entries));
}

beforeEach(() => {
  mocks.getWatchPositions.mockResolvedValue(new Map());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useWatchPositions", () => {
  it("reads once for the mounted id list and returns the positions", async () => {
    mocks.getWatchPositions.mockResolvedValue(
      positionsOf({ a: { watchPosition: 30, watchDuration: 120 } }),
    );

    const { result } = renderHook(() => useWatchPositions(["a", "b"]));

    await waitFor(() => {
      expect(result.current.get("a")).toEqual({
        watchPosition: 30,
        watchDuration: 120,
      });
    });
    expect(mocks.getWatchPositions).toHaveBeenCalledTimes(1);
    expect(mocks.getWatchPositions.mock.calls[0]?.[0]).toEqual(["a", "b"]);
  });

  it("does NOT read again when a new array carries the same id set", async () => {
    const { rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useWatchPositions(ids),
      { initialProps: { ids: ["a", "b"] } },
    );
    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalledTimes(1);
    });

    rerender({ ids: ["b", "a"] });
    rerender({ ids: ["a", "b"] });

    // Same signature (dedup + sort) — the identity of the array is irrelevant.
    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalledTimes(1);
    });
  });

  it("reads again when the id set really changes", async () => {
    const { rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useWatchPositions(ids),
      { initialProps: { ids: ["a"] } },
    );
    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalledTimes(1);
    });

    rerender({ ids: ["a", "c"] });

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalledTimes(2);
    });
    expect(mocks.getWatchPositions.mock.calls[1]?.[0]).toEqual(["a", "c"]);
  });

  it("does not read for an empty (or all-empty) id list", async () => {
    const { rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useWatchPositions(ids),
      { initialProps: { ids: [] as string[] } },
    );
    rerender({ ids: ["", ""] });

    await waitFor(() => {
      expect(mocks.getWatchPositions).not.toHaveBeenCalled();
    });
  });

  it("keeps an empty map and logs once when the read rejects unexpectedly", async () => {
    mocks.getWatchPositions.mockRejectedValueOnce(new Error("boom"));

    const { result } = renderHook(() => useWatchPositions(["a"]));

    await waitFor(() => {
      expect(mocks.captureError).toHaveBeenCalledTimes(1);
    });
    const firstCall = mocks.captureError.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    const call = firstCall[0] as {
      level: string;
      source: string;
      message: string;
    };
    expect(call.level).toBe("error");
    expect(call.source).toBe("useWatchPositions");
    expect(call.message).toContain("watch-positions-read-failed");
    expect(result.current.size).toBe(0);
  });
});
