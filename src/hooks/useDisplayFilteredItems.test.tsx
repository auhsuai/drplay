// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type DriveFile, type TelegramTrackRow } from "../db/db";
import { metadataRowKey } from "../utils/metadata/cacheKeys";
import { useDriveExplorer } from "./useDriveExplorer";
import { useDriveStore } from "../store/driveStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { writeDisplayFilterQuery } from "../utils/displayFilter";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";
import type { Track } from "../types";

const ROOT_ID = "root";
const FOLDER_MIME = "application/vnd.google-apps.folder";

function makeFile(
  id: string,
  name: string,
  opts: { parentId?: string; isFolder?: boolean; isFlac?: boolean } = {},
): DriveFile {
  const isFolder = opts.isFolder ?? false;
  const isFlac = opts.isFlac ?? name.endsWith(".flac");
  return {
    id,
    name,
    mimeType: isFolder ? FOLDER_MIME : isFlac ? "audio/flac" : "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder,
    modifiedTime: "2025-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

function baseTrack(id: string, title = "Song"): Track {
  return { id, title, artist: "", streamUrl: "" };
}

async function seedLibrary(): Promise<void> {
  await db.files.bulkPut([
    makeFile("song.flac", "song.flac"),
    makeFile("song.mp3", "song.mp3"),
    makeFile("albumA", "albumA", { isFolder: true }),
    makeFile("albumB", "albumB", { parentId: "albumA", isFolder: true }),
    makeFile("deep.flac", "deep.flac", { parentId: "albumB" }),
    makeFile("noMatch", "noMatch", { isFolder: true }),
    makeFile("onlyMp3.mp3", "onlyMp3.mp3", { parentId: "noMatch" }),
    makeFile("unloaded", "unloaded", { isFolder: true }),
  ]);
  await db.metadataCache.put({
    key: metadataRowKey("song.flac"),
    entry: {
      version: 2,
      data: {
        title: "Real Song",
        artist: "Artist A",
        album: "Album A",
        year: 2021,
        duration: 200,
        durationEstimated: false,
        pictureData: null,
        pictureDataFull: null,
        v: 5,
      },
      ts: Date.now(),
    },
  });
  await db.playCounts.put({
    id: "song.flac",
    track: baseTrack("song.flac", "song"),
    count: 2,
    userEmail: "default",
  });
  await db.recentTracks.put({
    id: "song.flac",
    track: baseTrack("song.flac", "song"),
    userEmail: "default",
    createdAt: Date.now() - 60_000,
  });
}

function renderExplorer(folderId = ROOT_ID) {
  return renderHook(() =>
    useDriveExplorer(folderId, "My Drive", null, () => {}),
  );
}

function ids(view: ReturnType<typeof renderExplorer>): string[] {
  return view.result.current.filteredItems.map((item) => item.id);
}

beforeEach(async () => {
  localStorage.clear();
  await db.files.clear();
  await db.metadataCache.clear();
  await db.playCounts.clear();
  await db.recentTracks.clear();
  await db.telegramTracks.clear();
  await db.telegramTopics.clear();
  resetSearchWorkerState();
  act(() => {
    useDriveStore.setState({
      rootFolders: [{ id: ROOT_ID, name: "My Drive" }],
      myDriveScroll: null,
    });
  });
});

afterEach(async () => {
  await db.files.clear();
  await db.metadataCache.clear();
  await db.playCounts.clear();
  await db.recentTracks.clear();
  await db.telegramTracks.clear();
  await db.telegramTopics.clear();
  localStorage.clear();
  resetSearchWorkerState();
  act(() => {
    useDriveStore.setState({ rootFolders: [], myDriveScroll: null });
  });
});

describe("display filter applied to Drive browsing", () => {
  it("is inactive with an empty filter and hides non-matching files live while keeping ancestor folders", async () => {
    await seedLibrary();
    const view = renderExplorer();
    await waitFor(() => {
      expect(ids(view)).toHaveLength(5);
    });
    expect(ids(view)).toContain("song.mp3");

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      const visible = ids(view);
      expect(visible).toContain("song.flac");
      expect(visible).not.toContain("song.mp3");
      // ancestor folder of deep.flac stays; loaded folder with no match hides
      expect(visible).toContain("albumA");
      expect(visible).not.toContain("noMatch");
      // unloaded folder is kept conservatively
      expect(visible).toContain("unloaded");
    });

    act(() => {
      writeDisplayFilterQuery("");
    });
    await waitFor(() => {
      expect(ids(view)).toHaveLength(5);
    });
  });

  it("applies metadata and history fields from the local Dexie cache", async () => {
    await seedLibrary();
    const view = renderExplorer();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBeGreaterThan(0);
    });

    act(() => {
      writeDisplayFilterQuery("artist:Artist");
    });
    await waitFor(() => {
      expect(ids(view)).toContain("song.flac");
      expect(ids(view)).not.toContain("song.mp3");
      expect(ids(view)).not.toContain("albumA");
    });

    act(() => {
      writeDisplayFilterQuery("plays:>=2");
    });
    await waitFor(() => {
      expect(ids(view)).toContain("song.flac");
      expect(ids(view)).not.toContain("deep.flac");
    });

    act(() => {
      writeDisplayFilterQuery("watched:true");
    });
    await waitFor(() => {
      expect(ids(view)).toContain("song.flac");
      expect(ids(view)).not.toContain("song.mp3");
    });
  });

  it("persists across a remount and keeps the session search query separate", async () => {
    await seedLibrary();
    writeDisplayFilterQuery("type:flac");
    const first = renderExplorer();
    await waitFor(() => {
      expect(ids(first)).toContain("song.flac");
      expect(ids(first)).not.toContain("song.mp3");
    });
    act(() => {
      first.result.current.setSearchQuery("song");
    });
    await waitFor(() => {
      expect(first.result.current.searchQuery).toBe("song");
    });
    first.unmount();

    const second = renderExplorer();
    await waitFor(() => {
      expect(ids(second)).toContain("song.flac");
      expect(ids(second)).not.toContain("song.mp3");
    });
    expect(second.result.current.searchQuery).toBe("");
  });

  it("combines the session search filter with the persistent display filter on search results", async () => {
    await seedLibrary();
    writeDisplayFilterQuery("type:flac");
    const view = renderExplorer();
    await waitFor(() => {
      expect(ids(view)).toContain("song.flac");
    });
    act(() => {
      view.result.current.setSearchQuery("song");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await waitFor(() => {
      const visible = ids(view);
      expect(visible).toContain("song.flac");
      expect(visible).not.toContain("song.mp3");
    });
  });

  it("ignores invalid display conditions while still applying valid ones", async () => {
    await seedLibrary();
    writeDisplayFilterQuery("bogus:1 type:flac");
    const view = renderExplorer();
    await waitFor(() => {
      expect(ids(view)).toContain("song.flac");
      expect(ids(view)).not.toContain("song.mp3");
    });
  });

  it("never applies free-text tokens stored in the display filter", async () => {
    await seedLibrary();
    writeDisplayFilterQuery("song");
    const view = renderExplorer();
    await waitFor(() => {
      expect(ids(view)).toHaveLength(5);
    });
    expect(ids(view)).toContain("song.mp3");

    // A mixed legacy value still applies only its valid structured condition.
    act(() => {
      writeDisplayFilterQuery("type:flac song");
    });
    await waitFor(() => {
      const visible = ids(view);
      expect(visible).toContain("song.flac");
      expect(visible).not.toContain("song.mp3");
    });
  });
});

