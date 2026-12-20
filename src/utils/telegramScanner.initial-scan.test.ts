import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramCommandError, type TelegramAudioPage } from "./telegram";
import { getTelegramScanState, listTelegramTracks } from "./telegramIndex";
import { DEFAULT_TELEGRAM_SCAN_PAGE_DELAY_MS, scanTelegramChannel } from "./telegramScanner";
import { DB_NAME, ACCOUNT, PEER, track, page, makeSleep, recordProgress } from "./telegramScanner.testUtils";
import type { PageCall } from "./telegramScanner.testUtils";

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
});
