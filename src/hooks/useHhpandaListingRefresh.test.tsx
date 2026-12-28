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
    url: `https://hhpanda.st/${slug}`,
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

  it("fetches shows for the root once, then honors the TTL on reopen", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("a", "A")]);
    const view = renderHook(() => useHhpandaListingRefresh(HHPANDA_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_list_shows");
    expect(view.result.current.error).toBe(false);
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "a",
    ]);

    view.rerender();
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    view.unmount();

    const reopened = renderHook(() =>
      useHhpandaListingRefresh(HHPANDA_ROOT_ID),
    );
    await waitFor(() => {
      expect(reopened.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    reopened.unmount();
  });

  it("shows an error but keeps cached rows, and retry refetches", async () => {
    setHhpandaGateEnabled(true);
    await db.hhpandaShows.put({
      accountId: ACCOUNT,
      slug: "kept",
      title: "Kept",
      url: "https://hhpanda.st/kept",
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
      url: "https://hhpanda.st/tien-nghich",
      postId: "59",
      episodes: [
        {
          postId: "59",
          ep: "tap-1",
          sv: 1,
          href: "https://hhpanda.st/watch-x/tap-1-sv1.html",
        },
      ],
    });
    const view = renderHook(() =>
      useHhpandaListingRefresh(hhpandaShowFolderId("tien-nghich")),
    );
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_fetch_show", {
      slugOrUrl: "tien-nghich",
    });
    expect(view.result.current.error).toBe(false);
    expect(await db.hhpandaEpisodes.count()).toBe(1);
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
