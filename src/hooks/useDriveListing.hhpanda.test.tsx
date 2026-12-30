// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { db, type HhpandaEpisodeRow, type HhpandaShowRow } from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  buildHhpandaRootFolder,
  hhpandaEpisodeId,
  hhpandaShowFolderId,
  HHPANDA_ROOT_ID,
} from "../utils/hhpandaRoot";
import { buildHhpandaCoverUrl } from "../utils/hhpandaCovers";
import { classifyMediaKind } from "../utils/mediaKind";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

function showRow(
  slug: string,
  overrides: Partial<HhpandaShowRow> = {},
): HhpandaShowRow {
  return {
    accountId: ACCOUNT,
    slug,
    title: slug,
    url: `https://hhpanda.st/${slug}`,
    modified: "2026-01-01T00:00:00",
    updatedAt: 1,
    ...overrides,
  };
}

function episodeRow(
  ep: string,
  sv: 1 | 2,
  overrides: Partial<HhpandaEpisodeRow> = {},
): HhpandaEpisodeRow {
  return {
    accountId: ACCOUNT,
    showSlug: "tien-nghich",
    ep,
    sv,
    postId: sv === 1 ? "59" : "60",
    href: `https://hhpanda.st/watch-tien-nghich/${ep}-sv${String(sv)}.html`,
    label: `Tập ${ep.replace("tap-", "")}`,
    updatedAt: 1,
    ...overrides,
  };
}

async function seedSync(accountId: string, scope: string): Promise<void> {
  await db.hhpandaSync.put({
    accountId,
    scope,
    lastSyncedAt: 1,
    cursor: null,
    updatedAt: 1,
  });
}

