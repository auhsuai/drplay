// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  SPORTS_MATCH_SOURCES_COMMAND,
  SPORTS_MATCH_SOURCES_TIMEOUT_MS,
} from "../utils/sportsApi";
import {
  __resetSportsMatchSourcesForTests,
  useSportsMatchSources,
} from "./useSportsMatchSources";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);

function payload(matchId: string, name = "Alpha") {
  return {
    matchId,
    state: "available",
    checkedAt: "2026-12-30T00:00:00Z",
    sources: [
      {
        id: `${matchId}:1`,
        name,
        provider: "footybite",
        qualityHint: "HD",
        health: "green",
        healthReason: "ok",
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetSportsMatchSourcesForTests();
  setHhpandaGateEnabled(true);
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  __resetSportsMatchSourcesForTests();
  setHhpandaGateEnabled(false);
});

describe("useSportsMatchSources", () => {
  it("invokes sports_match_sources with matchId + footybiteUrl and exposes data", async () => {
    mockedInvoke.mockResolvedValue(payload("m1"));
    const view = renderHook(() =>
      useSportsMatchSources("m1", "https://footybite.gd/a/b", true),
    );
    expect(view.result.current.active).toBe(true);
    expect(view.result.current.loading).toBe(true);
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledWith(SPORTS_MATCH_SOURCES_COMMAND, {
      matchId: "m1",
      footybiteUrl: "https://footybite.gd/a/b",
    });
    expect(view.result.current.data?.sources[0]?.name).toBe("Alpha");
    expect(view.result.current.error).toBe(false);
    view.unmount();
  });

  it("never invokes while the gate is off, inactive or ineligible", () => {
    setHhpandaGateEnabled(false);
    const gateOff = renderHook(() =>
      useSportsMatchSources("m1", undefined, true),
    );
    expect(gateOff.result.current.active).toBe(false);
    gateOff.unmount();

    setHhpandaGateEnabled(true);
    const ineligible = renderHook(() =>
      useSportsMatchSources("m1", undefined, false),
    );
    expect(ineligible.result.current.active).toBe(false);
    expect(ineligible.result.current.loading).toBe(false);
    ineligible.unmount();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("keeps the cached sources when refresh fails and recovers on retry", async () => {
    mockedInvoke.mockResolvedValueOnce(payload("m1"));
    const first = renderHook(() =>
      useSportsMatchSources("m1", undefined, true),
    );
    await waitFor(() => {
      expect(first.result.current.data?.matchId).toBe("m1");
    });
    first.unmount();

    mockedInvoke.mockRejectedValueOnce("sports_match_sources failed");
    const second = renderHook(() =>
      useSportsMatchSources("m1", undefined, true),
    );
    expect(second.result.current.data?.matchId).toBe("m1");
    await waitFor(() => {
      expect(second.result.current.error).toBe(true);
    });
    expect(second.result.current.data?.sources[0]?.name).toBe("Alpha");
    expect(second.result.current.loading).toBe(false);

    mockedInvoke.mockResolvedValueOnce(payload("m1", "Beta"));
    act(() => {
      second.result.current.retry();
    });
    await waitFor(() => {
      expect(second.result.current.error).toBe(false);
      expect(second.result.current.data?.sources[0]?.name).toBe("Beta");
    });
    second.unmount();
  });

  it("dedupes concurrent in-flight requests for the same match", async () => {
    let resolveInvoke: ((value: unknown) => void) | undefined;
    mockedInvoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    const view = renderHook(() =>
      useSportsMatchSources("m1", undefined, true),
    );
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    act(() => {
      view.result.current.refreshNow();
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(view.result.current.refreshing).toBe(true);
    await act(async () => {
      resolveInvoke?.(payload("m1"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.data?.matchId).toBe("m1");
    });
    expect(view.result.current.refreshing).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("auto-refreshes every 60s, stops on unmount and on match change", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockResolvedValue(payload("m1"));
    const view = renderHook(
      ({ matchId }: { matchId: string }) =>
        useSportsMatchSources(matchId, undefined, true),
      { initialProps: { matchId: "m1" } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    expect(mockedInvoke).toHaveBeenLastCalledWith(SPORTS_MATCH_SOURCES_COMMAND, {
      matchId: "m1",
      footybiteUrl: null,
    });

    mockedInvoke.mockResolvedValue(payload("m2"));
    view.rerender({ matchId: "m2" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(3);
    expect(mockedInvoke).toHaveBeenLastCalledWith(SPORTS_MATCH_SOURCES_COMMAND, {
      matchId: "m2",
      footybiteUrl: null,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(4);
    expect(mockedInvoke).toHaveBeenLastCalledWith(SPORTS_MATCH_SOURCES_COMMAND, {
      matchId: "m2",
      footybiteUrl: null,
    });

    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(4);
  });

  it("times out the request and reports an error when no cache exists", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockReturnValue(new Promise(() => {}));
    const view = renderHook(() =>
      useSportsMatchSources("m1", undefined, true),
    );
    expect(view.result.current.loading).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPORTS_MATCH_SOURCES_TIMEOUT_MS + 1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.result.current.error).toBe(true);
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.data).toBeNull();
    view.unmount();
  });
});
