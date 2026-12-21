import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { fetchDrive, handleWorkerMessage } from "./proSync.worker";

import { FIXTURE_EMAIL, START_PAGE_TOKEN_KEY_LOCAL, audioFileRow, resetSyncTables, stubSelfWithTokenReply, fullSyncChainId, stubFullSyncRoutes } from "./proSyncWorker.testUtils";
vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));
describe("full-sync cleanup of non-playable rows", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it("deletes stale non-playable rows at full-sync completion, keeps folders and playable files", async () => {
    await db.files.bulkPut([
      {
        id: "wvx1",
        name: "old-song.wvx",
        mimeType: "audio/x-wavpack",
        parentId: "root",
        size: 1,
        trashed: false,
        isFolder: false,
        userEmail: FIXTURE_EMAIL,
      },
      {
        id: "flac1",
        name: "song.flac",
        mimeType: "audio/flac",
        parentId: "root",
        size: 2,
        trashed: false,
        isFolder: false,
        userEmail: FIXTURE_EMAIL,
      },
      {
        id: "folder1",
        name: "Album Folder",
        mimeType: "application/vnd.google-apps.folder",
        parentId: "root",
        trashed: false,
        isFolder: true,
        userEmail: FIXTURE_EMAIL,
      },
    ]);
    const { posted } = stubFullSyncRoutes({
      audio: [
        () =>
          new Response(
            JSON.stringify({
              files: [
                {
                  id: "flac2",
                  name: "new.flac",
                  mimeType: "audio/flac",
                  parents: ["root"],
                  size: "3",
                  modifiedTime: "2026-01-01T00:00:00.000Z",
                },
              ],
            }),
            { status: 200 },
          ),
      ],
    });
    await handleWorkerMessage({
      data: { type: "sync", token: "test-token", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);
    expect(await db.files.get([FIXTURE_EMAIL, "wvx1"])).toBeUndefined();
    expect(await db.files.get([FIXTURE_EMAIL, "flac1"])).toBeDefined();
    expect(await db.files.get([FIXTURE_EMAIL, "flac2"])).toBeDefined();
    expect(await db.files.get([FIXTURE_EMAIL, "folder1"])).toBeDefined();
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
    // Success tail: exactly one terminal event, and it is COMPLETE.
    expect(posted.filter((m) => m.type === "SYNC_COMPLETE")).toHaveLength(1);
    expect(posted).not.toContainEqual({ type: "SYNC_ERROR" });
  });
  // Schema v10 keys filesV2 by [userEmail+id]: the table is shared across
  // accounts, so the completion cleanup MUST be scoped to the account being
  // synced. Another account's stale-but-real non-playable rows belong to THEIR
  // mirror — deleting them here would corrupt their library until their own
  // next full sync re-fetches everything.
  it("deletes ONLY the synced account's non-playable rows; another account's rows survive", async () => {
    await resetSyncTables();
    const OTHER_EMAIL = "other-account@example.com";
    await db.files.bulkPut([
      {
        id: "wvx-A",
        name: "mine.wvx",
        mimeType: "audio/x-wavpack",
        parentId: "root",
        size: 1,
        trashed: false,
        isFolder: false,
        userEmail: FIXTURE_EMAIL,
      },
      {
        id: "folder-A",
        name: "Mine Folder",
        mimeType: "application/vnd.google-apps.folder",
        parentId: "root",
        trashed: false,
        isFolder: true,
        userEmail: FIXTURE_EMAIL,
      },
      {
        id: "wvx-B",
        name: "theirs.wvx",
        mimeType: "audio/x-wavpack",
        parentId: "root",
        size: 1,
        trashed: false,
        isFolder: false,
        userEmail: OTHER_EMAIL,
      },
    ]);
    const { posted } = stubFullSyncRoutes(
      {
        audio: [
          () =>
            new Response(JSON.stringify({ files: [audioFileRow("flac-A")] }), {
              status: 200,
            }),
        ],
      },
      { startToken: "start-scope" },
    );
    await handleWorkerMessage({
      data: { type: "sync", token: "tok-scope", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
    // Account A: its stale non-playable row goes...
    expect(await db.files.get([FIXTURE_EMAIL, "wvx-A"])).toBeUndefined();
    // ...its folder and freshly synced playable row stay.
    expect(await db.files.get([FIXTURE_EMAIL, "folder-A"])).toBeDefined();
    expect(await db.files.get([FIXTURE_EMAIL, "flac-A"])).toBeDefined();
    // Account B was NOT being synced — its identical non-playable row survives.
    expect(await db.files.get([OTHER_EMAIL, "wvx-B"])).toBeDefined();
  });
});
describe("fetchDrive transient retry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  function stubFetch(...responses: Response[]) {
    const mock = vi.fn();
    responses.forEach((r) => mock.mockResolvedValueOnce(r));
    vi.stubGlobal("fetch", mock);
    return mock;
  }
  it("returns the response on first success without retrying", async () => {
    const fetchMock = stubFetch(new Response("{}", { status: 200 }));
    const res = await fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("retries a 429 once and returns the successful second response", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(
      new Response("{}", { status: 429 }),
      new Response("{}", { status: 200 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(1000);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("retries at most MAX_TRANSIENT_RETRIES times (3 attempts total) on persistent 503, then returns the last response", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(
      new Response("{}", { status: 503 }),
      new Response("{}", { status: 503 }),
      new Response("{}", { status: 503 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it("retries a 403 with reason rateLimitExceeded once and returns the successful second response", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(
      new Response(
        JSON.stringify({
          error: { errors: [{ reason: "rateLimitExceeded" }], code: 403 },
        }),
        { status: 403 },
      ),
      new Response("{}", { status: 200 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(1000);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("retries a 403 with reason userRateLimitExceeded (per-user Drive limit)", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(
      new Response(
        JSON.stringify({
          error: {
            errors: [
              { domain: "usageLimits", reason: "userRateLimitExceeded" },
            ],
            code: 403,
          },
        }),
        { status: 403 },
      ),
      new Response("{}", { status: 200 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(1000);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("does not retry a 403 with a non-rate-limit reason (accessNotConfigured) — one call, response body still usable", async () => {
    const fetchMock = stubFetch(
      new Response(
        JSON.stringify({
          error: { errors: [{ reason: "accessNotConfigured" }], code: 403 },
        }),
        { status: 403 },
      ),
    );
    const res = await fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(res.json()).resolves.toEqual({
      error: { errors: [{ reason: "accessNotConfigured" }], code: 403 },
    });
  });
  it("does not retry a 403 whose body is not a JSON rate-limit error", async () => {
    const fetchMock = stubFetch(
      new Response("plain text body", { status: 403 }),
    );
    const res = await fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("does not retry a 401 — returns it immediately for the call-site token-refresh flow", async () => {
    const fetchMock = stubFetch(new Response("{}", { status: 401 }));
    const res = await fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("does not retry other 4xx statuses", async () => {
    const fetchMock = stubFetch(new Response("{}", { status: 404 }));
    const res = await fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    expect(res.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("honors the Retry-After header as the retry delay (seconds form)", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(
      new Response("{}", { status: 429, headers: { "Retry-After": "3" } }),
      new Response("{}", { status: 200 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("caps a huge Retry-After at MAX_RETRY_DELAY_MS (8000ms)", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(
      new Response("{}", { status: 503, headers: { "Retry-After": "99999" } }),
      new Response("{}", { status: 200 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(8000);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("jitter = 0 when Math.random() is 0 (delay stays exactly at the backoff base)", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = stubFetch(
      new Response("{}", { status: 429 }),
      new Response("{}", { status: 200 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("jitter stays within 0..RETRY_JITTER_MAX_MS (500ms) for the maximum random value", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    const fetchMock = stubFetch(
      new Response("{}", { status: 429 }),
      new Response("{}", { status: 200 }),
    );
    const pending = fetchDrive(
      "files",
      "token",
      new URL("https://drive.test/files"),
    );
    await vi.advanceTimersByTimeAsync(1499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
describe("full-sync retries the same page after a mid-sync 401 refresh", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });
  it("syncs ALL pages when the FIRST page hits 401 and the token refresh succeeds", async () => {
    await resetSyncTables();
    const { posted, fetchMock } = stubFullSyncRoutes(
      {
        audio: [
          // First files page arrives stale — the main thread refreshes the token.
          () => new Response("{}", { status: 401 }),
          // Same page retried with the fresh token; two pages total this run.
          () =>
            new Response(
              JSON.stringify({
                files: [audioFileRow("p1a")],
                nextPageToken: "pg2",
              }),
              { status: 200 },
            ),
          () =>
            new Response(JSON.stringify({ files: [audioFileRow("p2a")] }), {
              status: 200,
            }),
        ],
      },
      { freshToken: "fresh-token" },
    );
    await handleWorkerMessage({
      data: { type: "sync", token: "tok-a", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);
    expect(await db.files.get([FIXTURE_EMAIL, "p1a"])).toBeDefined();
    expect(await db.files.get([FIXTURE_EMAIL, "p2a"])).toBeDefined();
    expect(posted).toContainEqual({ type: "SYNC_PROGRESS" });
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
    // Page 1 twice (401 then same-page retry) carrying the SAME (absent) token,
    // then page 2 with its own nextPageToken — the retry never skips a page.
    const audioPages = fetchMock.mock.calls
      .map((call) => new URL(String(call[0])))
      .filter((url) => fullSyncChainId(url) === "audio")
      .map((url) => url.searchParams.get("pageToken"));
    expect(audioPages).toEqual([null, null, "pg2"]);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-1" }),
    );
  });
  it("delta-sync refetches the SAME changes page after a successful refresh (lock invariant)", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [
              {
                fileId: "dx1",
                file: {
                  id: "dx1",
                  name: "dx1.mp3",
                  mimeType: "audio/mpeg",
                  parents: ["root"],
                },
              },
            ],
            newStartPageToken: "start-new",
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    await handleWorkerMessage({
      data: { type: "sync", token: "tok-b", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Both attempts carry the SAME pageToken — the retry never skips a page.
    const pageTokens = fetchMock.mock.calls.map((call) =>
      new URL(String(call[0])).searchParams.get("pageToken"),
    );
    expect(pageTokens).toEqual(["start-old", "start-old"]);
    expect(await db.files.get([FIXTURE_EMAIL, "dx1"])).toBeDefined();
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-new" }),
    );
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
  });
});