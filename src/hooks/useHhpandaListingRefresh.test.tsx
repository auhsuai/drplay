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
import { HHPANDA_ROOT_ID, hhpandaShowFolderId } from "../utils/hhpandaRoot";
import { listHhpandaShows } from "../utils/hhpandaIndex";
import { useHhpandaListingRefresh } from "./useHhpandaListingRefresh";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

function show(slug: string, title = slug) {
  return {
    slug,
    title,
    modified: "2026-01-01T00:00:00",
  };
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

describe("useHhpandaListingRefresh", () => {
  it("does nothing while the gate is off (no Tauri command)", () => {
    const view = renderHook(() => useHhpandaListingRefresh(HHPANDA_ROOT_ID));
    expect(view.result.current.active).toBe(false);
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it("never enters loading when reopening a folder with a fresh cache", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    await db.hhpandaShows.put({
      accountId: ACCOUNT,
      slug: "cached",
      title: "Cached",
      updatedAt: now,
    });
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: now,
      cursor: null,
      updatedAt: now,
    });
    let sawLoading = false;
    const view = renderHook(() => {
      const current = useHhpandaListingRefresh(HHPANDA_ROOT_ID);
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

  it("reports loading only once a stale fetch actually starts", async () => {
    setHhpandaGateEnabled(true);
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    let resolveInvoke: (value: unknown) => void = () => {};
    mockedInvoke.mockReturnValue(
      new Promise((resolve) => {
        resolveInvoke = resolve;
      }),
    );
    const view = renderHook(() => useHhpandaListingRefresh(HHPANDA_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.loading).toBe(true);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    resolveInvoke([show("a")]);
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    view.unmount();
  });

  it("fetches shows for the root once, then honors the TTL on reopen", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("a", "A")]);
    const view = renderHook(() => useHhpandaListingRefresh(HHPANDA_ROOT_ID));
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledWith("video_source_1_list_shows");
    expect(view.result.current.error).toBe(false);
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "a",
    ]);

    view.rerender();
    act(() => {});
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    view.unmount();

    const reopened = renderHook(() =>
      useHhpandaListingRefresh(HHPANDA_ROOT_ID),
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
    await db.hhpandaShows.put({
      accountId: ACCOUNT,
      slug: "kept",
      title: "Kept",
      updatedAt: 1,
    });
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedInvoke.mockRejectedValueOnce(
      "list_failed [list_shows]: page=1 HTTP 500",
    );
    const view = renderHook(() => useHhpandaListingRefresh(HHPANDA_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.error).toBe(true);
    });
    expect(view.result.current.loading).toBe(false);
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "kept",
    ]);
    expect(mockedCaptureError).toHaveBeenCalled();

    mockedInvoke.mockResolvedValueOnce([show("fresh", "Fresh")]);
    act(() => {
      view.result.current.retry();
    });
    await waitFor(() => {
      expect(view.result.current.error).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "fresh",
    ]);
    view.unmount();
  });

  it("fetches show episodes when opening a show folder", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      episodes: [
        {
          id: "59",
          ep: "tap-1",
          sv: 1,
        },
      ],
    });
    const view = renderHook(() =>
      useHhpandaListingRefresh(hhpandaShowFolderId("tien-nghich")),
    );
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    await waitFor(async () => {
      expect(await db.hhpandaEpisodes.count()).toBe(1);
    });
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledWith("video_source_1_fetch_show", {
      showId: "tien-nghich",
    });
    expect(view.result.current.error).toBe(false);
    view.unmount();
  });

  it("dedupes concurrent mounts for the same target", async () => {
    setHhpandaGateEnabled(true);
    let resolveInvoke: (value: unknown) => void = () => {};
    mockedInvoke.mockReturnValue(
      new Promise((resolve) => {
        resolveInvoke = resolve;
      }),
    );
    const first = renderHook(() => useHhpandaListingRefresh(HHPANDA_ROOT_ID));
    const second = renderHook(() => useHhpandaListingRefresh(HHPANDA_ROOT_ID));
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    resolveInvoke([show("a")]);
    await waitFor(() => {
      expect(first.result.current.loading).toBe(false);
      expect(second.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    first.unmount();
    second.unmount();
  });
});
