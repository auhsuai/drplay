// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { db, type DriveFile, type TelegramTrackRow } from "../db/db";
import { useDriveSearch } from "./useDriveSearch";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { USER_EMAIL_KEY } from "../utils/storageKeys";
import { resetSearchWorkerState } from "../search/search.worker";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";

// Phase A hook-state tests (I2): mode/sort state machine + root wiring.
// Inline search path (jsdom has no Worker) with the REAL engine over
// fake-indexeddb tables; debounce + rebuild settle inside act (350ms > 150ms
// debounce + rebuild).

const ROOT_ID = "root";
const FOLDER_A = "folder-A";
const FOLDER_MIME = "application/vnd.google-apps.folder";

function makeFile(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    mimeType?: string;
    parentId?: string;
    size?: number;
    modifiedTime?: string;
  } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: opts.mimeType ?? "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    size: opts.size,
    modifiedTime: opts.modifiedTime ?? "2024-01-01T00:00:00.000Z",
    userEmail: "default",
  };
}

async function settle(
  view: {
    result: {
      current: {
        searchQuery: string;
        setSearchQuery: (v: string) => void;
      };
    };
  },
  query: string,
) {
  act(() => {
    view.result.current.setSearchQuery(query);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 350));
  });
}

describe("useDriveSearch phase A (mode/sort/roots)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: FOLDER_A, name: "Root A" }],
      });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
    });
  });

  it("H1. defaults: mode global, sort relevance desc; empty query -> []", () => {
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    expect(view.result.current.searchMode).toBe("global");
    expect(view.result.current.searchSort).toEqual({
      field: "relevance",
      dir: "desc",
    });
    expect(view.result.current.globalSearchItems).toEqual([]);
    view.unmount();
  });

  it("H2. rootFolders flow from the store into the query context", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Root A", { isFolder: true, mimeType: FOLDER_MIME }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
      makeFile("far", "Song far.mp3", { parentId: "unrelated" }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    const ids = view.result.current.globalSearchItems.map((i) => i.id);
    expect(ids).toContain("a1");
    expect(ids).not.toContain("far");
    view.unmount();
  });

  it("H3. empty rootFolders -> globalSearchItems stays [] (fail closed)", async () => {
    await db.files.bulkPut([makeFile("a1", "Song inside.mp3")]);
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
    });
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    expect(view.result.current.globalSearchItems).toEqual([]);
    view.unmount();
  });

  it("H4. recursive mode at a folder: subtree only, folder itself excluded", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Root A", { isFolder: true, mimeType: FOLDER_MIME }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
      makeFile("sub", "Sub folder", {
        isFolder: true,
        mimeType: FOLDER_MIME,
        parentId: FOLDER_A,
      }),
      makeFile("sub1", "Song deep.mp3", { parentId: "sub" }),
      makeFile("outside", "Song outside.mp3", { parentId: "root-elsewhere" }),
    ]);
    const view = renderHook(() => useDriveSearch(FOLDER_A));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchMode("recursive");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    const ids = view.result.current.globalSearchItems.map((i) => i.id);
    expect(ids).toContain("a1");
    expect(ids).toContain("sub1");
    // Current folder itself is a container, not a hit.
    expect(ids).not.toContain(FOLDER_A);
    expect(ids).not.toContain("outside");
    view.unmount();
  });

  it("H5. recursive at VIRTUAL_ROOT behaves like global (all roots scope)", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Root A", { isFolder: true, mimeType: FOLDER_MIME }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch("__drplay_virtual_root__"));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchMode("recursive");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(view.result.current.globalSearchItems.map((i) => i.id)).toContain(
      "a1",
    );
    view.unmount();
  });

  it("H6. clearing the query KEEPS mode AND sort (reset only via user clicks); re-type reapplies both", async () => {
    // User feedback (2026-10-31, final): clear query (X or delete-all) only
    // clears the RESULTS — mode AND sort both survive; re-typing applies the
    // same mode + sort immediately. Neither resets on clear; both change ONLY
    // through explicit user clicks (icon toggle / header columns).
    await db.files.bulkPut([
      makeFile("a1", "Song.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchMode("recursive");
      view.result.current.setSearchSort({ field: "name", dir: "desc" });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(view.result.current.searchMode).toBe("recursive");
    expect(view.result.current.searchSort).toEqual({
      field: "name",
      dir: "desc",
    });

    // Non-empty query change: mode + sort KEPT.
    await settle(view, "song one");
    expect(view.result.current.searchMode).toBe("recursive");
    expect(view.result.current.searchSort).toEqual({
      field: "name",
      dir: "desc",
    });

    // Clear: mode AND sort KEPT (no reset at all).
    await settle(view, "");
    expect(view.result.current.searchMode).toBe("recursive");
    expect(view.result.current.searchSort).toEqual({
      field: "name",
      dir: "desc",
    });

    // Re-type: mode + sort STILL applied (the user-visible contract).
    await settle(view, "song");
    expect(view.result.current.searchMode).toBe("recursive");
    expect(view.result.current.searchSort).toEqual({
      field: "name",
      dir: "desc",
    });
    view.unmount();
  });

  it("H7. sort name asc orders files by name with folders first", async () => {
    // Folder name must match the query "song" too, so it can appear among
    // the hits and prove folders-first within name-asc ordering.
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Song folder A", {
        isFolder: true,
        mimeType: FOLDER_MIME,
      }),
      makeFile("b", "song b.mp3", { parentId: FOLDER_A }),
      makeFile("c", "song c.mp3", { parentId: FOLDER_A }),
      makeFile("a", "song a.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchSort({ field: "name", dir: "asc" });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    const items = view.result.current.globalSearchItems;
    expect(items[0]?.id).toBe(FOLDER_A); // "Song folder A" — folder first
    expect(items.slice(1).map((i) => i.id)).toEqual(["a", "b", "c"]);
    view.unmount();
  });

  it("H8. mapping contract kept: folders carry no trackInfo; files carry parentName", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Song folder A", {
        isFolder: true,
        mimeType: FOLDER_MIME,
      }),
      makeFile("a1", "Song.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    const items = view.result.current.globalSearchItems;
    const folder = items.find((i) => i.id === FOLDER_A);
    const file = items.find((i) => i.id === "a1");
    expect(folder).toBeDefined();
    expect(folder?.trackInfo).toBeUndefined();
    expect(folder?.parentId).toBe(ROOT_ID);
    expect(file?.trackInfo?.parentName).toBe("drive.search_result");
    expect(file?.trackInfo?.originalName).toBe("Song.mp3");
    view.unmount();
  });

  it("H8b. a search hit's Track carries the row's modifiedTime (chapter-cache version)", async () => {
    // Same reason as the listing path: the search hit already holds the Drive
    // row's modifiedTime, so the Track it maps must not drop it — otherwise a
    // file opened from search misses the version-based cache invalidation.
    await db.files.bulkPut([
      makeFile("a1", "Song.mp3", {
        parentId: FOLDER_A,
        size: 4096,
        modifiedTime: "2026-05-01T00:00:00.000Z",
      }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    const file = view.result.current.globalSearchItems.find(
      (i) => i.id === "a1",
    );
    expect(file?.trackInfo?.modifiedTime).toBe("2026-05-01T00:00:00.000Z");
    expect(file?.trackInfo?.size).toBe(4096);
    view.unmount();
  });

  it("H9. recursive WITHOUT a folder id is fail-closed: [] and no throw (contract comment)", async () => {
    // Contract: recursive needs a REAL folder. Only VIRTUAL_ROOT means "all
    // configured roots"; a missing folder is a lost-context bug, never a
    // silent widening of the search.
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Root A", { isFolder: true, mimeType: FOLDER_MIME }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch(undefined));
    await settle(view, "song");
    expect(() => {
      act(() => {
        view.result.current.setSearchMode("recursive");
      });
    }).not.toThrow();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(view.result.current.searchMode).toBe("recursive");
    expect(view.result.current.globalSearchItems).toEqual([]);
    view.unmount();
  });

  it("H11. searchStatus walks idle -> pending -> success (S-03)", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Root A", { isFolder: true, mimeType: FOLDER_MIME }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    expect(view.result.current.searchStatus).toBe("idle");

    act(() => {
      view.result.current.setSearchQuery("song");
    });
    // Debounce (150ms) has not elapsed: the request is in flight, which must
    // be distinguishable from a settled zero-hit answer.
    expect(view.result.current.searchStatus).toBe("pending");
    expect(view.result.current.globalSearchItems).toEqual([]);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(view.result.current.searchStatus).toBe("success");
    view.unmount();
  });

  it("H12. an uncapped search passes the truncation signal through as false (S-05)", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Root A", { isFolder: true, mimeType: FOLDER_MIME }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
      makeFile("a2", "Song other.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    expect(view.result.current.globalSearchItems).toHaveLength(2);
    expect(view.result.current.searchTruncated).toBe(false);
    expect(view.result.current.searchTotalMatches).toBe(2);
    view.unmount();
  });

  it("H10. an ACTIVE query refreshes on its own when the store changes", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Root A", { isFolder: true, mimeType: FOLDER_MIME }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
      "a1",
    ]);

    // A write while results are on screen must refresh them (no retyping).
    await db.files.put(makeFile("a2", "Song new.mp3", { parentId: FOLDER_A }));
    // Two windows: the 300ms trailing coalescer, then the 150ms dispatch
    // debounce created by the re-render it triggers.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(
      view.result.current.globalSearchItems.map((i) => i.id).sort(),
    ).toEqual(["a1", "a2"]);
    view.unmount();
  });

  it("H13. folder mode returns ONLY the direct children of the open folder", async () => {
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Song folder A", {
        isFolder: true,
        mimeType: FOLDER_MIME,
      }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
      makeFile("sub", "Song sub", {
        isFolder: true,
        mimeType: FOLDER_MIME,
        parentId: FOLDER_A,
      }),
      makeFile("sub1", "Song deep.mp3", { parentId: "sub" }),
    ]);
    const view = renderHook(() => useDriveSearch(FOLDER_A));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchMode("folder");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(view.result.current.searchMode).toBe("folder");
    const ids = view.result.current.globalSearchItems.map((i) => i.id).sort();
    // Direct children of FOLDER_A only: the file plus the sub-folder whose
    // name matches. The grandchild and the open folder itself never surface.
    expect(ids).toEqual(["a1", "sub"]);
    view.unmount();
  });

  it("H14. folder mode at VIRTUAL_ROOT matches the configured roots only", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: FOLDER_A, name: "Song Root A" },
          { id: "folder-C", name: "Song Root C" },
        ],
      });
    });
    await db.files.bulkPut([
      makeFile(FOLDER_A, "Song Root A", {
        isFolder: true,
        mimeType: FOLDER_MIME,
      }),
      makeFile("folder-C", "Song Root C", {
        isFolder: true,
        mimeType: FOLDER_MIME,
      }),
      makeFile("a1", "Song inside.mp3", { parentId: FOLDER_A }),
    ]);
    const view = renderHook(() => useDriveSearch("__drplay_virtual_root__"));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchMode("folder");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(
      view.result.current.globalSearchItems.map((i) => i.id).sort(),
    ).toEqual(["folder-A", "folder-C"]);
    view.unmount();
  });
});

