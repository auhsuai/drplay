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
import {
  TelegramCommandError,
  type TelegramAudioPage,
  type TelegramAudioTrack,
} from "./telegram";
import {
  getTelegramScanState,
  listTelegramTracks,
  saveTelegramScanState,
  saveTelegramTracks,
} from "./telegramIndex";
import {
  DEFAULT_TELEGRAM_SCAN_PAGE_DELAY_MS,
  defaultShouldPauseScan,
  scanTelegramChannel,
  type TelegramScanProgress,
} from "./telegramScanner";

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "telegram:42";
const PEER = "-1001";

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

interface PageCall {
  peerId?: string;
  offsetId?: number | null;
  minId?: number | null;
}

function makeSleep() {
  const calls: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    calls.push(ms);
    return Promise.resolve();
  };
  return { calls, sleep };
}

function recordProgress() {
  const events: TelegramScanProgress[] = [];
  return {
    events,
    onProgress: (progress: TelegramScanProgress) => {
      events.push(progress);
    },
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

  it("runs a paginated initial scan, throttles only between pages, and persists completion", async () => {
    const calls: PageCall[] = [];
    const fetchPage = vi.fn(
      (
        peerId: string,
        opts: { offsetId?: number | null; minId?: number | null },
      ): Promise<TelegramAudioPage> => {
        calls.push({ peerId, ...opts });
        if (opts.offsetId == null) {
          return Promise.resolve(page([track(2), track(1)], 2));
        }
        if (opts.offsetId === 2) {
          return Promise.resolve(page([track(3)], null));
        }
        return Promise.reject(new Error("unexpected cursor"));
      },
    );
    const { calls: sleeps, sleep } = makeSleep();
    const { events, onProgress } = recordProgress();

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      onProgress,
      pageDelayMs: 123,
    });

    expect(result).toBe("done");
    expect(calls).toEqual([
      { peerId: PEER, offsetId: null, minId: null },
      { peerId: PEER, offsetId: 2, minId: null },
    ]);
    // Throttle only between page 1 and page 2 (not before first, not after last).
    expect(sleeps).toEqual([123]);
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((r) => r.messageId),
    ).toEqual([1, 2, 3]);
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      accountId: ACCOUNT,
      peerId: PEER,
      initialComplete: true,
      highestMessageId: 3,
      nextOffsetId: null,
    });
    expect(events.filter((e) => e.phase === "scanning")).toEqual([
      { peerId: PEER, phase: "scanning", indexedCount: 2, mode: "initial" },
      { peerId: PEER, phase: "scanning", indexedCount: 3, mode: "initial" },
    ]);
    expect(events[events.length - 1]).toEqual({
      peerId: PEER,
      phase: "done",
      indexedCount: 3,
      mode: "initial",
    });
  });

  it("uses DEFAULT_TELEGRAM_SCAN_PAGE_DELAY_MS when pageDelayMs is omitted", async () => {
    const { calls: sleeps, sleep } = makeSleep();
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([track(1)], 1))
      .mockResolvedValueOnce(page([track(2)], null));

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
    });

    expect(sleeps).toEqual([DEFAULT_TELEGRAM_SCAN_PAGE_DELAY_MS]);
  });

  it("resumes an interrupted initial scan from the saved cursor without refetching page 1", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([track(2), track(1)], 2))
      .mockRejectedValueOnce(new TelegramCommandError("restart_required"));
    const { sleep } = makeSleep();
    const { events, onProgress } = recordProgress();

    await expect(
      scanTelegramChannel({
        accountId: ACCOUNT,
        peerId: PEER,
        fetchPage,
        sleep,
        shouldPause: () => false,
        onProgress,
      }),
    ).rejects.toMatchObject({ code: "restart_required" });

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(events[events.length - 1]).toMatchObject({
      phase: "error",
      errorCode: "restart_required",
      indexedCount: 2,
      mode: "initial",
    });
    const partial = await getTelegramScanState(ACCOUNT, PEER);
    expect(partial).toMatchObject({
      initialComplete: false,
      highestMessageId: 2,
      nextOffsetId: 2,
    });
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((r) => r.messageId),
    ).toEqual([1, 2]);

    const resumeCalls: PageCall[] = [];
    const resumeFetch = vi.fn(
      (
        _peerId: string,
        opts: { offsetId?: number | null; minId?: number | null },
      ): Promise<TelegramAudioPage> => {
        resumeCalls.push(opts);
        return Promise.resolve(page([track(3)], null));
      },
    );

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage: resumeFetch,
      sleep,
      shouldPause: () => false,
    });

    expect(result).toBe("done");
    expect(resumeCalls).toEqual([{ offsetId: 2, minId: null }]);
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((r) => r.messageId),
    ).toEqual([1, 2, 3]);
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      initialComplete: true,
      highestMessageId: 3,
      nextOffsetId: null,
    });
  });

  it("waits out flood_wait in <=1s chunks and retries the same page without counting a transient retry", async () => {
    const fetchCalls: PageCall[] = [];
    const floodError = new TelegramCommandError("flood_wait", {
      retryAfterSecs: 3,
    });
    const fetchPage = vi.fn(
      (
        _peerId: string,
        opts: { offsetId?: number | null; minId?: number | null },
      ): Promise<TelegramAudioPage> => {
        fetchCalls.push(opts);
        if (fetchCalls.length === 1) return Promise.reject(floodError);
        return Promise.resolve(page([track(1)], null));
      },
    );
    const { calls: sleeps, sleep } = makeSleep();
    const { events, onProgress } = recordProgress();

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      onProgress,
      maxTransientRetries: 0,
    });

    expect(result).toBe("done");
    expect(fetchCalls).toEqual([
      { offsetId: null, minId: null },
      { offsetId: null, minId: null },
    ]);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(
      3000,
    );
    expect(sleeps.every((ms) => ms <= 1000)).toBe(true);
    const waiting = events.filter((e) => e.phase === "waiting");
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting[0]).toMatchObject({
      phase: "waiting",
      waitSeconds: 3,
      indexedCount: 0,
      mode: "initial",
    });
    expect(events[events.length - 1]?.phase).toBe("done");
  });

  it("waits again for repeated flood_wait errors before succeeding", async () => {
    const fetchPage = vi
      .fn()
      .mockRejectedValueOnce(
        new TelegramCommandError("flood_wait", { retryAfterSecs: 2 }),
      )
      .mockRejectedValueOnce(
        new TelegramCommandError("flood_wait", { retryAfterSecs: 1 }),
      )
      .mockResolvedValueOnce(page([track(1)], null));
    const { calls: sleeps, sleep } = makeSleep();

    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      maxTransientRetries: 0,
    });

    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(3000);
  });

  it("pauses before fetching while shouldPause is true and resumes when false", async () => {
    let checks = 0;
    const shouldPause = (): boolean => {
      checks += 1;
      return checks <= 2;
    };
    const fetchPage = vi.fn().mockResolvedValue(page([track(1)], null));
    const { calls: sleeps, sleep } = makeSleep();
    const { events, onProgress } = recordProgress();

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause,
      pausePollMs: 111,
      onProgress,
    });

    expect(result).toBe("done");
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([111, 111]);
    expect(events.filter((e) => e.phase === "paused")).toEqual([
      { peerId: PEER, phase: "paused", indexedCount: 0, mode: "initial" },
      { peerId: PEER, phase: "paused", indexedCount: 0, mode: "initial" },
    ]);
  });

  it("runs an incremental scan from highestMessageId with fixed minId across pages and only raises the watermark on completion", async () => {
    await saveTelegramTracks(ACCOUNT, PEER, [track(1), track(2)]);
    await saveTelegramScanState({
      accountId: ACCOUNT,
      peerId: PEER,
      initialComplete: true,
      highestMessageId: 2,
      nextOffsetId: null,
      updatedAt: 100,
      datesBackfilled: true,
    });
    const fetchCalls: PageCall[] = [];
    const fetchPage = vi.fn(
      (
        _peerId: string,
        opts: { offsetId?: number | null; minId?: number | null },
      ): Promise<TelegramAudioPage> => {
        fetchCalls.push(opts);
        if (opts.offsetId == null) return Promise.resolve(page([track(4)], 4));
        return Promise.resolve(page([track(3)], null));
      },
    );
    const { calls: sleeps, sleep } = makeSleep();
    const { events, onProgress } = recordProgress();

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      onProgress,
    });

    expect(result).toBe("done");
    expect(fetchCalls).toEqual([
      { offsetId: null, minId: 2 },
      { offsetId: 4, minId: 2 },
    ]);
    expect(sleeps).toEqual([DEFAULT_TELEGRAM_SCAN_PAGE_DELAY_MS]);
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((r) => r.messageId),
    ).toEqual([1, 2, 3, 4]);
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      initialComplete: true,
      highestMessageId: 4,
      nextOffsetId: null,
    });
    expect(events.every((e) => e.mode === "incremental")).toBe(true);
    expect(events[events.length - 1]).toMatchObject({
      phase: "done",
      mode: "incremental",
    });
  });

  it("keeps the old watermark when an incremental scan is interrupted", async () => {
    await saveTelegramTracks(ACCOUNT, PEER, [track(1), track(2)]);
    const oldState = {
      accountId: ACCOUNT,
      peerId: PEER,
      initialComplete: true,
      highestMessageId: 2,
      nextOffsetId: null,
      updatedAt: 100,
      datesBackfilled: true,
    };
    await saveTelegramScanState(oldState);
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([track(3)], 3))
      .mockRejectedValueOnce(new TelegramCommandError("restart_required"));
    const { sleep } = makeSleep();

    await expect(
      scanTelegramChannel({
        accountId: ACCOUNT,
        peerId: PEER,
        fetchPage,
        sleep,
        shouldPause: () => false,
      }),
    ).rejects.toMatchObject({ code: "restart_required" });

    expect(await getTelegramScanState(ACCOUNT, PEER)).toEqual(oldState);
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((r) => r.messageId),
    ).toEqual([1, 2, 3]);

    // A later incremental pass refetches from the old watermark (minId=2, no offset).
    const retryCalls: PageCall[] = [];
    const retryFetch = vi.fn(
      (
        _peerId: string,
        opts: { offsetId?: number | null; minId?: number | null },
      ): Promise<TelegramAudioPage> => {
        retryCalls.push(opts);
        return Promise.resolve(page([track(3), track(4)], null));
      },
    );
    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage: retryFetch,
      sleep,
      shouldPause: () => false,
    });
    expect(result).toBe("done");
    expect(retryCalls).toEqual([{ offsetId: null, minId: 2 }]);
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      highestMessageId: 4,
      initialComplete: true,
    });
  });

  it("retries network/server_error up to maxTransientRetries with backoff then succeeds", async () => {
    const fetchPage = vi
      .fn()
      .mockRejectedValueOnce(new TelegramCommandError("network"))
      .mockRejectedValueOnce(new TelegramCommandError("server_error"))
      .mockResolvedValueOnce(page([track(1)], null));
    const { calls: sleeps, sleep } = makeSleep();

    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage,
      sleep,
      shouldPause: () => false,
      maxTransientRetries: 2,
    });

    expect(result).toBe("done");
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps.every((ms) => ms > 0)).toBe(true);
  });

  it("emits error and throws after exhausting transient retries while preserving the saved cursor", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(page([track(1)], 1))
      .mockRejectedValue(new TelegramCommandError("network"));
    const { sleep } = makeSleep();
    const { events, onProgress } = recordProgress();

    await expect(
      scanTelegramChannel({
        accountId: ACCOUNT,
        peerId: PEER,
        fetchPage,
        sleep,
        shouldPause: () => false,
        onProgress,
        maxTransientRetries: 2,
      }),
    ).rejects.toMatchObject({ code: "network" });

    // Page 2 was attempted 1 + 2 retries = 3 times; total fetch calls = 1 + 3.
    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(events[events.length - 1]).toMatchObject({
      phase: "error",
      errorCode: "network",
      mode: "initial",
    });
    expect(await getTelegramScanState(ACCOUNT, PEER)).toMatchObject({
      initialComplete: false,
      nextOffsetId: 1,
      highestMessageId: 1,
    });
  });

  it.each(["restart_required", "not_configured"] as const)(
    "fails immediately without retry on non-transient %s",
    async (code) => {
      const error = new TelegramCommandError(code);
      const fetchPage = vi.fn().mockRejectedValue(error);
      const { calls: sleeps, sleep } = makeSleep();
      const { events, onProgress } = recordProgress();

      await expect(
        scanTelegramChannel({
          accountId: ACCOUNT,
          peerId: PEER,
          fetchPage,
          sleep,
          shouldPause: () => false,
          onProgress,
        }),
      ).rejects.toBe(error);

      expect(fetchPage).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
      expect(events[events.length - 1]).toMatchObject({
        phase: "error",
        errorCode: code,
      });
      expect(await getTelegramScanState(ACCOUNT, PEER)).toBeNull();
    },
  );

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

  it("defaultShouldPauseScan reflects player, playback intent and drive loading signals", () => {
    const originalPlayer = usePlayerStore.getState();
    const originalDrive = useDriveStore.getState();
    try {
      __resetPlaybackIntentForTests();
      usePlayerStore.setState({ isPlaying: false, isDownloading: false });
      useDriveStore.setState({ isLoadingTracks: false });
      expect(defaultShouldPauseScan()).toBe(false);

      usePlayerStore.setState({ isPlaying: true });
      expect(defaultShouldPauseScan()).toBe(true);
      usePlayerStore.setState({ isPlaying: false, isDownloading: true });
      expect(defaultShouldPauseScan()).toBe(true);
      usePlayerStore.setState({ isPlaying: false, isDownloading: false });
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
});
