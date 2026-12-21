// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { db, type TelegramTrackRow } from "../db/db";
import { useDriveSearch } from "./useDriveSearch";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";
import { makeFile, settle } from "./useDriveSearch.testUtils";

// Phase A hook-state tests (I2): mode/sort state machine + root wiring.
// Inline search path (jsdom has no Worker) with the REAL engine over
// fake-indexeddb tables; debounce + rebuild settle inside act (350ms > 150ms
// debounce + rebuild).

describe("useDriveSearch unified mixed sources", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    await db.telegramTracks.clear();
    resetSearchWorkerState();
    act(() => {
      useAuthStore.setState({ activeAccountId: "me@x" });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    await db.telegramTracks.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("M10. maps mixed own Drive + shared + Telegram hits into playable items with source metadata", async () => {
    await db.files.bulkPut([
      {
        ...makeFile("own-1", "Song own.mp3", { parentId: "root" }),
        userEmail: "me@x",
      },
      {
        ...makeFile("shared-1", "Song shared.mp3", {
          parentId: "shared-root",
        }),
        userEmail: "me@x",
        resourceKey: "rk-shared",
      },
    ]);
    const tgRow: TelegramTrackRow = {
      accountId: "me@x",
      peerId: "-1001",
      messageId: 7,
      title: "Song telegram",
      performer: "TG Artist",
      durationSecs: 180,
      fileName: "song-tg.flac",
      fileSize: 2048,
      indexedAt: 1,
    };
    await db.telegramTracks.put(tgRow);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root", name: "My Drive" },
          { id: "shared-root", name: "Shared", source: "shared" },
          {
            id: "telegram--1001",
            name: "Channel",
            source: "telegram",
            telegramPeerId: "-1001",
          },
        ],
      });
    });
    const view = renderHook(() => useDriveSearch("root", "tok", "me@x"));
    await settle(view, "song");

    const items = view.result.current.globalSearchItems;
    expect(items.map((i) => i.id).sort()).toEqual(
      ["own-1", "shared-1", "-1001:7"].sort(),
    );
    const tg = items.find((i) => i.id === "-1001:7");
    expect(tg).toMatchObject({
      id: "-1001:7",
      title: "Song telegram",
      isFolder: false,
      sourceKind: "telegram",
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(tg?.trackInfo).toMatchObject({
      id: "-1001:7",
      title: "Song telegram",
      artist: "TG Artist",
      source: "telegram",
      originalName: "song-tg.flac",
      durationSecs: 180,
      parentId: "telegram--1001",
    });
    const shared = items.find((i) => i.id === "shared-1");
    expect(shared?.resourceKey).toBe("rk-shared");
    expect(shared?.trackInfo?.resourceKey).toBe("rk-shared");
    view.unmount();
  });

  it("M11. Telegram-only account with no Drive token searches its local Telegram index", async () => {
    act(() => {
      useAuthStore.setState({ activeAccountId: "telegram:42" });
      useDriveStore.setState({
        rootFolders: [
          {
            id: "telegram--1001",
            name: "Channel",
            source: "telegram",
            telegramPeerId: "-1001",
          },
        ],
      });
    });
    await db.telegramTracks.put({
      accountId: "telegram:42",
      peerId: "-1001",
      messageId: 10,
      title: "No Token Song",
      performer: "TG Singer",
      durationSecs: 90,
      fileName: "no-token.flac",
      fileSize: 4096,
      indexedAt: 1,
    });
    const view = renderHook(() =>
      useDriveSearch("telegram--1001", null, "telegram:42"),
    );
    await settle(view, "no token");

    const items = view.result.current.globalSearchItems;
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe("-1001:10");
    expect(items[0]?.sourceKind).toBe("telegram");
    expect(items[0]?.trackInfo).toMatchObject({
      id: "-1001:10",
      source: "telegram",
      originalName: "no-token.flac",
    });
    expect(view.result.current.searchLoading).toBe(false);
    view.unmount();
  });

  it("M12. searches forum topic tracks globally, keeps topicId additive metadata, and scopes folder search to the topic", async () => {
    act(() => {
      useAuthStore.setState({ activeAccountId: "telegram:42" });
      useDriveStore.setState({
        rootFolders: [
          {
            id: "telegram--1001",
            name: "Forum",
            source: "telegram",
            telegramPeerId: "-1001",
            telegramForum: true,
          },
        ],
      });
    });
    const baseRow: TelegramTrackRow = {
      accountId: "telegram:42",
      peerId: "-1001",
      messageId: 10,
      topicId: 7,
      title: "Tet song",
      performer: "TG Singer",
      durationSecs: 90,
      fileName: "tet-song.flac",
      fileSize: 4096,
      indexedAt: 1,
    };
    await db.telegramTracks.bulkPut([
      baseRow,
      {
        ...baseRow,
        messageId: 11,
        topicId: 1,
        title: "General song",
        fileName: "general-song.flac",
      },
    ]);

    // Global search from the root finds both topic tracks.
    const globalView = renderHook(() =>
      useDriveSearch("telegram--1001", null, "telegram:42"),
    );
    await settle(globalView, "song");
    const globalItems = globalView.result.current.globalSearchItems;
    expect(globalItems.map((item) => item.id).sort()).toEqual([
      "-1001:10",
      "-1001:11",
    ]);
    const tet = globalItems.find((item) => item.id === "-1001:10");
    expect(tet?.trackInfo).toMatchObject({
      id: "-1001:10",
      topicId: 7,
      source: "telegram",
      parentId: "telegram--1001",
    });
    globalView.unmount();

    // Folder/recursive search inside the topic folder only sees that topic's tracks.
    const topicView = renderHook(() =>
      useDriveSearch(telegramTopicFolderId("-1001", 7), null, "telegram:42"),
    );
    act(() => {
      topicView.result.current.setSearchMode("folder");
    });
    await settle(topicView, "song");
    expect(
      topicView.result.current.globalSearchItems.map((item) => item.id),
    ).toEqual(["-1001:10"]);
    act(() => {
      topicView.result.current.setSearchMode("recursive");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(
      topicView.result.current.globalSearchItems.map((item) => item.id),
    ).toEqual(["-1001:10"]);
    topicView.unmount();
  });
});
