// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { USER_EMAIL_KEY } from "../storageKeys";
import {
  CACHED_AT,
  chapter,
  drainGates,
  EMAIL,
  entry,
  flush,
  FOLDER_ID,
  isSettled,
  PROXY_PORT,
  waitForRowCount,
  waitUntil,
} from "./folderScan.testUtils";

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

import { FOLDER_SCAN_CONCURRENCY, scanFolderChapters } from "./folderScan";
import { clearChapterCacheForTest } from "./cache";
import { clearScanLedgerForTest } from "./scanLedger";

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
