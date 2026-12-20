// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { saveTelegramTopics } from "../utils/telegramIndex";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";

const fetched = vi.hoisted(() => ({ fetchAudioPage: vi.fn() }));

vi.mock("../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/telegram")>();
  return {
    ...actual,
    fetchTelegramAudioPage: fetched.fetchAudioPage,
  };
});

import { useTelegramRootScan } from "./useTelegramRootScan";
import { __resetTelegramTopicScanQueueForTests } from "../utils/telegramTopicScanQueue";

const DB_NAME = "DrPlayDriveDB";
const ROOT_ID = "telegram--1009";
const PEER_ID = "-1009";
const ACCOUNT = "telegram:42";

function setForumRoot(): void {
  act(() => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: ROOT_ID,
          name: "Forum",
          source: "telegram",
          telegramPeerId: PEER_ID,
          telegramForum: true,
        },
      ],
      isLoadingTracks: false,
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
}

function pageTrack(messageId: number, topicId: number | null) {
  return {
    peerId: PEER_ID,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 120,
    fileName: `song-${String(messageId)}.mp3`,
    fileSize: 1000,
    topicId,
    modifiedTime: "2025-01-01T00:00:00.000Z",
  };
}

describe("useTelegramRootScan with the real scanner and topics", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    fetched.fetchAudioPage.mockReset();
    __resetTelegramTopicScanQueueForTests();
    setForumRoot();
    await saveTelegramTopics(ACCOUNT, PEER_ID, [
      {
        id: 1,
        title: "General",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      },
      {
        id: 7,
        title: "NHAC TET",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      },
    ]);
  });

  afterEach(async () => {
    __resetTelegramTopicScanQueueForTests();
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("full-scans a new topic, incremental-scans it on reopen with its own minId, and never duplicates tracks", async () => {
    fetched.fetchAudioPage.mockImplementation(
      (
        _peerId: string,
        opts: {
          topicId?: number | null;
          offsetId?: number | null;
          minId?: number | null;
        },
      ) => {
        if (opts.topicId === 7) {
          if (opts.minId === 50) {
            return Promise.resolve({ tracks: [], nextOffsetId: null });
          }
          return Promise.resolve({
            tracks: [pageTrack(50, 7)],
            nextOffsetId: null,
          });
        }
        if (opts.topicId === 1) {
          if (opts.minId === 10) {
            return Promise.resolve({ tracks: [], nextOffsetId: null });
          }
          return Promise.resolve({
            tracks: [pageTrack(10, 1)],
            nextOffsetId: null,
          });
        }
        return Promise.resolve({ tracks: [], nextOffsetId: null });
      },
    );

    const first = renderHook(() =>
      useTelegramRootScan(telegramTopicFolderId(PEER_ID, 7)),
    );

    // The opened topic runs first, then the other topic is indexed in background.
    await waitFor(() => {
      expect(fetched.fetchAudioPage).toHaveBeenCalledTimes(2);
    });
    expect(fetched.fetchAudioPage.mock.calls[0]).toEqual([
      PEER_ID,
      { offsetId: null, minId: null, topicId: 7 },
    ]);
    expect(fetched.fetchAudioPage.mock.calls[1]).toEqual([
      PEER_ID,
      { offsetId: null, minId: null, topicId: 1 },
    ]);
    await waitFor(() => {
      expect(first.result.current.phase).toBe("done");
    });
    const topic7Rows = await db.telegramTracks
      .where("[accountId+peerId+topicId]")
      .equals([ACCOUNT, PEER_ID, 7])
      .toArray();
    expect(topic7Rows.map((row) => row.messageId)).toEqual([50]);
    const topic1Rows = await db.telegramTracks
      .where("[accountId+peerId+topicId]")
      .equals([ACCOUNT, PEER_ID, 1])
      .toArray();
    expect(topic1Rows.map((row) => row.messageId)).toEqual([10]);
    first.unmount();

    // Re-open topic 7: incremental from its own watermark, cheap, no duplicates.
    const second = renderHook(() =>
      useTelegramRootScan(telegramTopicFolderId(PEER_ID, 7)),
    );
    await waitFor(() => {
      expect(fetched.fetchAudioPage).toHaveBeenCalledTimes(4);
    });
    expect(fetched.fetchAudioPage.mock.calls[2]).toEqual([
      PEER_ID,
      { offsetId: null, minId: 50, topicId: 7 },
    ]);
    expect(fetched.fetchAudioPage.mock.calls[3]).toEqual([
      PEER_ID,
      { offsetId: null, minId: 10, topicId: 1 },
    ]);
    await waitFor(() => {
      expect(second.result.current.phase).toBe("done");
    });
    expect(await db.telegramTracks.count()).toBe(2);
    const scans7 = await db.telegramTopicScans.get([ACCOUNT, PEER_ID, 7]);
    expect(scans7).toMatchObject({
      initialComplete: true,
      highestMessageId: 50,
      nextOffsetId: null,
    });
    const scans1 = await db.telegramTopicScans.get([ACCOUNT, PEER_ID, 1]);
    expect(scans1).toMatchObject({
      initialComplete: true,
      highestMessageId: 10,
      nextOffsetId: null,
    });
    second.unmount();
  });
});
