// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { useDriveListing } from "./useDriveListing";
import { useDriveNavigation } from "./useDriveNavigation";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import type { RootFolder } from "../utils/rootFolders";

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

const DB_NAME = "DrPlayDriveDB";
const ROOT_ID = "telegram--1009";
const PEER_ID = "-1009";
const ACCOUNT = "telegram:42";

function setRoot(
  rootFolders: RootFolder[],
  currentFolderId: string,
  folderHistory: Array<{ id: string; name: string }> = [],
): void {
  act(() => {
    useDriveStore.setState({
      rootFolders,
      currentFolderId,
      currentFolderName: "Forum Music",
      folderHistory,
      isLoadingTracks: false,
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
}

beforeEach(async () => {
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  await db.telegramTopics.bulkPut([
    {
      accountId: ACCOUNT,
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
  await db.telegramTracks.put({
    accountId: ACCOUNT,
    peerId: PEER_ID,
    messageId: 50,
    topicId: 7,
    title: "Tet song",
    performer: "Artist",
    durationSecs: 120,
    fileName: "tet.mp3",
    fileSize: 1000,
    indexedAt: 1,
  });
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  act(() => {
    useDriveStore.setState({
      rootFolders: [],
      currentFolderId: VIRTUAL_ROOT_ID,
      currentFolderName: "Root Folders",
      folderHistory: [],
    });
    useAuthStore.setState({ activeAccountId: null });
  });
});

describe("Telegram forum topic folder navigation", () => {
  it("opens a topic folder, lists its tracks, and Back returns to the topic list", async () => {
    const root: RootFolder = {
      id: ROOT_ID,
      name: "Forum Music",
      source: "telegram",
      telegramPeerId: PEER_ID,
      telegramForum: true,
    };
    setRoot([root], ROOT_ID);

    const view = renderHook(() => {
      const currentFolderId = useDriveStore((state) => state.currentFolderId);
      const currentFolderName = useDriveStore(
        (state) => state.currentFolderName,
      );
      const nav = useDriveNavigation();
      const listing = useDriveListing({
        currentFolderId,
        currentFolderName,
        sortOption: "name",
      });
      return { nav, listing };
    });

    await waitFor(() => {
      expect(view.result.current.listing.items).toHaveLength(1);
    });
    const folder = view.result.current.listing.items[0];
    expect(folder?.isFolder).toBe(true);
    expect(folder?.id).toBe(telegramTopicFolderId(PEER_ID, 7));
    expect(folder?.title).toBe("NHAC TET");

    act(() => {
      if (folder)
        view.result.current.nav.handleOpenFolder(
          folder.id,
          folder.title,
          folder.parentId,
        );
    });

    await waitFor(() => {
      expect(view.result.current.listing.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:50`,
      ]);
    });
    expect(useDriveStore.getState().currentFolderId).toBe(
      telegramTopicFolderId(PEER_ID, 7),
    );
    expect(useDriveStore.getState().currentFolderName).toBe("NHAC TET");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: ROOT_ID, name: "Forum Music" },
    ]);

    act(() => {
      view.result.current.nav.handleBack();
    });
    expect(useDriveStore.getState().currentFolderId).toBe(ROOT_ID);
    expect(useDriveStore.getState().currentFolderName).toBe("Forum Music");
    expect(useDriveStore.getState().folderHistory).toEqual([]);
    await waitFor(() => {
      expect(view.result.current.listing.items.map((item) => item.id)).toEqual([
        telegramTopicFolderId(PEER_ID, 7),
      ]);
    });
    view.unmount();
  });

  it("keeps the virtual root in multi-root history when entering/leaving a topic", async () => {
    const root: RootFolder = {
      id: ROOT_ID,
      name: "Forum Music",
      source: "telegram",
      telegramPeerId: PEER_ID,
      telegramForum: true,
    };
    const roots: RootFolder[] = [{ id: "google-root", name: "My Drive" }, root];
    setRoot(roots, ROOT_ID, [{ id: VIRTUAL_ROOT_ID, name: "Root Folders" }]);

    const view = renderHook(() => {
      const currentFolderId = useDriveStore((state) => state.currentFolderId);
      const currentFolderName = useDriveStore(
        (state) => state.currentFolderName,
      );
      const nav = useDriveNavigation();
      const listing = useDriveListing({
        currentFolderId,
        currentFolderName,
        sortOption: "name",
      });
      return { nav, listing };
    });
    await waitFor(() => {
      expect(view.result.current.listing.items).toHaveLength(1);
    });
    const topicItem = view.result.current.listing.items[0];
    act(() => {
      if (topicItem) {
        view.result.current.nav.handleOpenFolder(
          topicItem.id,
          topicItem.title,
          topicItem.parentId,
        );
      }
    });
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL_ROOT_ID, name: "Root Folders" },
      { id: ROOT_ID, name: "Forum Music" },
    ]);
    await waitFor(() => {
      expect(view.result.current.listing.items.map((item) => item.id)).toEqual([
        `${PEER_ID}:50`,
      ]);
    });
    act(() => {
      view.result.current.nav.handleBack();
    });
    expect(useDriveStore.getState().currentFolderId).toBe(ROOT_ID);
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL_ROOT_ID, name: "Root Folders" },
    ]);
    view.unmount();
  });
});