function renderListing(id: string, sort = "name") {
  return renderHook(
    ({ folderId, sortOption }: { folderId: string; sortOption: string }) =>
      useDriveListing({
        currentFolderId: folderId,
        currentFolderName: "Tiên Nghịch",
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

describe("useDriveListing hhpanda virtual root", () => {
  it("shows the HHPanda root on the virtual root only while the gate is on", async () => {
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
    const hhpanda = view.result.current.items.find(
      (item) => item.id === HHPANDA_ROOT_ID,
    );
    expect(hhpanda).toMatchObject({
      title: "HHPanda",
      isFolder: true,
      sourceKind: "hhpanda",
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

  it("lists cached shows for the active account under the HHPanda root", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildHhpandaRootFolder(),
        ],
      });
    });
    await db.hhpandaShows.bulkPut([
      showRow("tien-nghich", { title: "Tiên Nghịch" }),
      showRow("dau-pha", { title: "Đấu Phá" }),
      showRow("other-account", { accountId: "other@example.com" }),
    ]);
    await seedSync(ACCOUNT, "shows");

    const view = renderListing(HHPANDA_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    expect(items.map((item) => item.id)).toEqual([
      hhpandaShowFolderId("dau-pha"),
      hhpandaShowFolderId("tien-nghich"),
    ]);
    expect(items[0]).toMatchObject({
      title: "Đấu Phá",
      isFolder: true,
      sourceKind: "hhpanda",
      parentId: HHPANDA_ROOT_ID,
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(await db.files.count()).toBe(0);
    view.unmount();
  });

  it("lists grouped episodes sorted naturally in a show folder as video items", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildHhpandaRootFolder(),
        ],
      });
    });
    await db.hhpandaShows.put(showRow("tien-nghich", { title: "Tiên Nghịch" }));
    await db.hhpandaEpisodes.bulkPut([
      episodeRow("tap-10", 1),
      episodeRow("tap-2", 1),
      episodeRow("tap-173", 2, { postId: "60" }),
      episodeRow("tap-173", 1, { postId: "59" }),
      episodeRow("tap-1-6", 1, { label: undefined }),
    ]);
    await seedSync(ACCOUNT, "show:tien-nghich");

    const view = renderListing(hhpandaShowFolderId("tien-nghich"));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    expect(items.map((item) => item.id)).toEqual([
      hhpandaEpisodeId("tien-nghich", "tap-1-6"),
      hhpandaEpisodeId("tien-nghich", "tap-2"),
      hhpandaEpisodeId("tien-nghich", "tap-10"),
      hhpandaEpisodeId("tien-nghich", "tap-173"),
    ]);
    const ep173 = items.find(
      (item) => item.id === hhpandaEpisodeId("tien-nghich", "tap-173"),
    );
    expect(ep173).toMatchObject({
      title: "Tập 173",
      isFolder: false,
      mimeType: "video/mp4",
      sourceKind: "hhpanda",
      parentId: hhpandaShowFolderId("tien-nghich"),
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(ep173?.trackInfo).toMatchObject({
      id: hhpandaEpisodeId("tien-nghich", "tap-173"),
      title: "Tập 173",
      artist: "Vietsub • Thuyết Minh",
      streamUrl: "",
      source: "hhpanda",
      originalName: "Tập 173.mp4",
      mimeType: "video/mp4",
      parentId: hhpandaShowFolderId("tien-nghich"),
      parentName: "Tiên Nghịch",
    });
    expect(classifyMediaKind(ep173?.trackInfo?.originalName ?? "")).toBe(
      "video",
    );
    expect(
      ep173?.trackInfo?.hhpanda?.sources.map((source) => source.sv),
    ).toEqual([1, 2]);
    view.unmount();
  });

  it("shows the new-episode count badge on root show rows", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildHhpandaRootFolder(),
        ],
      });
    });
    await db.hhpandaShows.bulkPut([
      showRow("tien-nghich", { title: "Tiên Nghịch" }),
      showRow("dau-pha", { title: "Đấu Phá" }),
    ]);
    await db.hhpandaEpisodes.bulkPut([
      episodeRow("tap-173", 1, { isNew: true }),
      // Two new audio sources of the same ep count as one new episode.
      episodeRow("tap-174", 1, { isNew: true }),
      episodeRow("tap-174", 2, { postId: "60", isNew: true }),
      episodeRow("tap-175", 1),
    ]);
    await seedSync(ACCOUNT, "shows");

    const view = renderListing(HHPANDA_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    const tien = items.find(
      (item) => item.id === hhpandaShowFolderId("tien-nghich"),
    );
    const dau = items.find(
      (item) => item.id === hhpandaShowFolderId("dau-pha"),
    );
    expect(tien?.hhpandaNewCount).toBe(2);
    expect(dau?.hhpandaNewCount).toBeUndefined();
    // Badge never changes the sorted order.
    expect(items.map((item) => item.id)).toEqual([
      hhpandaShowFolderId("dau-pha"),
      hhpandaShowFolderId("tien-nghich"),
    ]);
    view.unmount();
  });

  it("clears new flags for the snapshot of episodes shown when opening a show folder", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    await db.hhpandaShows.put(showRow("tien-nghich", { title: "Tiên Nghịch" }));
    await db.hhpandaEpisodes.bulkPut([
      episodeRow("tap-1", 1),
      episodeRow("tap-2", 1, { isNew: true }),
      episodeRow("tap-3", 1, { isNew: true }),
    ]);
    await seedSync(ACCOUNT, "show:tien-nghich");

    const view = renderListing(hhpandaShowFolderId("tien-nghich"));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    await waitFor(async () => {
      const rows = await db.hhpandaEpisodes
        .where("[accountId+showSlug]")
        .equals([ACCOUNT, "tien-nghich"])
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
    await db.hhpandaShows.put(showRow("tien-nghich", { title: "Tiên Nghịch" }));
    await db.hhpandaEpisodes.put(episodeRow("tap-1", 1));
    await seedSync(ACCOUNT, "show:tien-nghich");

    const view = renderListing(hhpandaShowFolderId("tien-nghich"));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });

    // An incremental update lands while the folder stays open.
    await db.hhpandaEpisodes.put(episodeRow("tap-2", 1, { isNew: true }));
    await waitFor(() => {
      const item = view.result.current.items.find(
        (entry) => entry.id === hhpandaEpisodeId("tien-nghich", "tap-2"),
      );
      expect(item?.trackInfo?.hhpanda?.isNew).toBe(true);
    });
    const row = await db.hhpandaEpisodes.get([
      ACCOUNT,
      "tien-nghich",
      "tap-2",
      1,
    ]);
    expect(row?.isNew).toBe(true);
    view.unmount();
  });

  it("hides cached episodes and skips them while the gate is off", async () => {
    await db.hhpandaShows.put(showRow("tien-nghich"));
    await db.hhpandaEpisodes.put(episodeRow("tap-1", 1));
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildHhpandaRootFolder(),
        ],
      });
    });

    const view = renderListing(hhpandaShowFolderId("tien-nghich"));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items).toEqual([]);
    view.unmount();
  });

  it("shows local covers from coverPath and downloads missing covers on the root listing", async () => {
    act(() => {
      setHhpandaGateEnabled(true);
    });
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildHhpandaRootFolder(),
        ],
      });
    });
    const cachedPath = "C:\\data\\hhpanda-covers\\dau-pha.jpg";
    const freshPath = "C:\\data\\hhpanda-covers\\tien-nghich.jpg";
    await db.hhpandaShows.bulkPut([
      showRow("dau-pha", {
        title: "Dau Pha",
        thumbnail: "https://hhpanda.st/wp-content/uploads/dau-pha.jpg",
        coverPath: cachedPath,
      }),
      showRow("tien-nghich", {
        title: "Tien Nghich",
        thumbnail: "https://hhpanda.st/wp-content/uploads/tien-nghich.jpg",
      }),
    ]);
    await seedSync(ACCOUNT, "shows");
    mockedInvoke.mockResolvedValue(freshPath);

    const view = renderListing(HHPANDA_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    await waitFor(() => {
      const items = view.result.current.items;
      expect(
        items.find((item) => item.id === hhpandaShowFolderId("dau-pha"))
          ?.coverUrl,
      ).toBe(buildHhpandaCoverUrl(cachedPath));
      expect(
        items.find((item) => item.id === hhpandaShowFolderId("tien-nghich"))
          ?.coverUrl,
      ).toBe(buildHhpandaCoverUrl(freshPath));
    });
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_cache_cover", {
      slug: "tien-nghich",
      url: "https://hhpanda.st/wp-content/uploads/tien-nghich.jpg",
    });
    // Already-cached shows never re-invoke the command.
    expect(
      mockedInvoke.mock.calls.filter(
        (call) =>
          (call[1] as { slug?: string } | undefined)?.slug === "dau-pha",
      ),
    ).toHaveLength(0);
    view.unmount();
  });
});
