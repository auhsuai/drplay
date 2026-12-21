// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { USER_EMAIL_KEY } from "../storageKeys";
import {
  CACHED_AT,
  chapter,
  EMAIL,
  entry,
  FOLDER_ID,
  PROXY_PORT,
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

import { FOLDER_SCAN_MAX_ATTEMPTS, scanFolderChapters } from "./folderScan";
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