describe("useDriveSearch pin ordering (integration)", () => {
  const PIN_EMAIL = "pins-search@example.com";

  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    await db.pins.clear();
    resetSearchWorkerState();
    localStorage.setItem(USER_EMAIL_KEY, PIN_EMAIL);
    act(() => {
      useAuthStore.setState({
        userProfile: { name: PIN_EMAIL, email: PIN_EMAIL, picture: "" },
      });
      useDriveStore.setState({
        rootFolders: [{ id: FOLDER_A, name: "Root A" }],
      });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    await db.pins.clear();
    localStorage.clear();
    act(() => {
      useAuthStore.setState({ userProfile: null });
      useDriveStore.setState({ rootFolders: [] });
    });
  });

  it("shows a pinned search hit first and reverts when it is unpinned", async () => {
    const ownedFile = (
      id: string,
      name: string,
      opts: { parentId?: string } = {},
    ): DriveFile => ({
      ...makeFile(id, name, opts),
      userEmail: PIN_EMAIL,
    });
    await db.files.bulkPut([
      ownedFile("song-a", "song a.mp3", { parentId: FOLDER_A }),
      ownedFile("song-b", "song b.mp3", { parentId: FOLDER_A }),
      ownedFile("song-c", "song c.mp3", { parentId: FOLDER_A }),
    ]);
    await db.pins.put({
      id: "song-c",
      userEmail: PIN_EMAIL,
      createdAt: 1,
      updatedAt: 1,
    });

    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchSort({ field: "name", dir: "asc" });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    await waitFor(() => {
      expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
        "song-c",
        "song-a",
        "song-b",
      ]);
    });

    await act(async () => {
      await db.pins.delete([PIN_EMAIL, "song-c"]);
    });
    await waitFor(() => {
      expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
        "song-a",
        "song-b",
        "song-c",
      ]);
    });
    view.unmount();
  });
});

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
