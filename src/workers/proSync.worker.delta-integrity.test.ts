import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { performDeltaSync } from "./deltaSync";

import { START_PAGE_TOKEN_KEY_LOCAL, resetSyncTables, stubSelfWithTokenReply, DELTA_OWNER, OTHER_DELTA_OWNER, postedCount, deltaFileChange, deltaFolderChange, primeWorkerToken, seedTokenRow } from "./proSyncWorker.testUtils";
vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));
describe("delta-sync apply integrity (Group A)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });
  it("A1: file upsert failure posts exactly one SYNC_ERROR, zero COMPLETE and keeps the previous token", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("a1", "a1.mp3")],
            newStartPageToken: "start-new",
          }),
          { status: 200 },
        ),
      ),
    );
    vi.spyOn(db.files, "bulkPut").mockRejectedValueOnce(
      new Error("simulated upsert failure"),
    );
    await primeWorkerToken("tok-a1");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    // The failed change was never applied, so the window must be replayed.
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
    expect(await db.files.get([DELTA_OWNER, "a1"])).toBeUndefined();
  });
  it("A2: removal delete failure posts exactly one SYNC_ERROR, zero COMPLETE and keeps the previous token", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.put(seedTokenRow("a2", "a2.mp3", DELTA_OWNER));
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [{ fileId: "a2", removed: true }],
            newStartPageToken: "start-new",
          }),
          { status: 200 },
        ),
      ),
    );
    vi.spyOn(db.files, "delete").mockRejectedValueOnce(
      new Error("simulated delete failure"),
    );
    await primeWorkerToken("tok-a2");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
    // The undeleted row is exactly why the cursor must stay put.
    expect(await db.files.get([DELTA_OWNER, "a2"])).toBeDefined();
  });
  it("A3: a failure after an earlier successful change keeps that write but never advances the token", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.put(seedTokenRow("a3-del", "a3-del.mp3", DELTA_OWNER));
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [
              deltaFileChange("a3-new", "a3-new.mp3"),
              { fileId: "a3-del", removed: true },
            ],
            newStartPageToken: "start-new",
          }),
          { status: 200 },
        ),
      ),
    );
    vi.spyOn(db.files, "delete").mockRejectedValueOnce(
      new Error("simulated delete failure"),
    );
    await primeWorkerToken("tok-a3");
    await performDeltaSync("start-old", DELTA_OWNER);
    // Per-change isolation: the first change landed.
    expect(await db.files.get([DELTA_OWNER, "a3-new"])).toBeDefined();
    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
  });
  it("A4: failed pass then clean replay converges the mirror and advances the token only on the replay", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.put(seedTokenRow("a4-del", "a4-del.mp3", DELTA_OWNER));
    const posted = stubSelfWithTokenReply("fresh-token");
    const changesPayload = JSON.stringify({
      changes: [
        deltaFileChange("a4-new", "a4-new.mp3"),
        { fileId: "a4-del", removed: true },
      ],
      newStartPageToken: "start-new",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => {
        return Promise.resolve(new Response(changesPayload, { status: 200 }));
      }),
    );
    await primeWorkerToken("tok-a4");
    vi.spyOn(db.files, "delete").mockRejectedValueOnce(
      new Error("simulated delete failure"),
    );
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
    // The next poll replays the very same window (old token) — now cleanly.
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(await db.files.get([DELTA_OWNER, "a4-new"])).toBeDefined();
    expect(await db.files.get([DELTA_OWNER, "a4-del"])).toBeUndefined();
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-new" }),
    );
  });
});
describe("delta-sync unsupported-change cleanup (Group B)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });
  it("B1: an mp3 renamed to .txt removes the stale mirror row", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.put(seedTokenRow("b1", "song.mp3", DELTA_OWNER));
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("b1", "song.txt", "text/plain")],
            newStartPageToken: "start-b1",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-b1");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(await db.files.get([DELTA_OWNER, "b1"])).toBeUndefined();
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-b1" }),
    );
  });
  it("B2: a .mp3 renamed to .flac updates the existing row instead of deleting it", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.put(seedTokenRow("b2", "song.mp3", DELTA_OWNER));
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("b2", "song.flac", "audio/flac")],
            newStartPageToken: "start-b2",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-b2");
    await performDeltaSync("start-old", DELTA_OWNER);
    const row = await db.files.get([DELTA_OWNER, "b2"]);
    expect(row).toBeDefined();
    expect(row?.name).toBe("song.flac");
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
  });
  it("B3: a folder with no media extension is still persisted, never deleted", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFolderChange("b3", "Album Folder")],
            newStartPageToken: "start-b3",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-b3");
    await performDeltaSync("start-old", DELTA_OWNER);
    const row = await db.files.get([DELTA_OWNER, "b3"]);
    expect(row).toBeDefined();
    expect(row?.isFolder).toBe(true);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
  });
  it("B4: the same file id under two accounts — only the synced account's row is removed", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.bulkPut([
      seedTokenRow("b4", "shared.mp3", DELTA_OWNER),
      seedTokenRow("b4", "shared.mp3", OTHER_DELTA_OWNER),
    ]);
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("b4", "shared.pdf", "application/pdf")],
            newStartPageToken: "start-b4",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-b4");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(await db.files.get([DELTA_OWNER, "b4"])).toBeUndefined();
    expect(await db.files.get([OTHER_DELTA_OWNER, "b4"])).toBeDefined();
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
  });
  it("B5: an unsupported change with no existing row is a no-op — no crash, no broad deletion", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.put(seedTokenRow("b5-keep", "keep.mp3", DELTA_OWNER));
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("b5-absent", "ghost.txt", "text/plain")],
            newStartPageToken: "start-b5",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-b5");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(await db.files.get([DELTA_OWNER, "b5-absent"])).toBeUndefined();
    expect(await db.files.get([DELTA_OWNER, "b5-keep"])).toBeDefined();
    expect(await db.files.count()).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
  });
});
describe("delta-sync classification requires a usable mimeType (Group F)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });
  it("F1: a change with NO mimeType keeps the existing row and blocks the checkpoint", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const seeded = seedTokenRow("f1", "song.mp3", DELTA_OWNER);
    await db.files.put(seeded);
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [
              {
                fileId: "f1",
                file: { id: "f1", name: "song-renamed.txt", parents: ["root"] },
              },
            ],
            newStartPageToken: "start-f1",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-f1");
    await performDeltaSync("start-old", DELTA_OWNER);
    // The row was NOT deleted and NOT overwritten.
    expect(await db.files.get([DELTA_OWNER, "f1"])).toEqual(seeded);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
  });
  it("F2: a change with an EMPTY mimeType keeps the existing row and blocks the checkpoint", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const seeded = seedTokenRow("f2", "song.mp3", DELTA_OWNER);
    await db.files.put(seeded);
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("f2", "song-renamed.txt", "")],
            newStartPageToken: "start-f2",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-f2");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(await db.files.get([DELTA_OWNER, "f2"])).toEqual(seeded);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
  });
  it("F3: a WHITESPACE-ONLY mimeType is not usable — row kept, checkpoint blocked", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const seeded = seedTokenRow("f3", "song.mp3", DELTA_OWNER);
    await db.files.put(seeded);
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("f3", "song-renamed.txt", "   ")],
            newStartPageToken: "start-f3",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-f3");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(await db.files.get([DELTA_OWNER, "f3"])).toEqual(seeded);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
  });
  it("F4: complete metadata for an unsupported file still removes only the synced account's row", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.bulkPut([
      seedTokenRow("f4", "song.mp3", DELTA_OWNER),
      seedTokenRow("f4", "song.mp3", OTHER_DELTA_OWNER),
    ]);
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFileChange("f4", "song.txt", "text/plain")],
            newStartPageToken: "start-f4",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-f4");
    await performDeltaSync("start-old", DELTA_OWNER);
    expect(await db.files.get([DELTA_OWNER, "f4"])).toBeUndefined();
    expect(await db.files.get([OTHER_DELTA_OWNER, "f4"])).toBeDefined();
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-f4" }),
    );
  });
  it("F5: a folder change with no media extension is still upserted, never deleted", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [deltaFolderChange("f5", "Album Folder")],
            newStartPageToken: "start-f5",
          }),
          { status: 200 },
        ),
      ),
    );
    await primeWorkerToken("tok-f5");
    await performDeltaSync("start-old", DELTA_OWNER);
    const row = await db.files.get([DELTA_OWNER, "f5"]);
    expect(row).toBeDefined();
    expect(row?.isFolder).toBe(true);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
  });
});