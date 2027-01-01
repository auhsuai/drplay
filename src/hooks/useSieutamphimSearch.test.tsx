// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { db, type StpShowRow } from "../db/db";
import { useAuthStore } from "../store/authStore";
import type { StpShowSummary } from "../utils/sieutamphimApi";
import { sieutamphimSearchShows } from "../utils/sieutamphimApi";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { writeSearchSources } from "../utils/searchSources";
import * as stpIndex from "../utils/sieutamphimIndex";
import { STP_ROOT_ID, stpShowFolderId } from "../utils/sieutamphimRoot";
import { HHPANDA_ROOT_ID } from "../utils/hhpandaRoot";
import {
  STP_SEARCH_DEBOUNCE_MS,
  useSieutamphimSearch,
} from "./useSieutamphimSearch";

vi.mock("../utils/sieutamphimApi", () => ({ sieutamphimSearchShows: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedSearch = vi.mocked(sieutamphimSearchShows);
const ACCOUNT = "me@example.com";

function show(slug: string, title = slug): StpShowSummary {
  return { slug, title };
}

function cachedShow(
  overrides: Partial<StpShowRow> & Pick<StpShowRow, "slug" | "title">,
): StpShowRow {
  const { slug, title, ...rest } = overrides;
  return {
    accountId: ACCOUNT,
    slug,
    title,
    updatedAt: 1,
    ...rest,
  };
}

async function seedShow(row: StpShowRow): Promise<void> {
  await db.stpShows.put(row);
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
  initialFolder: string = STP_ROOT_ID,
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
      folder = STP_ROOT_ID,
      scope,
    }: {
      query: string;
      folder?: string;
      scope?: { global?: boolean } | undefined;
    }) => useSieutamphimSearch(query, folder, scope),
    { initialProps },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockedSearch.mockResolvedValue([]);
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: ACCOUNT });
  await db.stpShows.clear();
  vi.useFakeTimers();
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  await db.stpShows.clear();
  useAuthStore.setState({ activeAccountId: null });
});

