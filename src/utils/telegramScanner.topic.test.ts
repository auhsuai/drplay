import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import {
  listTelegramTopicTracks,
  saveTelegramTopicScanState,
  saveTelegramTracks,
  getTelegramTopicScanState,
  getTelegramScanState,
} from "./telegramIndex";
import type { TelegramAudioPage, TelegramAudioTrack } from "./telegram";
import {
  scanTelegramChannel,
  type TelegramScanProgress,
} from "./telegramScanner";

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "telegram:42";
const PEER = "-1009";

function track(
  messageId: number,
  overrides: Partial<TelegramAudioTrack> = {},
): TelegramAudioTrack {
  return {
    peerId: PEER,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 180,
    fileName: `song-${String(messageId)}.mp3`,
    fileSize: 2048,
    topicId: null,
    modifiedTime: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function page(
  tracks: TelegramAudioTrack[],
  nextOffsetId: number | null,
): TelegramAudioPage {
  return { tracks, nextOffsetId };
}

describe("telegramScanner per-topic scans", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Dexie.delete(DB_NAME);
  });

  it("passes topicId to the page fetcher, stores topicId on tracks and per-topic scan state", async () => {
    const calls: Array<{ peerId: string; opts: Record<string, unknown> }> = [];
    const fetchPage = vi.fn(
      (
        peerId: string,
        opts: {
          offsetId?: number | null;
          minId?: number | null;
          topicId?: number | null;
        },
      ): Promise<TelegramAudioPage> => {
        calls.push({ peerId, opts });
        return Promise.resolve(page([track(5), track(4)], null));
      },
    );
    const events: TelegramScanProgress[] = [];

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 1,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
      onProgress: (progress) => {
        events.push(progress);
      },
    });

    expect(result).toBe("done");
    expect(calls).toEqual([
      {
        peerId: PEER,
        opts: { offsetId: null, minId: null, topicId: 1 },
      },
    ]);
    expect(events.every((event) => event.topicId === 1)).toBe(true);
    expect(events[events.length - 1]).toMatchObject({
      peerId: PEER,
      topicId: 1,
      phase: "done",
      indexedCount: 2,
      mode: "initial",
    });

    const rows = await listTelegramTopicTracks(ACCOUNT, PEER, 1);
    expect(rows.map((row) => row.messageId)).toEqual([4, 5]);
    expect(rows.every((row) => row.topicId === 1)).toBe(true);
    expect(await getTelegramTopicScanState(ACCOUNT, PEER, 1)).toMatchObject({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 1,
      initialComplete: true,
      highestMessageId: 5,
      nextOffsetId: null,
    });
    // Non-forum scan state table is not touched by a topic scan.
    expect(await getTelegramScanState(ACCOUNT, PEER)).toBeNull();
  });

  it("attaches the requested topicId to tracks even when the page rows omit it", async () => {
    const fetchPage = vi.fn().mockResolvedValue(page([track(1)], null));

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 77,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
    });

    const rows = await listTelegramTopicTracks(ACCOUNT, PEER, 77);
    expect(rows.map((row) => row.topicId)).toEqual([77]);
  });

  it("isolates incremental state per topic and uses each topic's own watermark", async () => {
    await saveTelegramTracks(ACCOUNT, PEER, [
      track(100, { topicId: 1 }),
      track(40, { topicId: 7 }),
    ]);
    await saveTelegramTopicScanState({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 1,
      initialComplete: true,
      highestMessageId: 100,
      nextOffsetId: null,
      updatedAt: 1,
      datesBackfilled: true,
    });
    await saveTelegramTopicScanState({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 7,
      initialComplete: false,
      highestMessageId: 0,
      nextOffsetId: 40,
      updatedAt: 1,
      datesBackfilled: false,
    });

    const calls: Array<{
      offsetId?: number | null;
      minId?: number | null;
      topicId?: number | null;
    }> = [];
    const fetchPage = vi.fn(
      (
        _peerId: string,
        opts: {
          offsetId?: number | null;
          minId?: number | null;
          topicId?: number | null;
        },
      ): Promise<TelegramAudioPage> => {
        calls.push(opts);
        return Promise.resolve(page([], null));
      },
    );

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 1,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
    });
    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 7,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
    });

    expect(calls).toEqual([
      { offsetId: null, minId: 100, topicId: 1 },
      { offsetId: 40, minId: null, topicId: 7 },
    ]);
    // The other topic's state is unchanged; topic 7 completes independently.
    expect(await getTelegramTopicScanState(ACCOUNT, PEER, 1)).toMatchObject({
      highestMessageId: 100,
      initialComplete: true,
    });
    expect(await getTelegramTopicScanState(ACCOUNT, PEER, 7)).toMatchObject({
      highestMessageId: 0,
      initialComplete: true,
      nextOffsetId: null,
    });
  });

  it("backfills a legacy topic's missing dates with a full topic pass", async () => {
    await db.telegramTracks.put({
      accountId: ACCOUNT,
      peerId: PEER,
      messageId: 5,
      title: "Old topic track",
      performer: "Artist",
      durationSecs: 180,
      fileName: "old.mp3",
      fileSize: 2048,
      topicId: 1,
      indexedAt: 1,
    });
    await saveTelegramTopicScanState({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 1,
      initialComplete: true,
      highestMessageId: 5,
      nextOffsetId: null,
      updatedAt: 1,
    });
    const calls: Array<Record<string, unknown>> = [];
    const fetchPage = vi.fn(
      (
        _peerId: string,
        opts: {
          offsetId?: number | null;
          minId?: number | null;
          topicId?: number | null;
        },
      ): Promise<TelegramAudioPage> => {
        calls.push(opts);
        return Promise.resolve(
          page(
            [
              track(5, {
                topicId: 1,
                modifiedTime: "2025-07-01T00:00:00.000Z",
              }),
            ],
            null,
          ),
        );
      },
    );

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 1,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
    });

    expect(calls).toEqual([{ offsetId: null, minId: null, topicId: 1 }]);
    const rows = await listTelegramTopicTracks(ACCOUNT, PEER, 1);
    expect(rows[0]?.modifiedTime).toBe("2025-07-01T00:00:00.000Z");
    expect(await getTelegramTopicScanState(ACCOUNT, PEER, 1)).toMatchObject({
      initialComplete: true,
      datesBackfilled: true,
    });
  });

  it("keeps non-forum scans flat (no topicId option, no topic state rows)", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fetchPage = vi.fn(
      (
        _peerId: string,
        opts: {
          offsetId?: number | null;
          minId?: number | null;
          topicId?: number | null;
        },
      ): Promise<TelegramAudioPage> => {
        calls.push(opts);
        return Promise.resolve(page([track(1, { topicId: null })], null));
      },
    );

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
    });

    expect(calls).toEqual([{ offsetId: null, minId: null }]);
    expect(await db.telegramTopicScans.count()).toBe(0);
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      initialComplete: true,
      highestMessageId: 1,
    });
  });
});
