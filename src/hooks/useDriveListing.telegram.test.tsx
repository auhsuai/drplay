// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type TelegramTrackRow } from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";

const DB_NAME = "DrPlayDriveDB";
const ROOT_ID = "telegram--1001";
const PEER_ID = "-1001";
const ACCOUNT_A = "telegram:42";
const ACCOUNT_B = "telegram:43";

function row(
  accountId: string,
  messageId: number,
  overrides: Partial<TelegramTrackRow> = {},
): TelegramTrackRow {
  return {
    accountId,
    peerId: PEER_ID,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 180,
    fileName: `song-${String(messageId)}.mp3`,
    fileSize: 2048,
    indexedAt: 1,
    ...overrides,
  };
}

function setAccount(accountId: string): void {
  act(() => {
    useAuthStore.setState({ activeAccountId: accountId });
  });
}

function renderListing(rootId = ROOT_ID, sortOption = "name") {
  return renderHook(
    ({ id, sort }: { id: string; sort: string }) =>
      useDriveListing({
        currentFolderId: id,
        currentFolderName: "Channel Music",
        sortOption: sort,
      }),
    { initialProps: { id: rootId, sort: sortOption } },
  );
}

describe("useDriveListing telegram roots", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Channel Music",
            source: "telegram",
            telegramPeerId: PEER_ID,
          },
        ],
      });
      useAuthStore.setState({ activeAccountId: ACCOUNT_A });
    });
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("lists cached Telegram tracks for the active account without touching Drive rows", async () => {
    await db.telegramTracks.bulkPut([
      row(ACCOUNT_A, 2, { title: "Alpha", performer: "Performer A" }),
      row(ACCOUNT_A, 1, { title: "Zeta", performer: "Performer Z" }),
      row(ACCOUNT_B, 3, { title: "Other Account" }),
    ]);

    const view = renderListing();

    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    expect(items.map((item) => item.id)).toEqual([
      `${PEER_ID}:2`,
      `${PEER_ID}:1`,
    ]);
    const first = items[0];
    expect(first).toMatchObject({
      id: `${PEER_ID}:2`,
      title: "Alpha",
      isFolder: false,
      sourceKind: "telegram",
      size: 2048,
      parentId: ROOT_ID,
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(first?.trackInfo).toMatchObject({
      id: `${PEER_ID}:2`,
      title: "Alpha",
      artist: "Performer A",
      streamUrl: "",
      source: "telegram",
      size: 2048,
      durationSecs: 180,
      originalName: "song-2.mp3",
      parentId: ROOT_ID,
      parentName: "Channel Music",
    });
    // Drive rows for the same owner/folder are irrelevant to a Telegram root.
    expect(await db.files.count()).toBe(0);
    view.unmount();
  });

  it("carries the Telegram root's public username onto each track", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Channel Music",
            source: "telegram",
            telegramPeerId: PEER_ID,
            telegramUsername: "music_ch",
          },
        ],
      });
    });
    await db.telegramTracks.put(row(ACCOUNT_A, 1, { title: "First" }));

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items[0]?.trackInfo?.telegramUsername).toBe(
      "music_ch",
    );
    view.unmount();
  });

  it("refreshes the listing as new tracks are written to the local index", async () => {
    await db.telegramTracks.put(row(ACCOUNT_A, 1, { title: "First" }));

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:1`,
      ]);
    });

    await act(async () => {
      await db.telegramTracks.put(row(ACCOUNT_A, 2, { title: "Second" }));
    });

    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:1`,
        `${PEER_ID}:2`,
      ]);
    });
    view.unmount();
  });

  it("re-scopes the cached tracks when the active account switches", async () => {
    await db.telegramTracks.bulkPut([
      row(ACCOUNT_A, 1, { title: "A track" }),
      row(ACCOUNT_B, 2, { title: "B track" }),
    ]);

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:1`,
      ]);
    });

    setAccount(ACCOUNT_B);
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:2`,
      ]);
    });
    view.unmount();
  });

  it("falls back to the file name (or message id) when Telegram metadata is empty", async () => {
    await db.telegramTracks.bulkPut([
      row(ACCOUNT_A, 1, { title: "", fileName: "fallback.mp3" }),
      row(ACCOUNT_A, 2, { title: "", fileName: "" }),
    ]);

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.items).toHaveLength(2);
    });
    const byId = new Map(
      view.result.current.items.map((item) => [item.id, item]),
    );
    expect(byId.get(`${PEER_ID}:1`)?.title).toBe("fallback");
    expect(byId.get(`${PEER_ID}:1`)?.trackInfo?.originalName).toBe(
      "fallback.mp3",
    );
    expect(byId.get(`${PEER_ID}:2`)?.title).toBe("#2");
    expect(byId.get(`${PEER_ID}:2`)?.trackInfo?.originalName).toBe("#2");
    view.unmount();
  });

  it("lists empty gracefully when a Telegram root is missing its peer id", async () => {
    await db.telegramTracks.put(row(ACCOUNT_A, 1));
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "corrupt-root", name: "Broken", source: "telegram" },
        ],
      });
    });

    const view = renderListing("corrupt-root");
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items).toEqual([]);
    view.unmount();
  });
});
