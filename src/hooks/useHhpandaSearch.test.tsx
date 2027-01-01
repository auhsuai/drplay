// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { db, type HhpandaShowRow } from "../db/db";
import { useAuthStore } from "../store/authStore";
import type { HhpandaShowSummary } from "../utils/hhpandaApi";
import { hhpandaSearchShows } from "../utils/hhpandaApi";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { writeSearchSources } from "../utils/searchSources";
import * as hhpandaIndex from "../utils/hhpandaIndex";
import { HHPANDA_ROOT_ID, hhpandaShowFolderId } from "../utils/hhpandaRoot";
import { STP_ROOT_ID } from "../utils/sieutamphimRoot";
import {
  HHPANDA_SEARCH_DEBOUNCE_MS,
  useHhpandaSearch,
} from "./useHhpandaSearch";

vi.mock("../utils/hhpandaApi", () => ({ hhpandaSearchShows: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedSearch = vi.mocked(hhpandaSearchShows);
const ACCOUNT = "me@example.com";

function show(slug: string, title = slug): HhpandaShowSummary {
  return { slug, title };
}

function cachedShow(
  overrides: Partial<HhpandaShowRow> & Pick<HhpandaShowRow, "slug" | "title">,
): HhpandaShowRow {
  const { slug, title, ...rest } = overrides;
  return {
    accountId: ACCOUNT,
    slug,
    title,
    updatedAt: 1,
    ...rest,
  };
}

async function seedShow(row: HhpandaShowRow): Promise<void> {
  await db.hhpandaShows.put(row);
}

function waitReal(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function renderSearch(
  initialQuery: string,
  initialFolder: string = HHPANDA_ROOT_ID,
  initialScope?: { global?: boolean },
) {
  const initialProps: {
    query: string;
    folder?: string;
    scope?: { global?: boolean } | undefined;
  } = {
    query: initialQuery,
    folder: initialFolder,
    scope: initialScope,
  };
  return renderHook(
    ({
      query,
      folder = HHPANDA_ROOT_ID,
      scope,
    }: {
      query: string;
      folder?: string;
      scope?: { global?: boolean } | undefined;
    }) => useHhpandaSearch(query, folder, scope),
    { initialProps },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockedSearch.mockResolvedValue([]);
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: ACCOUNT });
  await db.hhpandaShows.clear();
  vi.useFakeTimers();
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  await db.hhpandaShows.clear();
  useAuthStore.setState({ activeAccountId: null });
});

describe("useHhpandaSearch", () => {
  it("stays idle and never invokes while the gate is off", async () => {
    const view = renderSearch("tien nghich");
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).not.toHaveBeenCalled();
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
  });

  it("debounces, trims the query and preserves server order", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([
      show("b", "Tien Nghich B"),
      show("a", "Tien Nghich A"),
    ]);
    const view = renderSearch("  tien nghich  ");
    expect(view.result.current).toMatchObject({ status: "loading", items: [] });

    await advance(HHPANDA_SEARCH_DEBOUNCE_MS - 1);
    expect(mockedSearch).not.toHaveBeenCalled();
    expect(view.result.current.status).toBe("loading");

    await advance(1);
    expect(mockedSearch).toHaveBeenCalledTimes(1);
    expect(mockedSearch).toHaveBeenCalledWith("tien nghich");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("b", "Tien Nghich B"), show("a", "Tien Nghich A")],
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
    expect(view.result.current).toMatchObject({ status: "loading", items: [] });

    await act(async () => {
      second.resolve([show("beta-show")]);
      await Promise.resolve();
    });
    expect(view.result.current).toMatchObject({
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
    mockedSearch.mockResolvedValue([show("a", "Tien A")]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.items).toEqual([show("a", "Tien A")]);

    view.rerender({ query: "   " });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
  });

  it("clears results when the gate turns off and refetches when it turns on", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a", "Tien A")]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.status).toBe("success");

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    act(() => {
      setHhpandaGateEnabled(true);
    });
    // Old results are not resurrected while the re-query is debouncing.
    expect(view.result.current).toMatchObject({ status: "loading", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Tien A")],
    });
  });

  it("surfaces a command failure as an error state", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockRejectedValueOnce(new Error("search failed"));
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current).toMatchObject({ status: "error", items: [] });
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

  it("clears shown results when leaving the HHPanda folder", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a", "Tien A")]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Tien A")],
    });

    view.rerender({ query: "tien", folder: "root-folder-id" });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);
  });

  it("refetches when returning to the HHPanda folder after clearing", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a", "Tien A")]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.rerender({ query: "tien", folder: "root-folder-id" });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.rerender({ query: "tien", folder: HHPANDA_ROOT_ID });
    expect(view.result.current).toMatchObject({ status: "loading", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Tien A")],
    });
  });

  it("runs in global scope at the virtual root, stays idle in Drive and other web trees, and stays active in its own tree", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("tien-global", "Tien Global")]);
    const view = renderSearch("tien", "virtual-root", { global: true });
    expect(view.result.current.status).toBe("loading");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("tien");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("tien-global", "Tien Global")],
    });

    view.rerender({
      query: "tien",
      folder: "root-folder-id",
      scope: { global: false },
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    view.rerender({
      query: "tien",
      folder: STP_ROOT_ID,
      scope: { global: false },
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.rerender({
      query: "tien",
      folder: hhpandaShowFolderId("tien-nghich"),
      scope: { global: false },
    });
    expect(view.result.current.status).toBe("loading");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current.status).toBe("success");
  });

  it("skips the global root scope when the Web source is off, but still searches its own tree", async () => {
    setHhpandaGateEnabled(true);
    writeSearchSources({ web: false, drive: true, telegram: false });
    mockedSearch.mockResolvedValue([show("a", "Tien A")]);
    const view = renderSearch("tien", "virtual-root", { global: true });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).not.toHaveBeenCalled();

    view.rerender({
      query: "tien",
      folder: hhpandaShowFolderId("tien-nghich"),
      scope: { global: false },
    });
    expect(view.result.current.status).toBe("loading");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("tien");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Tien A")],
    });
  });

  it("follows Web source changes at the global root scope", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a", "Tien A")]);
    const view = renderSearch("tien", "virtual-root", { global: true });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.status).toBe("success");

    act(() => {
      writeSearchSources({ web: false, drive: false, telegram: false });
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    act(() => {
      writeSearchSources({ web: true, drive: false, telegram: false });
    });
    expect(view.result.current.status).toBe("loading");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
  });

  it("post-filters online results to title/enName matches only", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([
      show("title-match", "Tien Match"),
      { slug: "en-match", title: "Other", enName: "Tien En" },
      show("description-match", "Mo Ta Khac"),
    ]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.items.map((item) => item.slug)).toEqual([
      "title-match",
      "en-match",
    ]);
  });

  it("retries the online search after an error and recovers", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch
      .mockRejectedValueOnce(new Error("search failed"))
      .mockResolvedValueOnce([show("retry-hit", "Tien Retry")]);
    const view = renderSearch("tien");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.status).toBe("error");
    expect(view.result.current.retry).toBeTypeOf("function");
    act(() => {
      view.result.current.retry?.();
    });
    expect(view.result.current.status).toBe("loading");
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("retry-hit", "Tien Retry")],
    });
  });

  it("searches inside a HHPanda show folder", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("other")]);
    const view = renderSearch("other", hhpandaShowFolderId("tien-nghich"));
    await advance(HHPANDA_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("other");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("other")],
    });
  });
});

