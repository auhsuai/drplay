// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { captureError } from "../utils/errorLog";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { listStpShows } from "../utils/sieutamphimIndex";
import { STP_ROOT_ID, stpShowFolderId } from "../utils/sieutamphimRoot";
import { useSieutamphimListingRefresh } from "./useSieutamphimListingRefresh";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

function show(slug: string, title = slug) {
  return { slug, title, url: `/xem-phim/${slug}/` };
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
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

describe("useSieutamphimListingRefresh", () => {
  it("does nothing while the gate is off (no Tauri command)", () => {
    const view = renderHook(() => useSieutamphimListingRefresh(STP_ROOT_ID));
    expect(view.result.current.active).toBe(false);
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it("never enters loading when reopening a folder with a fresh cache", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "cached",
      title: "Cached",
      updatedAt: now,
    });
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: now,
      cursor: null,
      updatedAt: now,
    });
    let sawLoading = false;
    const view = renderHook(() => {
      const current = useSieutamphimListingRefresh(STP_ROOT_ID);
      if (current.loading) sawLoading = true;
      return current;
    });
    expect(view.result.current.active).toBe(true);
    expect(view.result.current.loading).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(sawLoading).toBe(false);
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it("fetches shows for the root once, then honors the TTL on reopen", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("a", "A")]);
    const view = renderHook(() => useSieutamphimListingRefresh(STP_ROOT_ID));
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    await waitFor(async () => {
      expect((await listStpShows(ACCOUNT)).map((row) => row.slug)).toEqual([
        "a",
      ]);
    });
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledWith("video_source_2_list_shows", {});
    expect(view.result.current.error).toBe(false);

    view.rerender();
    act(() => {});
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    view.unmount();

    const reopened = renderHook(() =>
      useSieutamphimListingRefresh(STP_ROOT_ID),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(reopened.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    reopened.unmount();
  });

  it("shows an error but keeps cached rows, and retry refetches", async () => {
    setHhpandaGateEnabled(true);
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "kept",
      title: "Kept",
      updatedAt: 1,
    });
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedInvoke.mockRejectedValueOnce(
      "list_failed [list_shows]: page=1 HTTP 500",
    );
    const view = renderHook(() => useSieutamphimListingRefresh(STP_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.error).toBe(true);
    });
    expect(view.result.current.loading).toBe(false);
    expect((await listStpShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "kept",
    ]);
    expect(mockedCaptureError).toHaveBeenCalled();

    mockedInvoke.mockResolvedValueOnce([show("fresh", "Fresh")]);
    act(() => {
      view.result.current.retry();
    });
    await waitFor(() => {
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.loading).toBe(false);
    });
    expect((await listStpShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "fresh",
    ]);
    view.unmount();
  });

  it("does not call fetch_show for an unopenable show and reports it clearly", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: showId,
      title: "Show B",
      unopenable: true,
      updatedAt: 1,
    });
    const view = renderHook(() =>
      useSieutamphimListingRefresh(stpShowFolderId(showId)),
    );
    await waitFor(() => {
      expect(view.result.current.unopenable).toBe(true);
    });
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(await db.stpShows.get([ACCOUNT, showId])).toMatchObject({
      title: "Show B",
      unopenable: true,
    });
    view.unmount();
  });

  it("recovers an unknown opaque show id once via list_shows then retries fetch_show", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    mockedInvoke.mockImplementation((command: string) => {
      if (command === "video_source_2_fetch_show") {
        if (
          mockedInvoke.mock.calls.filter(([name]) => name === command)
            .length === 1
        ) {
          return Promise.reject(
            new Error("invalid_input [show_id]: unknown show id"),
          );
        }
        return Promise.resolve({
          id: showId,
          title: "Show B",
          episodes: [
            {
              ep: "1",
              servers: ["hx"],
              hasHx: true,
              hasKp: false,
            },
          ],
        });
      }
      if (command === "video_source_2_list_shows") {
        return Promise.resolve([{ id: showId, title: "Show B" }]);
      }
      return Promise.reject(new Error(`unexpected ${command}`));
    });
    const view = renderHook(() =>
      useSieutamphimListingRefresh(stpShowFolderId(showId)),
    );
    await waitFor(async () => {
      expect(await db.stpShows.get([ACCOUNT, showId])).toMatchObject({
        title: "Show B",
      });
    });
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(view.result.current.openFailed).toBe(false);
    expect(mockedInvoke.mock.calls.map(([command]) => command)).toEqual([
      "video_source_2_fetch_show",
      "video_source_2_list_shows",
      "video_source_2_fetch_show",
    ]);
    view.unmount();
  });

  it("reports openFailed after a failed recovery retry without looping", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    mockedInvoke.mockImplementation((command: string) => {
      if (command === "video_source_2_fetch_show") {
        return Promise.reject(
          new Error("invalid_input [show_id]: unknown show id"),
        );
      }
      if (command === "video_source_2_list_shows") {
        return Promise.resolve([{ id: showId, title: "Show B" }]);
      }
      return Promise.reject(new Error(`unexpected ${command}`));
    });
    const view = renderHook(() =>
      useSieutamphimListingRefresh(stpShowFolderId(showId)),
    );
    await waitFor(() => {
      expect(view.result.current.error).toBe(true);
      expect(view.result.current.openFailed).toBe(true);
    });
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledTimes(3);
    view.unmount();
  });

  it("manual refresh bypasses the TTL and refreshes a show folder via fetch_show", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_aaaaaaaaaaaaaaaaaaaaaaaa";
    mockedInvoke.mockResolvedValue({
      slug: showId,
      title: "Show A",
      url: "/xem-phim/show-a/",
      episodes: [
        { ep: "1", label: "Tập 1", servers: ["hx"], hasHx: true, hasKp: false },
      ],
    });
    const view = renderHook(() =>
      useSieutamphimListingRefresh(stpShowFolderId(showId)),
    );
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    expect(mockedInvoke).toHaveBeenCalledWith("video_source_2_fetch_show", {
      showId,
    });

    mockedInvoke.mockResolvedValueOnce({
      slug: showId,
      title: "Show A",
      url: "/xem-phim/show-a/",
      episodes: [
        { ep: "2", label: "Tập 2", servers: ["hx"], hasHx: true, hasKp: false },
      ],
    });
    act(() => {
      view.result.current.refreshNow();
    });
    await waitFor(() => {
      expect(view.result.current.refreshing).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    expect(
      await db.stpEpisodes
        .where("[accountId+showSlug]")
        .equals([ACCOUNT, showId])
        .toArray(),
    ).toHaveLength(1);
    view.unmount();
  });
});
