import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramCommandError, type TelegramAudioPage } from "./telegram";
import { getTelegramScanState, listTelegramTracks, saveTelegramScanState, saveTelegramTracks } from "./telegramIndex";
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
});
