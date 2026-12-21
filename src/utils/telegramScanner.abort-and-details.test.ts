import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import {
  beginIntent,
  __resetPlaybackIntentForTests,
} from "../hooks/player/playbackIntent";
import { TelegramCommandError, type TelegramAudioPage } from "./telegram";
import {
  getTelegramScanState,
  listTelegramTracks,
  saveTelegramScanState,
} from "./telegramIndex";
import type { Track } from "../types";
import { defaultShouldPauseScan, scanTelegramChannel } from "./telegramScanner";
import {
  DB_NAME,
  ACCOUNT,
  PEER,
  track,
  page,
  makeSleep,
  recordProgress,
} from "./telegramScanner.testUtils";
import type { PageCall } from "./telegramScanner.testUtils";

function playingTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "drive-file-1",
    title: "Song",
    artist: "Artist",
    streamUrl: "https://example.test/stream",
    source: "google",
    ...overrides,
  };
}

describe("telegramScanner", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Dexie.delete(DB_NAME);
  });

  it("returns aborted without fetching when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchPage = vi.fn().mockResolvedValue(page([track(1)], null));
    const { sleep } = makeSleep();
    const { events, onProgress } = recordProgress();

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      onProgress,
      signal: controller.signal,
    });

    expect(result).toBe("aborted");
    expect(fetchPage).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(await getTelegramScanState(ACCOUNT, PEER)).toBeNull();
  });

  it("stops on abort during the between-page throttle and keeps the saved page cursor", async () => {
    const controller = new AbortController();
    const fetchPage = vi.fn().mockResolvedValueOnce(page([track(1)], 1));
    const sleep = (ms: number): Promise<void> => {
      if (ms === 50) controller.abort();
      return Promise.resolve();
    };

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      signal: controller.signal,
      pageDelayMs: 50,
    });

    expect(result).toBe("aborted");
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      initialComplete: false,
      nextOffsetId: 1,
      highestMessageId: 1,
    });
  });

  it("respects an abort that happens during the flood-wait sleep", async () => {
    const controller = new AbortController();
    const fetchPage = vi
      .fn()
      .mockRejectedValueOnce(
        new TelegramCommandError("flood_wait", { retryAfterSecs: 3 }),
      );
    let chunkCount = 0;
    const sleep = (): Promise<void> => {
      chunkCount += 1;
      if (chunkCount === 2) controller.abort();
      return Promise.resolve();
    };

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      signal: controller.signal,
    });

    expect(result).toBe("aborted");
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(chunkCount).toBe(2);
  });

  it("stores each fetched track's modifiedTime in the index", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValue(
        page([track(1, { modifiedTime: "2025-05-06T07:08:09.000Z" })], null),
      );

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
    });

    expect(result).toBe("done");
    const rows = await listTelegramTracks(ACCOUNT, PEER);
    expect(rows[0]?.modifiedTime).toBe("2025-05-06T07:08:09.000Z");
  });

  it("backfills legacy indexed tracks missing dates with one full pass, then continues incremental", async () => {
    await db.telegramTracks.put({
      accountId: ACCOUNT,
      peerId: PEER,
      messageId: 1,
      title: "Old",
      performer: "Artist",
      durationSecs: 180,
      fileName: "old.mp3",
      fileSize: 2048,
      topicId: null,
      indexedAt: 1,
    });
    await saveTelegramScanState({
      accountId: ACCOUNT,
      peerId: PEER,
      initialComplete: true,
      highestMessageId: 1,
      nextOffsetId: null,
      updatedAt: 1,
    });
    const calls: PageCall[] = [];
    const fetchPage = vi.fn(
      (
        _peerId: string,
        opts: { offsetId?: number | null; minId?: number | null },
      ): Promise<TelegramAudioPage> => {
        calls.push(opts);
        if (calls.length === 1) {
          return Promise.resolve(
            page(
              [track(1, { modifiedTime: "2025-06-01T00:00:00.000Z" })],
              null,
            ),
          );
        }
        return Promise.resolve(page([], null));
      },
    );
    const { events, onProgress } = recordProgress();

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
      onProgress,
    });

    expect(calls).toEqual([{ offsetId: null, minId: null }]);
    expect(events[0]?.mode).toBe("initial");
    const rows = await listTelegramTracks(ACCOUNT, PEER);
    expect(rows[0]?.modifiedTime).toBe("2025-06-01T00:00:00.000Z");
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      initialComplete: true,
      highestMessageId: 1,
      nextOffsetId: null,
      datesBackfilled: true,
    });

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep: () => Promise.resolve(),
      shouldPause: () => false,
    });
    expect(calls).toEqual([
      { offsetId: null, minId: null },
      { offsetId: null, minId: 1 },
    ]);
  });

  it("defaultShouldPauseScan gates playback pause on Telegram source and keeps other signals", () => {
    const originalPlayer = usePlayerStore.getState();
    const originalDrive = useDriveStore.getState();
    const telegramTrack = playingTrack({
      id: "-1001:7",
      source: "telegram",
    });
    const googleTrack = playingTrack({ source: "google" });
    const sharedTrack = playingTrack({ id: "shared-file-1", source: "shared" });
    try {
      __resetPlaybackIntentForTests();
      usePlayerStore.setState({
        currentTrack: null,
        isPlaying: false,
        isDownloading: false,
      });
      useDriveStore.setState({ isLoadingTracks: false });
      expect(defaultShouldPauseScan()).toBe(false);

      usePlayerStore.setState({ currentTrack: telegramTrack, isPlaying: true });
      expect(defaultShouldPauseScan()).toBe(true);
      usePlayerStore.setState({
        currentTrack: telegramTrack,
        isPlaying: false,
        isDownloading: true,
      });
      expect(defaultShouldPauseScan()).toBe(true);

      usePlayerStore.setState({ currentTrack: googleTrack, isPlaying: true });
      expect(defaultShouldPauseScan()).toBe(false);
      usePlayerStore.setState({ currentTrack: sharedTrack, isPlaying: true });
      expect(defaultShouldPauseScan()).toBe(false);
      usePlayerStore.setState({
        currentTrack: googleTrack,
        isPlaying: false,
        isDownloading: true,
      });
      expect(defaultShouldPauseScan()).toBe(false);

      usePlayerStore.setState({
        currentTrack: null,
        isPlaying: false,
        isDownloading: false,
      });
      useDriveStore.setState({ isLoadingTracks: true });
      expect(defaultShouldPauseScan()).toBe(true);
      useDriveStore.setState({ isLoadingTracks: false });

      const handle = beginIntent("play");
      expect(defaultShouldPauseScan()).toBe(true);
      handle.end();
      __resetPlaybackIntentForTests();
      expect(defaultShouldPauseScan()).toBe(false);
    } finally {
      usePlayerStore.setState({
        currentTrack: originalPlayer.currentTrack,
        isPlaying: originalPlayer.isPlaying,
        isDownloading: originalPlayer.isDownloading,
      });
      useDriveStore.setState({
        isLoadingTracks: originalDrive.isLoadingTracks,
      });
      __resetPlaybackIntentForTests();
      expect(db.telegramTracks).toBeDefined();
    }
  });

  it("Drive/shared playback does not emit a paused scan phase, Telegram playback does", async () => {
    const originalPlayer = usePlayerStore.getState();
    const originalDrive = useDriveStore.getState();
    try {
      __resetPlaybackIntentForTests();
      useDriveStore.setState({ isLoadingTracks: false });
      usePlayerStore.setState({
        currentTrack: playingTrack({ source: "google" }),
        isPlaying: true,
        isDownloading: false,
      });
      const driveEvents = recordProgress();
      const driveController = new AbortController();
      let driveSleeps = 0;
      const driveResult = await scanTelegramChannel({
        accountId: ACCOUNT,
        peerId: PEER,
        fetchPage: vi.fn().mockResolvedValue(page([track(1)], null)),
        sleep: () => {
          driveSleeps += 1;
          if (driveSleeps >= 2) driveController.abort();
          return Promise.resolve();
        },
        onProgress: driveEvents.onProgress,
        signal: driveController.signal,
      });
      expect(driveResult).toBe("done");
      expect(driveEvents.events.some((e) => e.phase === "paused")).toBe(false);

      usePlayerStore.setState({
        currentTrack: playingTrack({ id: "-1001:7", source: "telegram" }),
        isPlaying: true,
        isDownloading: false,
      });
      const controller = new AbortController();
      const telegramEvents = recordProgress();
      const telegramResult = await scanTelegramChannel({
        accountId: ACCOUNT,
        peerId: PEER,
        fetchPage: vi.fn().mockResolvedValue(page([track(1)], null)),
        sleep: () => {
          controller.abort();
          return Promise.resolve();
        },
        onProgress: telegramEvents.onProgress,
        signal: controller.signal,
      });
      expect(telegramResult).toBe("aborted");
      expect(telegramEvents.events.some((e) => e.phase === "paused")).toBe(
        true,
      );
    } finally {
      usePlayerStore.setState({
        currentTrack: originalPlayer.currentTrack,
        isPlaying: originalPlayer.isPlaying,
        isDownloading: originalPlayer.isDownloading,
      });
      useDriveStore.setState({
        isLoadingTracks: originalDrive.isLoadingTracks,
      });
      __resetPlaybackIntentForTests();
      await Dexie.delete(DB_NAME);
    }
  });
});
