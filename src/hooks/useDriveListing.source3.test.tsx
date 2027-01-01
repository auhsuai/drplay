// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import {
  db,
  type Source3EpisodeRow,
  type Source3ServerRow,
  type Source3ShowRow,
} from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  SOURCE3_ROOT_ID,
  buildSource3RootFolder,
  source3EpisodeId,
  source3ServerFolderId,
  source3ShowFolderId,
} from "../utils/source3Root";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";
const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_A = "ve3_aaaaaaaaaaaaaaaaaaaaaaaa";
const EPISODE_B = "ve3_bbbbbbbbbbbbbbbbbbbbbbbb";

function showRow(overrides: Partial<Source3ShowRow> = {}): Source3ShowRow {
  return {
    accountId: ACCOUNT,
    slug: SHOW_ID,
    title: "Dragon Ball",
    updatedAt: 1,
    ...overrides,
  };
}

function serverRow(
  overrides: Partial<Source3ServerRow> = {},
): Source3ServerRow {
  return {
    accountId: ACCOUNT,
    showSlug: SHOW_ID,
    serverKey: "kk:vietsub",
    label: "KK - Vietsub",
    kind: "hls",
    episodeCount: 167,
    updatedAt: 1,
    ...overrides,
  };
}

function episodeRow(
  overrides: Partial<Source3EpisodeRow> = {},
): Source3EpisodeRow {
  return {
    accountId: ACCOUNT,
    showSlug: SHOW_ID,
    serverKey: "kk:vietsub",
    epKey: "1",
    label: "Tập 1",
    choices: [
      {
        id: EPISODE_A,
        serverKey: "kk:vietsub",
        serverLabel: "KK - Vietsub",
        kind: "hls",
        playable: true,
      },
    ],
    updatedAt: 1,
    ...overrides,
  };
}

function renderListing(id: string, sort = "name") {
  return renderHook(
    ({ folderId, sortOption }: { folderId: string; sortOption: string }) =>
      useDriveListing({
        currentFolderId: folderId,
        currentFolderName: "Folder",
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

describe("useDriveListing Video source 3", () => {
  it("injects the source3 root only while the gate is on", async () => {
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
        ["hhpanda", "root-A", "sieutamphim", "sports", "source3"].sort(),
      );
    });
    expect(
      view.result.current.items.find((item) => item.id === SOURCE3_ROOT_ID),
    ).toMatchObject({
      title: "Rophim",
      isFolder: true,
      sourceKind: "source3",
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

  it("lists cached shows, servers and playable episodes with synthetic IDs", async () => {
    setHhpandaGateEnabled(true);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          buildSource3RootFolder(),
        ],
      });
    });
    await db.source3Shows.bulkPut([
      showRow(),
      {
        accountId: ACCOUNT,
        slug: "vs3_ffffffffffffffffffffffff",
        title: "Z Show",
        updatedAt: 1,
      },
      {
        accountId: "other@example.com",
        slug: "vs3_eeeeeeeeeeeeeeeeeeeeeeee",
        title: "Other",
        updatedAt: 1,
      },
    ]);
    await db.source3Sync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });

    const rootView = renderListing(SOURCE3_ROOT_ID);
    await waitFor(() => {
      expect(rootView.result.current.isListingPending).toBe(false);
    });
    expect(rootView.result.current.items.map((item) => item.id)).toEqual([
      source3ShowFolderId(SHOW_ID),
      source3ShowFolderId("vs3_ffffffffffffffffffffffff"),
    ]);
    expect(rootView.result.current.items[0]).toMatchObject({
      title: "Dragon Ball",
      isFolder: true,
      sourceKind: "source3",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    rootView.unmount();

    await db.source3Servers.bulkPut([
      serverRow(),
      serverRow({
        serverKey: "kk:long-tieng",
        label: "KK - Lồng Tiếng",
        episodeCount: 98,
        updatedAt: 2,
      }),
    ]);
    await db.source3Sync.put({
      accountId: ACCOUNT,
      scope: `show:${SHOW_ID}`,
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    const showView = renderListing(source3ShowFolderId(SHOW_ID));
    await waitFor(() => {
      expect(showView.result.current.isListingPending).toBe(false);
    });
    expect(showView.result.current.items.map((item) => item.id)).toEqual([
      source3ServerFolderId(SHOW_ID, "kk:long-tieng"),
      source3ServerFolderId(SHOW_ID, "kk:vietsub"),
    ]);
    showView.unmount();

    await db.source3Episodes.bulkPut([
      episodeRow(),
      episodeRow({
        epKey: "2",
        label: "Tập 2",
        choices: [
          {
            id: EPISODE_B,
            serverKey: "kk:vietsub",
            serverLabel: "KK - Vietsub",
            kind: "hls",
            playable: true,
          },
        ],
      }),
    ]);
    const serverView = renderListing(
      source3ServerFolderId(SHOW_ID, "kk:vietsub"),
    );
    await waitFor(() => {
      expect(serverView.result.current.isListingPending).toBe(false);
    });
    expect(serverView.result.current.items.map((item) => item.id)).toEqual([
      source3EpisodeId(SHOW_ID, EPISODE_A),
      source3EpisodeId(SHOW_ID, EPISODE_B),
    ]);
    expect(serverView.result.current.items[0]).toMatchObject({
      title: "Tập 1",
      isFolder: false,
      mimeType: "video/mp4",
      sourceKind: "source3",
      trackInfo: {
        source: "source3",
        originalName: "Tập 1.mp4",
        showTitle: "Dragon Ball",
        source3: {
          showId: SHOW_ID,
          episodeId: EPISODE_A,
          epKey: "1",
          serverKey: "kk:vietsub",
          serverLabel: "KK - Vietsub",
        },
      },
    });
    expect(
      serverView.result.current.items[0]?.trackInfo?.sourceUnavailable,
    ).toBeUndefined();
    serverView.unmount();
  });

  it("hides all source3 rows while the gate is off", async () => {
    await db.source3Shows.put(showRow());
    const view = renderListing(SOURCE3_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items).toEqual([]);
    view.unmount();
  });
});
