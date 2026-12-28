// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { STP_ROOT_ID, stpShowFolderId } from "../utils/sieutamphimRoot";
import {
  STP_UPDATES_SCOPE,
  listStpShowEpisodes,
  listStpShows,
} from "../utils/sieutamphimIndex";
import { useSieutamphimListingRefresh } from "./useSieutamphimListingRefresh";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

function show(slug: string, lastmod = "2026-12-28T11:18:42+00:00") {
  return {
    slug,
    title: slug,
    url: `/xem-phim/${slug}/`,
    lastmod,
  };
}

function detail(ep: string) {
  return {
    slug: "show-a",
    title: "Show A",
    url: "/xem-phim/show-a/",
    poster: "/posters/show-a.webp",
    episodes: [
      {
        ep,
        label: `Tập ${ep}`,
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
      },
    ],
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  await Dexie.delete(DB_NAME);
  act(() => {
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  act(() => {
    useAuthStore.setState({ activeAccountId: null });
  });
});

describe("useSieutamphimListingRefresh manual refresh", () => {
  it("force-refreshes the root show list and runs the incremental update", async () => {
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: STP_UPDATES_SCOPE,
      cursor: "2026-12-27T00:00:00+00:00",
      lastSyncedAt: Date.now(),
      updatedAt: 1,
    });
    let releaseList: (value: unknown) => void = () => {};
    let listCalls = 0;
    mockedInvoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "sieutamphim_list_shows") {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve([show("a")]);
        return new Promise((resolve) => {
          releaseList = resolve;
        });
      }
      if (command === "sieutamphim_fetch_updates") {
        expect(args).toEqual({
          modifiedAfter: "2026-12-27T00:00:00+00:00",
          baseOverride: null,
        });
        return Promise.resolve({
          shows: [],
          latestModified: "2026-12-28T11:18:42+00:00",
        });
      }
      return Promise.reject(new Error(`unexpected command ${command}`));
    });

    const view = renderHook(() => useSieutamphimListingRefresh(STP_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(listCalls).toBe(1);

    act(() => {
      view.result.current.refreshNow();
    });
    await waitFor(() => {
      expect(view.result.current.refreshing).toBe(true);
    });

    act(() => {
      releaseList([show("a"), show("b")]);
    });
    await waitFor(() => {
      expect(view.result.current.refreshing).toBe(false);
    });
    expect(view.result.current.error).toBe(false);
    expect(listCalls).toBe(2);
    expect(
      (await listStpShows(ACCOUNT)).map((row) => row.slug).sort(),
    ).toEqual(["a", "b"]);
    expect(
      mockedInvoke.mock.calls.some(
        ([cmd]) => cmd === "sieutamphim_fetch_updates",
      ),
    ).toBe(true);
    view.unmount();
  });

  it("keeps cached shows and reports an error when a manual root refresh fails", async () => {
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "kept",
      title: "Kept",
      url: "/xem-phim/kept/",
      updatedAt: 1,
    });
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedInvoke.mockRejectedValue(new Error("list_failed: HTTP 500"));

    const view = renderHook(() => useSieutamphimListingRefresh(STP_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.error).toBe(true);
    });

    act(() => {
      view.result.current.refreshNow();
    });
    await waitFor(() => {
      expect(view.result.current.refreshing).toBe(false);
    });
    expect(view.result.current.error).toBe(true);
    expect((await listStpShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "kept",
    ]);
    // List failed, so the incremental step was skipped.
    expect(
      mockedInvoke.mock.calls.some(
        ([cmd]) => cmd === "sieutamphim_fetch_updates",
      ),
    ).toBe(false);
    view.unmount();
  });

  it("force refetches a show folder ignoring the TTL and keeps old episodes on failure", async () => {
    let showCalls = 0;
    let releaseSecond: (value: unknown) => void = () => {};
    mockedInvoke.mockImplementation((command: string) => {
      if (command !== "sieutamphim_fetch_show") {
        return Promise.reject(new Error(`unexpected command ${command}`));
      }
      showCalls += 1;
      if (showCalls === 1) return Promise.resolve(detail("1"));
      if (showCalls === 2) {
        return new Promise((resolve) => {
          releaseSecond = resolve;
        });
      }
      return Promise.reject(new Error("show_fetch_failed: HTTP 500"));
    });

    const view = renderHook(() =>
      useSieutamphimListingRefresh(stpShowFolderId("show-a")),
    );
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(showCalls).toBe(1);

    act(() => {
      view.result.current.refreshNow();
    });
    await waitFor(() => {
      expect(view.result.current.refreshing).toBe(true);
    });
    act(() => {
      releaseSecond(detail("2"));
    });
    await waitFor(() => {
      expect(view.result.current.refreshing).toBe(false);
    });
    expect(showCalls).toBe(2);
    expect(
      (await listStpShowEpisodes(ACCOUNT, "show-a")).map((row) => row.ep),
    ).toEqual(["2"]);

    act(() => {
      view.result.current.refreshNow();
    });
    await waitFor(() => {
      expect(view.result.current.error).toBe(true);
    });
    expect(view.result.current.refreshing).toBe(false);
    expect(showCalls).toBe(3);
    expect(
      (await listStpShowEpisodes(ACCOUNT, "show-a")).map((row) => row.ep),
    ).toEqual(["2"]);
    view.unmount();
  });
});
