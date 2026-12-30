// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { db, type StpEpisodeRow, type StpShowRow } from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { buildHhpandaRootFolder } from "../utils/hhpandaRoot";
import {
  buildStpRootFolder,
  STP_ROOT_ID,
  stpShowFolderId,
} from "../utils/sieutamphimRoot";
import { classifyMediaKind } from "../utils/mediaKind";
import { stpCoverUrl } from "../utils/sieutamphimCovers";
import { getStpShow } from "../utils/sieutamphimIndex";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

function showRow(
  slug: string,
  overrides: Partial<StpShowRow> = {},
): StpShowRow {
  return {
    accountId: ACCOUNT,
    slug,
    title: slug,
    url: `/xem-phim/${slug}/`,
    lastmod: "2026-12-01T00:00:00",
    updatedAt: 1,
    ...overrides,
  };
}

function episodeRow(
  ep: string,
  overrides: Partial<StpEpisodeRow> = {},
): StpEpisodeRow {
  return {
    accountId: ACCOUNT,
    showSlug: "show-a",
    ep,
    servers: ["hx"],
    hasHx: true,
    hasKp: false,
    updatedAt: 1,
    ...overrides,
  };
}

function renderListing(id: string, sort = "name") {
  return renderHook(
    ({ folderId, sortOption }: { folderId: string; sortOption: string }) =>
      useDriveListing({
        currentFolderId: folderId,
        currentFolderName: "Show A",
        sortOption,
      }),
    { initialProps: { folderId: id, sortOption: sort } },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  act(() => {
    useDriveStore.setState({
      rootFolders: [{ id: "root-A", name: "Root A" }],
      folderHistory: [],
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  act(() => {
    useDriveStore.setState({ rootFolders: [], folderHistory: [] });
    useAuthStore.setState({ activeAccountId: null });
  });
});

describe("useDriveListing sieutamphim virtual root", () => {
  it("shows HHPanda and SieuTamPhim roots together only while the gate is on", async () => {
    const view = renderListing(VIRTUAL_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        "root-A",
      ]);
    });

    act(() => {
      setHhpandaGateEnabled(true);
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id).sort()).toEqual(
        ["hhpanda", "root-A", "sieutamphim", "sports"].sort(),
      );
    });
    const stp = view.result.current.items.find(
      (item) => item.id === STP_ROOT_ID,
    );
    expect(stp).toMatchObject({
      title: "Siêu Tầm Phim",
      isFolder: true,
      sourceKind: "sieutamphim",
      parentId: VIRTUAL_ROOT_ID,
    });

    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        "root-A",
      ]);
    });
    view.unmount();
  });

  it("lists cached shows for the active account under the SieuTamPhim root", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildHhpandaRootFolder(),
          buildStpRootFolder(),
        ],
      });
    });
    await db.stpShows.bulkPut([
      showRow("show-b", { title: "Show B" }),
      showRow("show-a", { title: "Show A" }),
      showRow("other", { accountId: "other@example.com" }),
    ]);
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });

    const view = renderListing(STP_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    expect(items.map((item) => item.id)).toEqual([
      stpShowFolderId("show-a"),
      stpShowFolderId("show-b"),
    ]);
    expect(items[0]).toMatchObject({
      title: "Show A",
      isFolder: true,
      sourceKind: "sieutamphim",
      parentId: STP_ROOT_ID,
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(await db.files.count()).toBe(0);
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it("marks the root listing pending while the cache is empty and unsynced", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    const view = renderListing(STP_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(true);
    });
    expect(view.result.current.items).toEqual([]);
    view.unmount();
  });

  it("lists grouped episodes sorted naturally as video items with stp metadata", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    await db.stpShows.put(showRow("show-a", { title: "Show A" }));
    await db.stpEpisodes.bulkPut([
      episodeRow("10", { label: "Tập 10", servers: ["hx", "kp"], hasKp: true }),
      episodeRow("2", { servers: ["kp"], hasHx: false, hasKp: true }),
      episodeRow("1", { label: "Tập 1" }),
      episodeRow("1", {
        accountId: "other@example.com",
        showSlug: "show-a",
      }),
    ]);
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "show:show-a",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });

    const view = renderListing(stpShowFolderId("show-a"));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    expect(items.map((item) => item.id)).toEqual([
      "stp:show-a:1",
      "stp:show-a:2",
      "stp:show-a:10",
    ]);
    expect(items[0]).toMatchObject({
      title: "Tập 1",
      isFolder: false,
      mimeType: "video/mp4",
      sourceKind: "sieutamphim",
      parentId: stpShowFolderId("show-a"),
    });
    expect(items[1]?.trackInfo?.stp).toMatchObject({
      slug: "show-a",
      ep: "2",
      servers: ["kp"],
      hasHx: false,
      hasKp: true,
    });
    expect(
      classifyMediaKind(items[0]?.trackInfo?.originalName ?? ""),
    ).toBe("video");
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it("shows the new-episode count badge on root show rows", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    await db.stpShows.bulkPut([
      showRow("show-a", { title: "Show A" }),
      showRow("show-b", { title: "Show B" }),
    ]);
    await db.stpEpisodes.bulkPut([
      episodeRow("1", { showSlug: "show-a" }),
      episodeRow("2", { showSlug: "show-a", isNew: true }),
      episodeRow("3", { showSlug: "show-a", isNew: true }),
    ]);
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });

    const view = renderListing(STP_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    expect(
      items.find((item) => item.id === stpShowFolderId("show-a"))?.stpNewCount,
    ).toBe(2);
    expect(
      items.find((item) => item.id === stpShowFolderId("show-b"))?.stpNewCount,
    ).toBeUndefined();
    // Badge never changes the sorted order.
    expect(items.map((item) => item.id)).toEqual([
      stpShowFolderId("show-a"),
      stpShowFolderId("show-b"),
    ]);
    view.unmount();
  });

  it("clears new flags for the snapshot of episodes shown when opening a show folder", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    await db.stpShows.put(showRow("show-a"));
    await db.stpEpisodes.bulkPut([
      episodeRow("1"),
      episodeRow("2", { isNew: true }),
      episodeRow("3", { isNew: true }),
    ]);
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "show:show-a",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });

    const view = renderListing(stpShowFolderId("show-a"));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    await waitFor(async () => {
      const rows = await db.stpEpisodes
        .where("[accountId+showSlug]")
        .equals([ACCOUNT, "show-a"])
        .toArray();
      expect(rows.every((row) => row.isNew !== true)).toBe(true);
    });
    expect(view.result.current.items).toHaveLength(3);
    view.unmount();
  });

  it("keeps a new episode that arrives after the show folder was opened flagged", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    await db.stpShows.put(showRow("show-a"));
    await db.stpEpisodes.put(episodeRow("1"));
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "show:show-a",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });

    const view = renderListing(stpShowFolderId("show-a"));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });

    // An incremental update lands while the folder stays open.
    await db.stpEpisodes.put(episodeRow("2", { isNew: true }));
    await waitFor(() => {
      const item = view.result.current.items.find(
        (entry) => entry.id === "stp:show-a:2",
      );
      expect(item?.trackInfo?.stp?.isNew).toBe(true);
    });
    const row = await db.stpEpisodes.get([ACCOUNT, "show-a", "2"]);
    expect(row?.isNew).toBe(true);
    view.unmount();
  });

  it("hides stp folders and skips all stp reads when the gate is off", async () => {
    await db.stpShows.put(showRow("show-a"));
    await db.stpEpisodes.put(episodeRow("1"));
    const rootView = renderListing(STP_ROOT_ID);
    await waitFor(() => {
      expect(rootView.result.current.isListingPending).toBe(false);
    });
    expect(rootView.result.current.items).toEqual([]);
    rootView.unmount();

    const showView = renderListing(stpShowFolderId("show-a"));
    await waitFor(() => {
      expect(showView.result.current.isListingPending).toBe(false);
    });
    expect(showView.result.current.items).toEqual([]);
    expect(mockedInvoke).not.toHaveBeenCalled();
    showView.unmount();
  });

  it("shows local covers from coverPath and downloads missing covers on the root listing", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildStpRootFolder(),
        ],
      });
    });
    const cachedPath = "C:\\data\\stp-covers\\da-co.webp";
    const freshPath = "C:\\data\\stp-covers\\can-tai.webp";
    await db.stpShows.bulkPut([
      showRow("da-co", {
        title: "Da Co",
        poster: "/wp-content/themes/sieutamphim/assets/posters/da-co.webp",
        coverPath: cachedPath,
      }),
      showRow("can-tai", {
        title: "Can Tai",
        poster: "/wp-content/themes/sieutamphim/assets/posters/can-tai.webp",
      }),
      showRow("khong-anh", { title: "Khong Anh" }),
    ]);
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedInvoke.mockResolvedValue(freshPath);

    const view = renderListing(STP_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    await waitFor(() => {
      const items = view.result.current.items;
      expect(
        items.find((item) => item.id === stpShowFolderId("da-co"))
          ?.coverUrl,
      ).toBe(stpCoverUrl(cachedPath));
      expect(
        items.find((item) => item.id === stpShowFolderId("can-tai"))
          ?.coverUrl,
      ).toBe(stpCoverUrl(freshPath));
    });
    expect(
      view.result.current.items.find(
        (item) => item.id === stpShowFolderId("khong-anh"),
      )?.coverUrl,
    ).toBeUndefined();
    expect(mockedInvoke).toHaveBeenCalledWith("sieutamphim_cache_cover", {
      slug: "can-tai",
      poster: "/wp-content/themes/sieutamphim/assets/posters/can-tai.webp",
      baseOverride: null,
    });
    expect(
      mockedInvoke.mock.calls.filter(
        (call) =>
          (call[1] as { slug?: string } | undefined)?.slug === "da-co",
      ),
    ).toHaveLength(0);
    expect((await getStpShow(ACCOUNT, "can-tai"))?.coverPath).toBe(freshPath);
    view.unmount();
  });

  it("downloads a missing show cover while inside an STP show folder and never touches it when gate is off", async () => {
    const freshPath = "C:\\data\\stp-covers\\show-a.webp";
    await db.stpShows.put(
      showRow("show-a", {
        title: "Show A",
        poster: "/wp-content/themes/sieutamphim/assets/posters/show-a.webp",
      }),
    );
    await db.stpEpisodes.put(episodeRow("1"));
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: "show:show-a",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedInvoke.mockResolvedValue(freshPath);

    const gatedOff = renderListing(stpShowFolderId("show-a"));
    await waitFor(() => {
      expect(gatedOff.result.current.isListingPending).toBe(false);
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    gatedOff.unmount();

    act(() => {
      setHhpandaGateEnabled(true);
    });
    const view = renderListing(stpShowFolderId("show-a"));
    await waitFor(async () => {
      expect((await getStpShow(ACCOUNT, "show-a"))?.coverPath).toBe(freshPath);
    });
    expect(mockedInvoke).toHaveBeenCalledWith("sieutamphim_cache_cover", {
      slug: "show-a",
      poster: "/wp-content/themes/sieutamphim/assets/posters/show-a.webp",
      baseOverride: null,
    });
    view.unmount();
  });
});
