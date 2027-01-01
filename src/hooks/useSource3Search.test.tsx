// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { db, type Source3ShowRow } from "../db/db";
import { useAuthStore } from "../store/authStore";
import type { Source3ShowSummary } from "../utils/source3Api";
import { source3SearchShows } from "../utils/source3Api";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { writeSearchSources } from "../utils/searchSources";
import {
  SOURCE3_ROOT_ID,
  source3ServerFolderId,
  source3ShowFolderId,
} from "../utils/source3Root";
import { STP_ROOT_ID } from "../utils/sieutamphimRoot";
import {
  SOURCE3_SEARCH_DEBOUNCE_MS,
  useSource3Search,
} from "./useSource3Search";

vi.mock("../utils/source3Api", () => ({ source3SearchShows: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedSearch = vi.mocked(source3SearchShows);
const ACCOUNT = "me@example.com";
const SHOW_SLUG = "vs3_1234567890abcdef12345678";

function show(
  slug: string,
  title = slug,
  originTitle?: string,
): Source3ShowSummary {
  return {
    slug,
    title,
    ...(originTitle !== undefined ? { originTitle } : {}),
  };
}

function cachedShow(
  overrides: Partial<Source3ShowRow> & Pick<Source3ShowRow, "slug" | "title">,
): Source3ShowRow {
  const { slug, title, ...rest } = overrides;
  return {
    accountId: ACCOUNT,
    slug,
    title,
    updatedAt: 1,
    ...rest,
  };
}

async function seedShow(row: Source3ShowRow): Promise<void> {
  await db.source3Shows.put(row);
}

function waitReal(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderSearch(
  initialQuery: string,
  initialFolder: string = SOURCE3_ROOT_ID,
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
      folder = SOURCE3_ROOT_ID,
      scope,
    }: {
      query: string;
      folder?: string;
      scope?: { global?: boolean } | undefined;
    }) => useSource3Search(query, folder, scope),
    { initialProps },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockedSearch.mockResolvedValue([]);
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: ACCOUNT });
  await db.source3Shows.clear();
  vi.useFakeTimers();
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  await db.source3Shows.clear();
  useAuthStore.setState({ activeAccountId: null });
});

describe("useSource3Search", () => {
  it("stays idle while the gate is off", async () => {
    const view = renderSearch("dragon");
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it("debounces, trims, preserves server order and post-filters to title/originTitle", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([
      show("b", "Dragon Ball Z"),
      show("a", "Dragon Ball"),
      show("origin", "Other", "Dragon Quest"),
      show("desc", "Other Show"),
    ]);
    const view = renderSearch("  dragon  ");
    expect(view.result.current.status).toBe("loading");
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS - 1);
    expect(mockedSearch).not.toHaveBeenCalled();
    await advance(1);
    expect(mockedSearch).toHaveBeenCalledWith("dragon");
    expect(view.result.current.items.map((item) => item.slug)).toEqual([
      "b",
      "a",
      "origin",
    ]);
  });

  it("skips the global root scope when the Web source is off, but still searches its own tree", async () => {
    setHhpandaGateEnabled(true);
    writeSearchSources({ web: false, drive: true, telegram: false });
    mockedSearch.mockResolvedValue([show(SHOW_SLUG, "Dragon Rophim")]);
    const view = renderSearch("dragon", "virtual-root", { global: true });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).not.toHaveBeenCalled();

    view.rerender({
      query: "dragon",
      folder: source3ShowFolderId(SHOW_SLUG),
      scope: { global: false },
    });
    expect(view.result.current.status).toBe("loading");
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("dragon");
    expect(view.result.current).toMatchObject({
      status: "success",
      items: [show(SHOW_SLUG, "Dragon Rophim")],
    });
  });

  it("runs in global scope at the virtual root, stays idle in Drive and other web trees, and stays active in its own tree", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch.mockResolvedValue([show("dragon-global", "Dragon Global")]);
    const view = renderSearch("dragon", "virtual-root", { global: true });
    expect(view.result.current.status).toBe("loading");
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledWith("dragon");
    expect(view.result.current.items.map((item) => item.slug)).toEqual([
      "dragon-global",
    ]);

    view.rerender({
      query: "dragon",
      folder: "root-folder-id",
      scope: { global: false },
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    view.rerender({
      query: "dragon",
      folder: STP_ROOT_ID,
      scope: { global: false },
    });
    expect(view.result.current).toMatchObject({ status: "idle", items: [] });
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS * 2);
    expect(mockedSearch).toHaveBeenCalledTimes(1);

    view.rerender({
      query: "dragon",
      folder: source3ShowFolderId(SHOW_SLUG),
      scope: { global: false },
    });
    expect(view.result.current.status).toBe("loading");
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current.status).toBe("success");

    view.rerender({
      query: "dragon",
      folder: source3ServerFolderId(SHOW_SLUG, "kk:long-tieng"),
      scope: { global: false },
    });
    expect(view.result.current.status).toBe("success");
  });

  it("retries the online search after an error and recovers", async () => {
    setHhpandaGateEnabled(true);
    mockedSearch
      .mockRejectedValueOnce(new Error("search failed"))
      .mockResolvedValueOnce([show("retry-hit", "Dragon Retry")]);
    const view = renderSearch("dragon");
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS);
    expect(view.result.current.status).toBe("error");
    expect(view.result.current.retry).toBeTypeOf("function");
    act(() => {
      view.result.current.retry?.();
    });
    expect(view.result.current.status).toBe("loading");
    await advance(SOURCE3_SEARCH_DEBOUNCE_MS);
    expect(mockedSearch).toHaveBeenCalledTimes(2);
    expect(view.result.current.items.map((item) => item.slug)).toEqual([
      "retry-hit",
    ]);
  });

  it("in global scope serves cached hits without online search and queries online once on a miss", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(
      cachedShow({
        slug: SHOW_SLUG,
        title: "Dragon Ball",
        originTitle: "Dragon Ball Z",
      }),
    );
    mockedSearch.mockResolvedValue([show("miss-hit", "Miss Hit")]);
    const view = renderSearch("dragon", "virtual-root", { global: true });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.slug)).toEqual([
        SHOW_SLUG,
      ]);
    });
    await waitReal(SOURCE3_SEARCH_DEBOUNCE_MS + 100);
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

  it("matches local title/originTitle but never the slug", async () => {
    vi.useRealTimers();
    setHhpandaGateEnabled(true);
    await seedShow(
      cachedShow({
        slug: SHOW_SLUG,
        title: "Dragon Ball",
        originTitle: "Bola de Drac",
      }),
    );
    const view = renderSearch("bola", SOURCE3_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.slug)).toEqual([
        SHOW_SLUG,
      ]);
    });

    const slugQuery = SHOW_SLUG.slice(0, 8);
    view.rerender({ query: slugQuery, folder: SOURCE3_ROOT_ID });
    await waitFor(() => {
      expect(mockedSearch).toHaveBeenCalledWith(slugQuery);
    });
    await waitFor(() => {
      expect(view.result.current.status).toBe("success");
    });
    expect(view.result.current.items).toEqual([]);
  });
});