describe("useHhpandaSearch local-first cache search", () => {
  it.each(["tien", "tiên", "TIEN"])(
    "returns cached matches for %s without invoking online search",
    async (query) => {
      vi.useRealTimers();
      setHhpandaGateEnabled(true);
      await seedShow(
        cachedShow({
          slug: "tien-nghich",
          title: "Tiên Nghịch",
          modified: "2026-10-04T17:09:34",
        }),
      );
      const view = renderSearch(query);
      await waitFor(() => {
        expect(view.result.current).toMatchObject({
          status: "success",
          items: [
            {
              slug: "tien-nghich",
              title: "Tiên Nghịch",
              modified: "2026-10-04T17:09:34",
            },
          ],
        });
      });
      await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 100);
      expect(mockedSearch).not.toHaveBeenCalled();
    },
  );

  it("falls back to online search after debounce when cached shows do not match", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "other", title: "Khác" }));
    mockedSearch.mockResolvedValue([show("online-hit", "Tien Online Hit")]);
    const view = renderSearch("tien");

    await waitFor(() => {
      expect(mockedSearch).toHaveBeenCalledWith("tien");
    });
    await waitFor(() => {
      expect(view.result.current).toMatchObject({
        status: "success",
        items: [show("online-hit", "Tien Online Hit")],
      });
    });
  });

  it("stays idle for an empty query even when cached shows would match", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" }));
    const view = renderSearch("   ");
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 100);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it("hides cached matches while the gate is off and serves them when it turns on", async () => {
    vi.useRealTimers();
    await seedShow(cachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" }));
    const view = renderSearch("tien");
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 50);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    expect(mockedSearch).not.toHaveBeenCalled();

    act(() => {
      setHhpandaGateEnabled(true);
    });
    await waitFor(() => {
      expect(view.result.current.items.map((s) => s.slug)).toEqual([
        "tien-nghich",
      ]);
    });
    expect(mockedSearch).not.toHaveBeenCalled();

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 50);
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it("does not read the cached shows table while the gate is off", async () => {
    vi.useRealTimers();
    await seedShow(cachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" }));
    const readSpy = vi.spyOn(hhpandaIndex, "listHhpandaShows");
    const view = renderSearch("tien");
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 50);
    expect(readSpy).not.toHaveBeenCalled();
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    readSpy.mockRestore();
  });

  it("updates local results when cached shows sync in during an active query", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    const view = renderSearch("zzz");
    await seedShow(cachedShow({ slug: "zzz-show", title: "ZZZ Show" }));
    await waitFor(() => {
      expect(view.result.current).toMatchObject({
        status: "success",
        items: [show("zzz-show", "ZZZ Show")],
      });
    });
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 100);
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it("stays idle without reading cache or online search outside HHPanda folders", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" }));
    mockedSearch.mockResolvedValue([show("online-hit", "Online Hit")]);
    const readSpy = vi.spyOn(hhpandaIndex, "listHhpandaShows");
    const view = renderSearch("tien", "root-folder-id");
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 100);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    expect(readSpy).not.toHaveBeenCalled();
    expect(mockedSearch).not.toHaveBeenCalled();
    readSpy.mockRestore();
  });

  it("serves cached shows inside a show folder and falls back online on a miss", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" }));
    mockedSearch.mockResolvedValue([show("online-hit", "Other Online Hit")]);
    const view = renderSearch("tien", hhpandaShowFolderId("tien-nghich"));
    await waitFor(() => {
      expect(view.result.current.items.map((s) => s.slug)).toEqual([
        "tien-nghich",
      ]);
    });
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 100);
    expect(mockedSearch).not.toHaveBeenCalled();

    view.rerender({
      query: "other",
      folder: hhpandaShowFolderId("tien-nghich"),
    });
    await waitFor(() => {
      expect(view.result.current).toMatchObject({
        status: "success",
        items: [show("online-hit", "Other Online Hit")],
      });
    });
    expect(mockedSearch).toHaveBeenCalledWith("other");
  });

  it("in global scope serves cached hits without online search and queries online once on a miss", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" }));
    mockedSearch.mockResolvedValue([show("miss-hit", "Miss Hit")]);
    const view = renderSearch("tien", "virtual-root", { global: true });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.slug)).toEqual([
        "tien-nghich",
      ]);
    });
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 100);
    expect(mockedSearch).not.toHaveBeenCalled();

    view.rerender({
      query: "miss",
      folder: "virtual-root",
      scope: { global: true },
    });
    await waitFor(() => {
      expect(mockedSearch).toHaveBeenCalledWith("miss");
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.slug)).toEqual([
        "miss-hit",
      ]);
    });
    expect(mockedSearch).toHaveBeenCalledTimes(1);
  });

  it("shows only the current query across local hits and online misses", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" }));
    const oldOnline = deferred<HhpandaShowSummary[]>();
    mockedSearch
      .mockImplementationOnce(() => oldOnline.promise)
      .mockResolvedValueOnce([show("zzz-online", "ZZZ Online")]);

    const view = renderSearch("alpha");
    await waitFor(() => {
      expect(mockedSearch).toHaveBeenNthCalledWith(1, "alpha");
    });

    // Switch to a local hit while alpha's request is still in flight.
    view.rerender({ query: "tien" });
    await waitFor(() => {
      expect(view.result.current.items.map((s) => s.slug)).toEqual([
        "tien-nghich",
      ]);
    });
    await act(async () => {
      oldOnline.resolve([show("alpha-online")]);
      await Promise.resolve();
    });
    expect(view.result.current.items.map((s) => s.slug)).toEqual([
      "tien-nghich",
    ]);
    await waitReal(HHPANDA_SEARCH_DEBOUNCE_MS + 100);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    // Switch from the local hit to a local miss: online runs for zzz only.
    view.rerender({ query: "zzz" });
    await waitFor(() => {
      expect(mockedSearch).toHaveBeenNthCalledWith(2, "zzz");
    });
    await waitFor(() => {
      expect(view.result.current).toMatchObject({
        status: "success",
        items: [show("zzz-online", "ZZZ Online")],
      });
    });
  });
});
