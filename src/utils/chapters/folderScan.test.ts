// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { USER_EMAIL_KEY } from "../storageKeys";
import type { DriveFileItem } from "../driveTypes";

/**
 * The folder scan is a CACHE-FIRST pass over one Drive folder, so its outside
 * edges are mocked and everything in between is the real code against a real
 * (fake) IndexedDB:
 *
 * - `listFolderVideoFiles` — the Drive listing (token, paging, query).
 * - `invoke` — the only thing that reaches `read_chapters`, through the SHIPPED
 *   `loadChaptersForTrack` (the real cache, the real cache-key rules, the real
 *   classifier). `invokeMock.mock.calls.length` therefore IS the network cost
 *   of a scan, which is exactly what "a second scan costs zero reads" counts.
 * - `sleep` — the retry backoff, replaced so a retry test does not spend real
 *   milliseconds proving the delay exists.
 */
const { listMock, invokeMock, audioMock, sleepMock, captureErrorMock } =
  vi.hoisted(() => ({
    listMock: vi.fn(),
    invokeMock: vi.fn(),
    audioMock: { getProxyPort: vi.fn(), getProxyCapability: vi.fn() },
    sleepMock: vi.fn(async () => {}),
    captureErrorMock: vi.fn(async () => {}),
  }));

vi.mock("../drivePagination", () => ({ listFolderVideoFiles: listMock }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));
vi.mock("../retryDelay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../retryDelay")>()),
  sleep: sleepMock,
}));
vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));

import {
  FOLDER_SCAN_CONCURRENCY,
  FOLDER_SCAN_MAX_ATTEMPTS,
  scanFolderChapters,
} from "./folderScan";
import { clearChapterCacheForTest } from "./cache";
import { clearScanLedgerForTest } from "./scanLedger";
import type { ChapterDto } from "./types";

const EMAIL = "listener@example.com";
const FOLDER_ID = "folder-1";
const CACHED_AT = 1_700_000_000_000;
const PROXY_PORT = 45678;

/** One video entry as the Drive listing returns it. */
function entry(
  id: string,
  name = `${id}.mkv`,
  overrides: Partial<DriveFileItem> = {},
): DriveFileItem {
  return {
    id,
    name,
    mimeType: "video/x-matroska",
    size: "1024",
    modifiedTime: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** One chapter as the Rust command serialises it. */
function chapter(title = "Intro"): ChapterDto {
  return {
    title,
    start: 0,
    end: 90,
    duration: 1400,
    titles: [{ title, language: "eng" }],
  };
}

/** Every read succeeds with one chapter. */
function chaptersFound(): void {
  invokeMock.mockResolvedValue([chapter()]);
}

function scan(overrides: { signal?: AbortSignal } = {}) {
  return scanFolderChapters({
    token: "token-1",
    folderId: FOLDER_ID,
    locale: "en",
    cachedAt: CACHED_AT,
    ...overrides,
  });
}

/**
 * One macrotask boundary: long enough for Dexie's scheduler to deliver the
 * results it has queued, short enough that a test doing this a few times stays
 * fast. Only used AFTER `waitUntil` has established the state being asserted.
 */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 5);
  });
}

/**
 * Wait until `predicate` holds, polling across macrotasks.
 *
 * Used instead of a fixed number of `flush()` ticks because the scan's
 * cache-first lookups go through Dexie, whose operations resolve on their own
 * scheduler: a fixed tick count is a race, while this waits for the state to
 * actually happen and fails loudly if it never does.
 */