describe("useSieutamphimSearch", () => {
  it("stays idle and never invokes while the gate is off", async () => {
    const view = renderSearch("conan");
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).not.toHaveBeenCalled();
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
  });

  it("debounces, trims the query and preserves server order", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([
      show("b", "Conan B"),
      show("a", "Conan A"),
    ]);
    const view = renderSearch("  conan  ");
    expect(view.result.current).toMatchObject({ status: "loading", items: [] });

    await advance(STP_SEARCH_DEBOUNCE_MS - 1);
    expect(mockedSearch).not.toHaveBeenCalled();
    expect(view.result.current.status).toBe("loading");

    await advance(1);
    expect(mockedSearch).toHaveBeenCalledTimes(1);
    expect(mockedSearch).toHaveBeenCalledWith("conan");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("b", "Conan B"), show("a", "Conan A")],
    });
  });

  it("ignores a late response from an older query and shows only the latest", async () => {
    setHhpandaGateEnabled(true);
    const first = deferred<StpShowSummary[]>();
    const second = deferred<StpShowSummary[]>();
    mockedSearch
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const view = renderSearch("alpha");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenNthCalledWith(1, "alpha");

    view.rerender({ query: "beta" });
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenNthCalledWith(2, "beta");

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
  });

  it("clears results for an empty or whitespace query without invoking", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a", "Conan A")]);
    const view = renderSearch("conan");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.items).toEqual([show("a", "Conan A")]);

    view.rerender({ query: "   " });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
  });

  it("clears results when the gate turns off and refetches when it turns on", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a", "Conan A")]);
    const view = renderSearch("conan");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.status).toBe("success");

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    act(() => {
      setHhpandaGateEnabled(true);
    });
    expect(view.result.current).toMatchObject({ status: "loading", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Conan A")],
    });
  });

  it("surfaces a command failure as an error state", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockRejectedValueOnce(new Error("search failed"));
    const view = renderSearch("conan");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(view.result.current).toMatchObject({ status: "error", items: [] });
  });

  it("drops an in-flight response after unmount without warnings", async () => {
    setHhpandaGateEnabled(true);
    const pending = deferred<StpShowSummary[]>();
    mockedSearch.mockReturnValue(pending.promise);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = renderSearch("conan");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.unmount();
    await act(async () => {
      pending.resolve([show("late")]);
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("clears shown results when leaving the STP folder and refetches on return", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("a", "Conan A")]);
    const view = renderSearch("conan");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Conan A")],
    });

    view.rerender({ query: "conan", folder: "root-folder-id" });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.rerender({ query: "conan", folder: STP_ROOT_ID });
    expect(view.result.current).toMatchObject({ status: "loading", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Conan A")],
    });
  });

  it("runs in global scope at the virtual root, stays idle in Drive and other web trees, and stays active in its own tree", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("conan-global", "Conan Global")]);
    const view = renderSearch("conan", "virtual-root", { global: true });
    expect(view.result.current.status).toBe("loading");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("conan");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("conan-global", "Conan Global")],
    });

    view.rerender({
      query: "conan",
      folder: "root-folder-id",
      scope: { global: false },
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    view.rerender({
      query: "conan",
      folder: HHPANDA_ROOT_ID,
      scope: { global: false },
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.rerender({
      query: "conan",
      folder: stpShowFolderId("conan"),
      scope: { global: false },
    });
    expect(view.result.current.status).toBe("loading");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current.status).toBe("success");
  });

  it("skips the global root scope when the Web source is off, but still searches its own tree", async () => {
    setHhpandaGateEnabled(true);
    writeSearchSources({ web: false, drive: true, telegram: false });
    mockedSearch.mockResolvedValue([show("a", "Conan A")]);
    const view = renderSearch("conan", "virtual-root", { global: true });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(STP_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).not.toHaveBeenCalled();

    view.rerender({
      query: "conan",
      folder: stpShowFolderId("conan-show"),
      scope: { global: false },
    });
    expect(view.result.current.status).toBe("loading");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("conan");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("a", "Conan A")],
    });
  });

  it("post-filters online results to title matches only", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([
      show("title-match", "Conan Match"),
      show("description-match", "Mo Ta Khac"),
    ]);
    const view = renderSearch("conan");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.items.map((item) => item.slug)).toEqual([
      "title-match",
    ]);
  });

  it("retries the online search after an error and recovers", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch
      .mockRejectedValueOnce(new Error("search failed"))
      .mockResolvedValueOnce([show("retry-hit", "Conan Retry")]);
    const view = renderSearch("conan");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.status).toBe("error");
    expect(view.result.current.retry).toBeTypeOf("function");
    act(() => {
      view.result.current.retry?.();
    });
    expect(view.result.current.status).toBe("loading");
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("retry-hit", "Conan Retry")],
    });
  });

  it("searches inside an STP show folder", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("other")]);
    const view = renderSearch("other", stpShowFolderId("conan"));
    await advance(STP_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("other");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show("other")],
    });
  });
});

