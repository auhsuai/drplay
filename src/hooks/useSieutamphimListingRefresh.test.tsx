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
import {
  STP_ROOT_ID,
  stpShowFolderId,
} from "../utils/sieutamphimRoot";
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

  it("fetches shows for the root once, then honors the TTL on reopen", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("a", "A")]);
    const view = renderHook(() => useSieutamphimListingRefresh(STP_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith("sieutamphim_list_shows", {
      baseOverride: null,
    });
    expect(view.result.current.error).toBe(false);
    expect((await listStpShows(ACCOUNT)).map((row) => row.slug)).toEqual(["a"]);

    view.rerender();
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    view.unmount();

    const reopened = renderHook(() =>
      useSieutamphimListingRefresh(STP_ROOT_ID),
    );
    await waitFor(() => {
      expect(reopened.result.current.loading).toBe(false);
    });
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

  it("manual refresh bypasses the TTL and refreshes a show folder via fetch_show", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      slug: "show-a",
      title: "Show A",
      url: "/xem-phim/show-a/",
      episodes: [
        { ep: "1", label: "Tập 1", servers: ["hx"], hasHx: true, hasKp: false },
      ],
    });
    const view = renderHook(() =>
      useSieutamphimListingRefresh(stpShowFolderId("show-a")),
    );
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledWith("sieutamphim_fetch_show", {
      slugOrUrl: "show-a",
      baseOverride: null,
    });

    mockedInvoke.mockResolvedValueOnce({
      slug: "show-a",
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
    expect(await db.stpEpisodes.where("[accountId+showSlug]").equals([ACCOUNT, "show-a"]).toArray()).toHaveLength(1);
    view.unmount();
  });
});