describe("display filter applied to Telegram browsing", () => {
  const PEER = "-1001";
  const TG_ROOT = `telegram-${PEER}`;

  function telegramRow(
    messageId: number,
    fileName: string,
    opts: { topicId?: number } = {},
  ): TelegramTrackRow {
    return {
      accountId: "default",
      peerId: PEER,
      messageId,
      title: `Track ${String(messageId)}`,
      performer: "",
      durationSecs: 60,
      fileName,
      fileSize: 100,
      indexedAt: 1,
      ...(opts.topicId !== undefined ? { topicId: opts.topicId } : {}),
    };
  }

  it("filters Telegram tracks and forum topics live", async () => {
    await db.telegramTracks.bulkPut([
      telegramRow(1, "good.flac", { topicId: 1 }),
      telegramRow(2, "bad.mp3", { topicId: 2 }),
    ]);
    await db.telegramTopics.bulkPut([
      {
        accountId: "default",
        peerId: PEER,
        topicId: 1,
        title: "Topic 1",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: false,
        updatedAt: 1,
      },
      {
        accountId: "default",
        peerId: PEER,
        topicId: 2,
        title: "Topic 2",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
        deleted: false,
        updatedAt: 1,
      },
    ]);
    expect(telegramTopicFolderId(PEER, 1)).toContain("telegram-topic:");
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: TG_ROOT,
            name: "TG Channel",
            source: "telegram",
            telegramPeerId: PEER,
            telegramForum: true,
          },
        ],
        myDriveScroll: null,
      });
    });
    writeDisplayFilterQuery("type:flac");
    const view = renderExplorer(TG_ROOT);
    await waitFor(() => {
      const visible = ids(view);
      expect(visible).toContain(telegramTopicFolderId(PEER, 1));
      expect(visible).not.toContain(telegramTopicFolderId(PEER, 2));
    });
  });

  it("filters flat Telegram track listings live", async () => {
    await db.telegramTracks.bulkPut([
      telegramRow(1, "good.flac"),
      telegramRow(2, "bad.mp3"),
    ]);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: TG_ROOT,
            name: "TG Channel",
            source: "telegram",
            telegramPeerId: PEER,
          },
        ],
        myDriveScroll: null,
      });
    });
    writeDisplayFilterQuery("type:flac");
    const view = renderExplorer(TG_ROOT);
    await waitFor(() => {
      const visible = ids(view);
      expect(visible).toHaveLength(1);
      expect(visible[0]).toBe(`${PEER}:1`);
    });
  });
});