describe("useSieutamphimSearch local-first cache search", () => {
  it.each(["tham tu", "Thám Tử", "THAM TU"])(
    "returns cached matches for %s without invoking online search",
    async (query) => {
      vi.useRealTimers();
      setHhpandaGateEnabled(true);
      await seedShow(
        cachedShow({
          slug: "tham-tu-lung-danh-conan-vietsub-phu-de",
          title: "Thám Tử Lừng Danh Conan [VietSub] Phụ Đề",
          lastmod: "2026-12-27T10:31:04Z",
          coverPath: "C:\\covers\\conan.webp",
        }),
      );
      const view = renderSearch(query);
      await waitFor(() => {
        expect(view.result.current).toMatchObject({
          status: "success",
          items: [
            {
              slug: "tham-tu-lung-danh-conan-vietsub-phu-de",
              title: "Thám Tử Lừng Danh Conan [VietSub] Phụ Đề",
              lastmod: "2026-12-27T10:31:04Z",
              coverPath: "C:\\covers\\conan.webp",
            },
          ],
        });
      });
      await waitReal(STP_SEARCH_DEBOUNCE_MS + 100);
      expect(mockedSearch).not.toHaveBeenCalled();
    },
  );

  it("falls back to online search after debounce when cached shows do not match", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "other", title: "Khác" }));
    mockedSearch.mockResolvedValue([show("online-hit", "Conan Online Hit")]);
    const view = renderSearch("conan");

    await waitFor(() => {
      expect(mockedSearch).toHaveBeenCalledWith("conan");
    });
    await waitFor(() => {
      expect(view.result.current).toMatchObject({
        status: "success",
        items: [show("online-hit", "Conan Online Hit")],
      });
    });
  });

  it("stays idle for an empty query even when cached shows would match", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "conan", title: "Conan" }));
    const view = renderSearch("   ");
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 100);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it("hides cached matches while the gate is off and serves them when it turns on", async () => {
    vi.useRealTimers();
    await seedShow(cachedShow({ slug: "conan", title: "Conan" }));
    const view = renderSearch("conan");
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 50);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    expect(mockedSearch).not.toHaveBeenCalled();

    act(() => {
      setHhpandaGateEnabled(true);
    });
    await waitFor(() => {
      expect(view.result.current.items.map((s) => s.slug)).toEqual(["conan"]);
    });
    expect(mockedSearch).not.toHaveBeenCalled();

    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 50);
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it("does not read the cached shows table while the gate is off", async () => {
    vi.useRealTimers();
    await seedShow(cachedShow({ slug: "conan", title: "Conan" }));
    const readSpy = vi.spyOn(stpIndex, "listStpShows");
    const view = renderSearch("conan");
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 50);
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
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 100);
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it("stays idle without reading cache or online search outside STP folders", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "conan", title: "Conan" }));
    mockedSearch.mockResolvedValue([show("online-hit", "Online Hit")]);
    const readSpy = vi.spyOn(stpIndex, "listStpShows");
    const view = renderSearch("conan", "root-folder-id");
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 100);
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    expect(readSpy).not.toHaveBeenCalled();
    expect(mockedSearch).not.toHaveBeenCalled();
    readSpy.mockRestore();
  });

  it("serves cached shows inside a show folder and falls back online on a miss", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(cachedShow({ slug: "conan", title: "Conan" }));
    mockedSearch.mockResolvedValue([show("online-hit", "Other Online Hit")]);
    const view = renderSearch("conan", stpShowFolderId("conan"));
    await waitFor(() => {
      expect(view.result.current.items.map((s) => s.slug)).toEqual(["conan"]);
    });
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 100);
    expect(mockedSearch).not.toHaveBeenCalled();

    view.rerender({
      query: "other",
      folder: stpShowFolderId("conan"),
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
    await seedShow(cachedShow({ slug: "conan", title: "Thám Tử Conan" }));
    mockedSearch.mockResolvedValue([show("miss-hit", "Miss Hit")]);
    const view = renderSearch("conan", "virtual-root", { global: true });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.slug)).toEqual([
        "conan",
      ]);
    });
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 100);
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
    await seedShow(cachedShow({ slug: "conan", title: "Conan" }));
    const oldOnline = deferred<StpShowSummary[]>();
    mockedSearch
      .mockImplementationOnce(() => oldOnline.promise)
      .mockResolvedValueOnce([show("zzz-online", "ZZZ Online")]);

    const view = renderSearch("alpha");
    await waitFor(() => {
      expect(mockedSearch).toHaveBeenNthCalledWith(1, "alpha");
    });

    view.rerender({ query: "conan" });
    await waitFor(() => {
      expect(view.result.current.items.map((s) => s.slug)).toEqual(["conan"]);
    });
    await act(async () => {
      oldOnline.resolve([show("alpha-online")]);
      await Promise.resolve();
    });
    expect(view.result.current.items.map((s) => s.slug)).toEqual(["conan"]);
    await waitReal(STP_SEARCH_DEBOUNCE_MS + 100);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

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
