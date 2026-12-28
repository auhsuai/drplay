// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { HhpandaShowSummary } from "../utils/hhpandaApi";
import { hhpandaSearchShows } from "../utils/hhpandaApi";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  HHPANDA_SEARCH_DEBOUNCE_MS,
  useHhpandaSearch,
} from "./useHhpandaSearch";

vi.mock("../utils/hhpandaApi", () => ({ hhpandaSearchShows: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedSearch = vi.mocked(hhpandaSearchShows);

function show(slug: string, title = slug): HhpandaShowSummary {
  return { slug, title, url: `https://hhpanda.st/${slug}` };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderSearch(initialQuery: string) {
  return renderHook(({ query }: { query: string }) => useHhpandaSearch(query), {
    initialProps: { query: initialQuery },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mockedSearch.mockResolvedValue([]);
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

describe("useHhpandaSearch", () => {
  it("stays idle and never invokes while the gate is off", async () => {
    const view = renderSearch("tien nghich");
    expect(view.result.current).toEqual({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).not.toHaveBeenCalled();
    expect(view.result.current).toEqual({ status: "idle", items: [] });
  });

  it("debounces, trims the query and preserves server order", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("b", "B Show"), show("a", "A Show")]);
    const view = renderSearch("  tien nghich  ");
    expect(view.result.current).toEqual({ status: "loading", items: [] });

    await advance(HHPANDA_SEARCH_DEBOUNCE_MS - 1);
    expect(mockedSearch).not.toHaveBeenCalled();
    expect(view.result.current.status).toBe("loading");

    await advance(1);
    expect(mockedSearch).toHaveBeenCalledTimes(1);
    expect(mockedSearch).toHaveBeenCalledWith("tien nghich");
    expect(view.result.current).toEqual({
      status: "success",
      items: [show("b", "B Show"), show("a", "A Show")],
    });
  });

  it("ignores a late response from an older query and shows only the latest", async () => {
    setHhpandaGateEnabled(true);
    const first = deferred<HhpandaShowSummary[]>();
    const second = deferred<HhpandaShowSummary[]>();
    mockedSearch
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const view = renderSearch("alpha");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenNthCalledWith(1, "alpha");

    view.rerender({ query: "beta" });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenNthCalledWith(2, "beta");

    // Older query answers first while the newer one is still pending.
    await act(async () => {
      first.resolve([show("alpha-show")]);
      await Promise.resolve();
    });
    expect(view.result.current).toEqual({ status: "loading", items: [] });

    await act(async () => {
      second.resolve([show("beta-show")]);
      await Promise.resolve();
    });
    expect(view.result.current).toEqual({
      status: "success",
      items: [show("beta-show")],
    });

    // And a late answer for the query ABOVE the current one stays hidden.
    const third = deferred<HhpandaShowSummary[]>();
    mockedSearch.mockImplementationOnce(() => third.promise);
    view.rerender({ query: "gamma" });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    mockedSearch.mockResolvedValue([show("beta-show")]);
    view.rerender({ query: "beta" });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    await act(async () => {
      third.resolve([show("gamma-show")]);
      await Promise.resolve();
    });
    expect(view.result.current.items).toEqual([show("beta-show")]);
  });

  it("clears results for an empty or whitespace query without invoking", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a")]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.items).toEqual([show("a")]);

    view.rerender({ query: "   " });
    expect(view.result.current).toEqual({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);
    expect(view.result.current).toEqual({ status: "idle", items: [] });
  });

  it("clears results when the gate turns off and refetches when it turns on", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a")]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.status).toBe("success");

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(view.result.current).toEqual({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    act(() => {
      setHhpandaGateEnabled(true);
    });
    // Old results are not resurrected while the re-query is debouncing.
    expect(view.result.current).toEqual({ status: "loading", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current).toEqual({
      status: "success",
      items: [show("a")],
    });
  });

  it("surfaces a command failure as an error state", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockRejectedValueOnce(new Error("search failed"));
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current).toEqual({ status: "error", items: [] });
  });

  it("drops an in-flight response after unmount without warnings", async () => {
    setHhpandaGateEnabled(true);
    const pending = deferred<HhpandaShowSummary[]>();
    mockedSearch.mockReturnValue(pending.promise);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.unmount();
    await act(async () => {
      pending.resolve([show("late")]);
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
