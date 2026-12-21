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

import { scanFolderChapters } from "./folderScan";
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
