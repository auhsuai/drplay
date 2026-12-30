// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type TelegramTrackRow } from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";
import { classifyMediaKind } from "../utils/mediaKind";
import { buildTrackProxyStreamUrl } from "../lib/mpvProtocol/streamUrl";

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

  it("maps Telegram modifiedTime to the DriveItem/Track and sorts by it asc/desc", async () => {
    await db.telegramTracks.bulkPut([
      row(ACCOUNT_A, 1, {
        title: "Old",
        modifiedTime: "2024-01-01T00:00:00.000Z",
      }),
      row(ACCOUNT_A, 2, {
        title: "New",
        modifiedTime: "2025-06-01T00:00:00.000Z",
      }),
      row(ACCOUNT_A, 3, { title: "Undated" }),
    ]);

    const view = renderListing(ROOT_ID, "modifiedTime");
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const asc = view.result.current.items;
    expect(asc.map((item) => item.id)).toEqual([
      `${PEER_ID}:3`,
      `${PEER_ID}:1`,
      `${PEER_ID}:2`,
    ]);
    const old = asc.find((item) => item.id === `${PEER_ID}:1`);
    expect(old?.modifiedTime).toBe("2024-01-01T00:00:00.000Z");
    expect(old?.trackInfo?.modifiedTime).toBe("2024-01-01T00:00:00.000Z");
    expect(
      asc.find((item) => item.id === `${PEER_ID}:3`)?.modifiedTime,
    ).toBeUndefined();

    view.rerender({ id: ROOT_ID, sort: "modifiedTime desc" });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:2`,
        `${PEER_ID}:1`,
        `${PEER_ID}:3`,
      ]);
    });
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

  it("maps a Telegram video document track to a playable video item with /tg/ URL", async () => {
    await db.telegramTracks.put(
      row(ACCOUNT_A, 42, {
        title: "One Piece_0001_HD.mkv",
        performer: "",
        durationSecs: 0,
        fileName: "One Piece_0001_HD.mkv",
        fileSize: 310_000_000,
      }),
    );

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const item = view.result.current.items[0];
    expect(item).toMatchObject({
      id: `${PEER_ID}:42`,
      title: "One Piece_0001_HD.mkv",
      isFolder: false,
      size: 310_000_000,
      sourceKind: "telegram",
    });
    expect(item?.trackInfo).toMatchObject({
      id: `${PEER_ID}:42`,
      source: "telegram",
      originalName: "One Piece_0001_HD.mkv",
      size: 310_000_000,
    });
    const track = item?.trackInfo;
    expect(track).toBeDefined();
    if (track === undefined) throw new Error("expected trackInfo");
    expect(classifyMediaKind(track.originalName ?? track.title)).toBe(
      "video",
    );
    expect(buildTrackProxyStreamUrl(track, 45678, "cap-1")).toBe(
      "http://127.0.0.1:45678/stream/cap-1/tg/-1001/42?ext=mkv",
    );
    view.unmount();
  });

  it("renders topic subfolders for a forum root and hides deleted topics", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Forum Music",
            source: "telegram",
            telegramPeerId: PEER_ID,
            telegramForum: true,
          },
        ],
      });
    });
    await db.telegramTopics.bulkPut([
      {
        accountId: ACCOUNT_A,
        peerId: PEER_ID,
        topicId: 1,
        title: "General",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: false,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT_A,
        peerId: PEER_ID,
        topicId: 7,
        title: "NHAC TET",
        iconColor: 16766590,
        iconEmojiId: null,
        closed: true,
        hidden: false,
        deleted: false,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT_A,
        peerId: PEER_ID,
        topicId: 9,
        title: "Deleted topic",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: true,
        updatedAt: 1,
      },
    ]);
    await db.telegramTracks.bulkPut([
      row(ACCOUNT_A, 10, { topicId: 7, title: "Topic track" }),
    ]);

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });

    const items = view.result.current.items;
    expect(items.map((item) => item.id)).toEqual([
      telegramTopicFolderId(PEER_ID, 1),
      telegramTopicFolderId(PEER_ID, 7),
    ]);
    expect(items[0]).toMatchObject({
      id: telegramTopicFolderId(PEER_ID, 1),
      title: "General",
      isFolder: true,
      parentId: ROOT_ID,
      sourceKind: "telegram",
    });
    expect(items[1]).toMatchObject({
      id: telegramTopicFolderId(PEER_ID, 7),
      title: "NHAC TET",
      isFolder: true,
      parentId: ROOT_ID,
      sourceKind: "telegram",
    });
    expect(items.every((item) => item.trackInfo === undefined)).toBe(true);
    view.unmount();
  });

  it("lists only the opened topic's tracks when entering a topic folder", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Forum Music",
            source: "telegram",
            telegramPeerId: PEER_ID,
            telegramForum: true,
          },
        ],
      });
    });
    await db.telegramTopics.bulkPut([
      {
        accountId: ACCOUNT_A,
        peerId: PEER_ID,
        topicId: 7,
        title: "NHAC TET",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: false,
        updatedAt: 1,
      },
    ]);
    await db.telegramTracks.bulkPut([
      row(ACCOUNT_A, 1, { topicId: 1, title: "Other topic" }),
      row(ACCOUNT_A, 50, { topicId: 7, title: "Beta" }),
      row(ACCOUNT_A, 51, { topicId: 7, title: "Alpha" }),
      row(ACCOUNT_B, 52, { topicId: 7, title: "Other account" }),
    ]);

    const topicFolderId = telegramTopicFolderId(PEER_ID, 7);
    const view = renderListing(topicFolderId);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });

    const items = view.result.current.items;
    expect(items.map((item) => item.id)).toEqual([
      `${PEER_ID}:51`,
      `${PEER_ID}:50`,
    ]);
    expect(items[0]).toMatchObject({
      id: `${PEER_ID}:51`,
      title: "Alpha",
      isFolder: false,
      parentId: topicFolderId,
      sourceKind: "telegram",
    });
    expect(items[0]?.trackInfo).toMatchObject({
      id: `${PEER_ID}:51`,
      topicId: 7,
      parentId: topicFolderId,
      parentName: "NHAC TET",
      source: "telegram",
    });
    view.unmount();
  });

  it("updates a topic folder title/removal in place when the topic index is rescanned", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Forum Music",
            source: "telegram",
            telegramPeerId: PEER_ID,
            telegramForum: true,
          },
        ],
      });
    });
    await db.telegramTopics.put({
      accountId: ACCOUNT_A,
      peerId: PEER_ID,
      topicId: 7,
      title: "Old title",
      iconColor: null,
      iconEmojiId: null,
      closed: false,
      hidden: false,
      deleted: false,
      updatedAt: 1,
    });

    const view = renderListing(ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.title)).toEqual([
        "Old title",
      ]);
    });

    await act(async () => {
      await db.telegramTopics.put({
        accountId: ACCOUNT_A,
        peerId: PEER_ID,
        topicId: 7,
        title: "Renamed",
        iconColor: null,
        iconEmojiId: null,
        closed: true,
        hidden: false,
        deleted: false,
        updatedAt: 2,
      });
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.title)).toEqual([
        "Renamed",
      ]);
    });

    await act(async () => {
      await db.telegramTopics.put({
        accountId: ACCOUNT_A,
        peerId: PEER_ID,
        topicId: 7,
        title: "Renamed",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: true,
        updatedAt: 3,
      });
    });
    await waitFor(() => {
      expect(view.result.current.items).toEqual([]);
    });
    view.unmount();
  });

  it("keeps non-forum channels flat even when topic rows exist for the peer", async () => {
    await db.telegramTopics.put({
      accountId: ACCOUNT_A,
      peerId: PEER_ID,
      topicId: 7,
      title: "Stray topic",
      iconColor: null,
      iconEmojiId: null,
      closed: false,
      hidden: false,
      deleted: false,
      updatedAt: 1,
    });
    await db.telegramTracks.put(row(ACCOUNT_A, 1, { title: "Flat track" }));

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items.map((item) => item.id)).toEqual([
      `${PEER_ID}:1`,
    ]);
    expect(view.result.current.items[0]?.isFolder).toBe(false);
    view.unmount();
  });

  it("reactively adds tracks to an open topic folder as the index writes them", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Forum Music",
            source: "telegram",
            telegramPeerId: PEER_ID,
            telegramForum: true,
          },
        ],
      });
    });
    await db.telegramTopics.put({
      accountId: ACCOUNT_A,
      peerId: PEER_ID,
      topicId: 7,
      title: "NHAC TET",
      iconColor: null,
      iconEmojiId: null,
      closed: false,
      hidden: false,
      deleted: false,
      updatedAt: 1,
    });
    const view = renderListing(telegramTopicFolderId(PEER_ID, 7));
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items).toEqual([]);

    await act(async () => {
      await db.telegramTracks.put(
        row(ACCOUNT_A, 1, { topicId: 7, title: "First" }),
      );
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:1`,
      ]);
    });
    await act(async () => {
      await db.telegramTracks.put(
        row(ACCOUNT_A, 2, { topicId: 7, title: "Second" }),
      );
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:1`,
        `${PEER_ID}:2`,
      ]);
    });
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