async function waitUntil(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  for (let tick = 0; tick < 200; tick++) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Wait until the chapter table holds `expected` rows. */
async function waitForRowCount(expected: number): Promise<void> {
  for (let tick = 0; tick < 200; tick++) {
    if ((await db.chapters.count()) === expected) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${String(expected)} cached rows`);
}

/**
 * Release every pending gate until there is nothing left to release.
 *
 * A released slot lets the next queued file start, which pushes a NEW gate — so
 * "release what is there now, once" can strand a read that started in between
 * and hang the scan forever. This loops until a full wave needs no release,
 * which means every queued read has been let through (or, after an abort, that
 * the scan stopped starting new ones).
 */
async function drainGates(
  gates: (() => void)[],
  onWave?: () => void,
): Promise<void> {
  for (let wave = 0; wave < 200; wave++) {
    // Read through a helper: TypeScript narrows `gates.length` after the first
    // comparison and would call the second check unreachable, even though
    // `flush()` lets a read push a new gate in between (see this function's
    // JSDoc).
    if (pendingGateCount(gates) === 0) {
      // One more tick: a read finishing right now may still push the next gate.
      await flush();
      if (pendingGateCount(gates) === 0) return;
    }
    for (const release of gates.splice(0, gates.length)) release();
    await flush();
    onWave?.();
  }
  throw new Error("timed out draining the fake reader");
}

/** Live gate count. A call boundary keeps the count honest across awaits. */
function pendingGateCount(gates: readonly (() => void)[]): number {
  return gates.length;
}

/** Read the drain flag through a call so neither await narrows it to `false`. */
function isSettled(state: { settled: boolean }): boolean {
  return state.settled;
}

beforeEach(async () => {
  listMock.mockReset();
  invokeMock.mockReset();
  audioMock.getProxyPort.mockReset();
  audioMock.getProxyPort.mockResolvedValue(PROXY_PORT);
  audioMock.getProxyCapability.mockReset();
  audioMock.getProxyCapability.mockResolvedValue("test-capability");
  sleepMock.mockClear();
  captureErrorMock.mockReset();
  localStorage.setItem(USER_EMAIL_KEY, EMAIL);
  await clearChapterCacheForTest();
  await clearScanLedgerForTest();
  listMock.mockResolvedValue([]);
});

afterEach(async () => {
  await clearChapterCacheForTest();
  await clearScanLedgerForTest();
  localStorage.removeItem(USER_EMAIL_KEY);
});

describe("scanFolderChapters — reuse is the whole point", () => {
  it("a second scan of an unchanged folder performs ZERO chapter reads", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b"), entry("c")]);
    chaptersFound();

    const first = await scan();
    expect(first.fetched).toBe(3);
    expect(first.reused).toBe(0);
    expect(invokeMock).toHaveBeenCalledTimes(3);

    invokeMock.mockClear();
    const second = await scan();

    // The call COUNT, not just the outcome: a "reused" report that still asked
    // Drive would be the exact regression this feature exists to prevent.
    expect(invokeMock).not.toHaveBeenCalled();
    expect(second.reused).toBe(3);
    expect(second.fetched).toBe(0);
    expect(second.changed).toBe(0);
    expect(second.removed).toBe(0);
    expect(second.total).toBe(3);
  });

  it("caches the negative answer too, so a chapterless folder is never re-read", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    invokeMock.mockRejectedValue("no_chapters");

    const first = await scan();
    expect(first.fetched).toBe(2);

    invokeMock.mockClear();
    const second = await scan();

    expect(invokeMock).not.toHaveBeenCalled();
    expect(second.reused).toBe(2);
  });

  it("only counts VIDEO files, even if the listing leaks something else", async () => {
    // The Drive query already filters, but a stale/malformed page must not cost
    // a read: the scan re-checks the name with the shipped extension predicate.
    listMock.mockResolvedValue([
      entry("v1", "episode.mkv"),
      entry("a1", "song.mp3", { mimeType: "audio/mpeg" }),
      entry("t1", "notes.d.ts", { mimeType: "text/plain" }),
      entry("f1", "Season 2", {
        mimeType: "application/vnd.google-apps.folder",
      }),
      entry("v2", "opening.MP4", { mimeType: "video/mp4" }),
    ]);
    chaptersFound();

    const result = await scan();

    expect(result.total).toBe(2);
    expect(result.outcomes.map((outcome) => outcome.trackId)).toEqual([
      "v1",
      "v2",
    ]);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
});

describe("scanFolderChapters — incremental refresh", () => {
  it("fetches exactly the file that was added", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    chaptersFound();
    await scan();

    listMock.mockResolvedValue([entry("a"), entry("b"), entry("c")]);
    invokeMock.mockClear();
    const result = await scan();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0]?.[1]).toMatchObject({ trackId: "c" });
    expect(result.reused).toBe(2);
    expect(result.fetched).toBe(1);
  });

  it("re-fetches exactly the file whose size changed, and reports it as changed", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    chaptersFound();
    await scan();

    // Same id, same modified time, different size: the cache key moves, so the
    // old row can never be mistaken for this version.
    listMock.mockResolvedValue([
      entry("a", "a.mkv", { size: "2048" }),
      entry("b"),
    ]);
    invokeMock.mockClear();
    const result = await scan();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0]?.[1]).toMatchObject({
      trackId: "a",
      fileSize: 2048,
    });
    expect(result.changed).toBe(1);
    expect(result.reused).toBe(1);
    const outcome = result.outcomes.find((item) => item.trackId === "a");
    expect(outcome?.status).toBe("changed");
  });

  it("re-fetches exactly the file whose modifiedTime changed", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    chaptersFound();
    await scan();

    listMock.mockResolvedValue([
      entry("a"),
      entry("b", "b.mkv", { modifiedTime: "2026-06-06T00:00:00.000Z" }),
    ]);
    invokeMock.mockClear();
    const result = await scan();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0]?.[1]).toMatchObject({ trackId: "b" });
    expect(result.changed).toBe(1);
  });

  it("removes the cache row of a file that left the folder", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b"), entry("c")]);
    chaptersFound();
    await scan();
    expect(await db.chapters.count()).toBe(3);

    listMock.mockResolvedValue([entry("a"), entry("c")]);
    invokeMock.mockClear();
    const result = await scan();

    expect(result.removed).toBe(1);
    expect(result.removedIds).toEqual(["b"]);
    // The report describes what the folder HOLDS now; the removed file is named
    // in `removedIds` instead, because it is no longer one of these rows.
    expect(result.outcomes.map((item) => item.trackId)).toEqual(["a", "c"]);
    expect(invokeMock).not.toHaveBeenCalled();
    // The row itself is gone, not merely absent from the report.
    const rows = await db.chapters.toArray();
    expect(rows.map((row) => row.trackId).sort()).toEqual(["a", "c"]);
  });

  it("leaves another folder's rows alone when a folder is rescanned", async () => {
    listMock.mockResolvedValue([entry("a")]);
    chaptersFound();
    await scan();

    // A second folder shares no ids, so scanning it must not delete folder 1's
    // row: "removed" is scoped to the folder that was scanned.
    listMock.mockResolvedValue([entry("x", "x.mkv")]);
    invokeMock.mockClear();
    await scanFolderChapters({
      token: "token-1",
      folderId: "folder-2",
      locale: "en",
      cachedAt: CACHED_AT,
    });

    const rows = await db.chapters.toArray();
    expect(rows.map((row) => row.trackId).sort()).toEqual(["a", "x"]);
  });

  it("reports the four counts separately and emits progress", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    chaptersFound();
    await scan();

    const progress: { done: number; total: number }[] = [];
    listMock.mockResolvedValue([
      entry("a"),
      entry("b", "b.mkv", { size: "99" }),
      entry("c"),
    ]);
    const result = await scanFolderChapters({
      token: "token-1",
      folderId: FOLDER_ID,
      locale: "en",
      cachedAt: CACHED_AT,
      onProgress: (value) => {
        progress.push(value);
      },
    });

    expect(result).toMatchObject({
      reused: 1,
      fetched: 1,
      changed: 1,
      removed: 0,
      failed: 0,
      total: 3,
    });
    expect(progress[progress.length - 1]).toEqual({ done: 3, total: 3 });
    // Progress is monotonic, so a progress bar can only ever move forward.
    for (let index = 1; index < progress.length; index++) {
      expect(progress[index]?.done).toBeGreaterThanOrEqual(
        progress[index - 1]?.done ?? 0,
      );
    }
  });
});

describe("scanFolderChapters — bounded concurrency", () => {
  it("never has more than FOLDER_SCAN_CONCURRENCY reads in flight", async () => {
    const total = 9;
    listMock.mockResolvedValue(
      Array.from({ length: total }, (_value, index) =>
        entry(`f${String(index)}`),
      ),
    );

    let inFlight = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    invokeMock.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      inFlight -= 1;
      return [chapter()];
    });

    const running = scan();
    await waitUntil(
      () => gates.length >= FOLDER_SCAN_CONCURRENCY,
      "the first concurrency wave",
    );

    // One full wave is in flight and the rest are queued behind the semaphore.
    expect(gates).toHaveLength(FOLDER_SCAN_CONCURRENCY);
    expect(peak).toBe(FOLDER_SCAN_CONCURRENCY);

    // Drain wave by wave until the scan itself settles. Driving the loop off
    // `settled` (not off "gates is empty") is what makes it correct for the
    // last, partially-filled wave: a released slot immediately starts the next
    // queued file, so an empty `gates` between waves is normal and must not end
    // the loop. The flag lives in an object so TypeScript cannot narrow it to
    // `false` and reject the loop condition as unreachable.
    const state = { settled: false };
    void running.then(() => {
      state.settled = true;
    });
    for (let wave = 0; !isSettled(state) && wave < 200; wave++) {
      for (const release of gates.splice(0, gates.length)) release();
      await flush();
      expect(peak).toBeLessThanOrEqual(FOLDER_SCAN_CONCURRENCY);
    }
    await running;

    expect(peak).toBe(FOLDER_SCAN_CONCURRENCY);
    expect(invokeMock).toHaveBeenCalledTimes(total);
  });
});

describe("scanFolderChapters — cancellation", () => {
  it("dispatches no further read once aborted, and keeps what it already wrote", async () => {
    listMock.mockResolvedValue(
      Array.from({ length: 6 }, (_value, index) => entry(`f${String(index)}`)),
    );

    const gates: (() => void)[] = [];
    invokeMock.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      return [chapter()];
    });

    const controller = new AbortController();
    const running = scan({ signal: controller.signal });
    await waitUntil(
      () => gates.length >= FOLDER_SCAN_CONCURRENCY,
      "the first concurrency wave",
    );
    expect(gates).toHaveLength(FOLDER_SCAN_CONCURRENCY);

    // Let ONE read finish so there is a written row to preserve. Its slot is
    // immediately reused (that is what a semaphore does), so one more file may
    // legitimately start here — BEFORE the abort.
    const [firstRelease] = gates.splice(0, 1);
    firstRelease?.();
    await waitForRowCount(1);

    controller.abort();
    const callsAtAbort = invokeMock.mock.calls.length;

    // Release everything still in flight; the scan must not schedule MORE work
    // even though those reads are about to resolve.
    await drainGates(gates);

    const result = await running;

    expect(result.cancelled).toBe(true);
    // The invariant, stated directly: the number of reads started never grows
    // after the abort. 6 files were listed and at most 5 were ever dispatched.
    expect(invokeMock.mock.calls.length).toBe(callsAtAbort);
    expect(callsAtAbort).toBeLessThan(6);
    expect(result.processed).toBeLessThan(result.total);

    // Whatever landed is a COMPLETE, usable row — never a half-written one.
    const rows = await db.chapters.toArray();
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row.status).toBe("chapters");
      expect(row.chapters).toHaveLength(1);
      expect(row.modifiedTime).toBe("2026-01-01T00:00:00.000Z");
      expect(row.fileSize).toBe(1024);
    }
  });

  it("aborting before the first read starts costs no read at all", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    chaptersFound();
    const controller = new AbortController();
    controller.abort();

    const result = await scan({ signal: controller.signal });

    expect(result.cancelled).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(result.reused).toBe(0);
  });
});

describe("scanFolderChapters — retry policy", () => {
  it("retries a network failure up to the bound, then reports it failed", async () => {
    listMock.mockResolvedValue([entry("a")]);
    invokeMock.mockRejectedValue("network");

    const result = await scan();

    expect(invokeMock).toHaveBeenCalledTimes(FOLDER_SCAN_MAX_ATTEMPTS);
    expect(sleepMock).toHaveBeenCalledTimes(FOLDER_SCAN_MAX_ATTEMPTS - 1);
    expect(result.failed).toBe(1);
    expect(result.outcomes[0]?.status).toBe("failed");
    expect(result.outcomes[0]?.reason).toBe("network");
    // A transient failure is NOT cacheable: the next scan must try again.
    expect(await db.chapters.count()).toBe(0);
  });

  it("retries a timeout and a non-auth HTTP failure too", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    invokeMock
      .mockRejectedValueOnce("timeout")
      .mockResolvedValueOnce([chapter()])
      .mockRejectedValueOnce("http_status")
      .mockResolvedValueOnce([chapter("Outro")]);

    const result = await scan();

    expect(invokeMock).toHaveBeenCalledTimes(4);
    expect(result.failed).toBe(0);
    expect(result.fetched).toBe(2);
  });

  it("never retries no_chapters or an unsupported container", async () => {
    listMock.mockResolvedValue([entry("a"), entry("b")]);
    invokeMock
      .mockRejectedValueOnce("no_chapters")
      .mockRejectedValueOnce("unsupported_container");

    const result = await scan();

    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).not.toHaveBeenCalled();
    expect(result.fetched).toBe(2);
    // Both verdicts are cached, which is why they were not retried.
    expect(await db.chapters.count()).toBe(2);
  });

  it("never retries unauthorized: retrying cannot fix a token", async () => {
    listMock.mockResolvedValue([entry("a")]);
    invokeMock.mockRejectedValue("unauthorized");

    const result = await scan();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(sleepMock).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
    expect(await db.chapters.count()).toBe(0);
  });

  it("reports the engine's own 'no port yet' as a failure without retrying", async () => {
    listMock.mockResolvedValue([entry("a")]);
    audioMock.getProxyPort.mockRejectedValue(new Error("no proxy"));

    const result = await scan();

    expect(invokeMock).not.toHaveBeenCalled();
    expect(sleepMock).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
    expect(await db.chapters.count()).toBe(0);
  });
});

describe("scanFolderChapters — never throws", () => {
  it("returns a listing failure as a summary instead of rejecting", async () => {
    listMock.mockRejectedValue(
      new Error("Failed to list folder audio files (403)"),
    );

    const result = await scan();

    expect(result.listFailed).toBe(true);
    expect(result.total).toBe(0);
    expect(result.failed).toBe(0);
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });

  it("survives a cache write failure and still reports the read", async () => {
    listMock.mockResolvedValue([entry("a")]);
    chaptersFound();
    const putSpy = vi
      .spyOn(db.chapters, "put")
      .mockRejectedValueOnce(new Error("quota exceeded"));

    const result = await scan();

    expect(result.fetched).toBe(1);
    expect(result.failed).toBe(0);
    putSpy.mockRestore();
  });

  it("reports a malformed size as the cache's own 'unknown' version", async () => {
    listMock.mockResolvedValue([entry("a", "a.mkv", { size: "not-a-number" })]);
    chaptersFound();

    await scan();

    const rows = await db.chapters.toArray();
    expect(rows[0]?.fileSize).toBe(0);
  });

  it("forwards the caller's cancel into the Drive listing itself", async () => {
    // Cancelling during a huge folder must reach the listing request, not only
    // the per-file loop: `listFolderVideoFiles` pages one Drive call at a time
    // and a 10-page folder would otherwise keep spending quota after the user
    // closed the dialog.
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    listMock.mockImplementation(
      (_token: string, _folderId: string, signal?: AbortSignal) => {
        seenSignal = signal;
        // Abort WHILE the listing is "in flight", then fail like driveFetch
        // does when a caller cancels.
        controller.abort();
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      },
    );

    const result = await scan({ signal: controller.signal });

    expect(seenSignal).toBe(controller.signal);
    // An abort is not a listing failure: nothing was scanned, and claiming the
    // folder could not be read would be a lie the user would have to act on.
    expect(result.cancelled).toBe(true);
    expect(result.listFailed).toBe(false);
    expect(captureErrorMock).not.toHaveBeenCalled();
  });
});
