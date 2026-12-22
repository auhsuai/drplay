import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { handleWorkerMessage, refreshTokenAndRetry } from "./proSync.worker";
import type { SyncRetryState } from "./proSync.worker";
import { syncRetryDeps } from "./tokenRefresh";
import { captureError } from "../utils/errorLog";
import {
  FIXTURE_EMAIL,
  START_PAGE_TOKEN_KEY_LOCAL,
  audioFileRow,
  resetSyncTables,
  stubSelfWithTokenReply,
  stubSelfWithRefreshFailedReply,
  stubFullSyncRoutes,
} from "./proSyncWorker.testUtils";

vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));

describe("sync storage invariant (no root fallback for unverified parents)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("does not persist a buildOwnerRow row whose Drive response omits parents", async () => {
    await resetSyncTables();
    const { posted } = stubFullSyncRoutes(
      {
        audio: [
          () =>
            new Response(
              JSON.stringify({
                files: [
                  {
                    id: "no-parent",
                    name: "no-parent.mp3",
                    mimeType: "audio/mpeg",
                  },
                  audioFileRow("with-parent"),
                ],
              }),
              { status: 200 },
            ),
        ],
      },
      { startToken: "start-inv" },
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-inv", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    // The whole-library query can return shared items without a usable parent;
    // the invariant skips them instead of planting them under "root".
    expect(await db.files.get([FIXTURE_EMAIL, "no-parent"])).toBeUndefined();
    expect(await db.files.get([FIXTURE_EMAIL, "with-parent"])).toBeDefined();
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
  });

  it("does not persist a delta change whose file omits parents", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-delta-inv",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          changes: [
            {
              fileId: "delta-no-parent",
              file: {
                id: "delta-no-parent",
                name: "x.mp3",
                mimeType: "audio/mpeg",
              },
            },
            {
              fileId: "delta-with-parent",
              file: {
                id: "delta-with-parent",
                name: "y.mp3",
                mimeType: "audio/mpeg",
                parents: ["root"],
              },
            },
          ],
          newStartPageToken: "start-delta-next",
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-delta-inv", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(
      await db.files.get([FIXTURE_EMAIL, "delta-no-parent"]),
    ).toBeUndefined();
    expect(
      await db.files.get([FIXTURE_EMAIL, "delta-with-parent"]),
    ).toBeDefined();
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
  });
});

describe("parentless-skip telemetry (intentional skip, not a failure)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  function parentlessSkipLogs(): Array<{ message: string }> {
    return vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0])
      .filter((entry) => entry.message.includes("kind=parentless-skip"));
  }

  function dbFileRowsParentlessLogs(): Array<{ message: string }> {
    return vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0])
      .filter(
        (entry) =>
          entry.source === "db/fileRows" &&
          entry.message.includes("parentless-rows-skipped"),
      );
  }

  it("delta: defers a parentless change without warning, posts SYNC_COMPLETE and still advances the checkpoint", async () => {
    await resetSyncTables();
    vi.mocked(captureError).mockClear();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-s07",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          changes: [
            {
              fileId: "s07-orphan",
              file: {
                id: "s07-orphan",
                name: "orphan.mp3",
                mimeType: "audio/mpeg",
              },
            },
            {
              fileId: "s07-parented",
              file: {
                id: "s07-parented",
                name: "parented.mp3",
                mimeType: "audio/mpeg",
                parents: ["root"],
              },
            },
          ],
          newStartPageToken: "start-s07-next",
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-s07", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    // The parentless row stays out of db.files (no fake parent, no root
    // fallback) — and it is deliberately NOT reported as a sync failure.
    expect(await db.files.get([FIXTURE_EMAIL, "s07-orphan"])).toBeUndefined();
    expect(await db.files.get([FIXTURE_EMAIL, "s07-parented"])).toBeDefined();
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
    expect(posted).not.toContainEqual({ type: "SYNC_ERROR" });
    // Livelock guard: the cursor still steps past the window.
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-s07-next" }),
    );

    // A parentless delta change is deferred into the durable pending list, not
    // declared dead: no skip warning yet and no duplicate db/fileRows warning.
    expect(parentlessSkipLogs()).toHaveLength(0);
    expect(dbFileRowsParentlessLogs()).toHaveLength(0);
  });

  it("delta: a deferred parentless change is re-delivered and indexed once its parent becomes available", async () => {
    await resetSyncTables();
    vi.mocked(captureError).mockClear();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-p1",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi.fn().mockImplementation((input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/changes")) {
        if (url.searchParams.get("pageToken") === "start-p1") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                changes: [
                  {
                    fileId: "p1",
                    file: {
                      id: "p1",
                      name: "orphan.mp3",
                      mimeType: "audio/mpeg",
                    },
                  },
                ],
                newStartPageToken: "start-p1-next",
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              changes: [],
              newStartPageToken: "start-p1-next",
            }),
            { status: 200 },
          ),
        );
      }
      if (url.pathname.endsWith("/files/p1")) {
        // Drive propagation caught up: the file now proves its parent.
        return Promise.resolve(
          new Response(JSON.stringify({ parents: ["folder-1"] }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-p1", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(await db.files.get([FIXTURE_EMAIL, "p1"])).toBeUndefined();
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-p1-next" }),
    );
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
    expect(parentlessSkipLogs()).toHaveLength(0);
    expect(dbFileRowsParentlessLogs()).toHaveLength(0);

    // Next poll resolves the durable pending change (window advanced, so the
    // change itself is never re-delivered by Drive).
    await handleWorkerMessage({
      data: { type: "sync", token: "tok-p1", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(await db.files.get([FIXTURE_EMAIL, "p1"])).toMatchObject({
      name: "orphan.mp3",
      parentId: "folder-1",
    });
    expect(parentlessSkipLogs()).toHaveLength(0);
    expect(dbFileRowsParentlessLogs()).toHaveLength(0);
  });

  it("delta: a parentless change for an already indexed row keeps the existing parent and applies the update", async () => {
    await resetSyncTables();
    vi.mocked(captureError).mockClear();
    await db.files.put({
      id: "p2",
      name: "old-name.mp3",
      mimeType: "audio/mpeg",
      parentId: "folder-old",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: FIXTURE_EMAIL,
    });
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-p2",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [
              {
                fileId: "p2",
                file: {
                  id: "p2",
                  name: "renamed.mp3",
                  mimeType: "audio/mpeg",
                },
              },
            ],
            newStartPageToken: "start-p2-next",
          }),
          { status: 200 },
        ),
      ),
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-p2", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(await db.files.get([FIXTURE_EMAIL, "p2"])).toMatchObject({
      name: "renamed.mp3",
      parentId: "folder-old",
    });
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
    expect(parentlessSkipLogs()).toHaveLength(0);
    expect(dbFileRowsParentlessLogs()).toHaveLength(0);
  });

  it("delta: a provably dead pending parentless change is recorded once and never re-warned", async () => {
    await resetSyncTables();
    vi.mocked(captureError).mockClear();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-p3",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    let fileLookupCount = 0;
    const fetchMock = vi.fn().mockImplementation((input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/changes")) {
        if (url.searchParams.get("pageToken") === "start-p3") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                changes: [
                  {
                    fileId: "p3",
                    file: {
                      id: "p3",
                      name: "shared-only.mp3",
                      mimeType: "audio/mpeg",
                    },
                  },
                ],
                newStartPageToken: "start-p3-next",
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              changes: [],
              newStartPageToken: "start-p3-next",
            }),
            { status: 200 },
          ),
        );
      }
      if (url.pathname.endsWith("/files/p3")) {
        fileLookupCount += 1;
        // Drive answers authoritatively: the file has no provable parent.
        return Promise.resolve(
          new Response(JSON.stringify({ parents: [] }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-p3", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    const keys = await db.syncState.toCollection().primaryKeys();
    const pendingKey = keys.find((key) => key !== START_PAGE_TOKEN_KEY_LOCAL);
    expect(pendingKey).toBeDefined();
    const pendingRow = await db.syncState.get(pendingKey as string);
    const aged = JSON.parse(JSON.stringify(pendingRow?.value)) as Array<{
      firstSeenAt: number;
    }>;
    for (const entry of aged) {
      entry.firstSeenAt = Date.now() - 60 * 60 * 1000;
    }
    await db.syncState.put({ key: pendingKey as string, value: aged });

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-p3", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(await db.files.get([FIXTURE_EMAIL, "p3"])).toBeUndefined();
    expect(await db.syncState.get(pendingKey as string)).toBeUndefined();
    expect(parentlessSkipLogs()).toHaveLength(1);
    expect(parentlessSkipLogs()[0]?.message).toContain(
      "skippedParentlessCount=1",
    );
    expect(dbFileRowsParentlessLogs()).toHaveLength(0);
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });

    // Third poll: the dead entry is gone, so no repeat warning or lookup.
    await handleWorkerMessage({
      data: { type: "sync", token: "tok-p3", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(fileLookupCount).toBe(1);
    expect(parentlessSkipLogs()).toHaveLength(1);
    expect(dbFileRowsParentlessLogs()).toHaveLength(0);
  });

  it("full-sync: emits ONE parentless-skip telemetry line per page and still completes", async () => {
    await resetSyncTables();
    vi.mocked(captureError).mockClear();
    const { posted } = stubFullSyncRoutes(
      {
        audio: [
          () =>
            new Response(
              JSON.stringify({
                files: [
                  {
                    id: "s07-fs-orphan",
                    name: "fs-orphan.mp3",
                    mimeType: "audio/mpeg",
                  },
                  audioFileRow("s07-fs-parented"),
                ],
              }),
              { status: 200 },
            ),
        ],
      },
      { startToken: "start-s07-fs" },
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-s07-fs", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(
      await db.files.get([FIXTURE_EMAIL, "s07-fs-orphan"]),
    ).toBeUndefined();
    expect(
      await db.files.get([FIXTURE_EMAIL, "s07-fs-parented"]),
    ).toBeDefined();
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });

    const logs = parentlessSkipLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.message).toContain("skippedParentlessCount=1");
  });

  it("emits NO parentless-skip line when every row has a provable parent", async () => {
    await resetSyncTables();
    vi.mocked(captureError).mockClear();
    const { posted } = stubFullSyncRoutes(
      {
        audio: [
          () =>
            new Response(JSON.stringify({ files: [audioFileRow("s07-ok")] }), {
              status: 200,
            }),
        ],
      },
      { startToken: "start-s07-ok" },
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-s07-ok", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(await db.files.get([FIXTURE_EMAIL, "s07-ok"])).toBeDefined();
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
    expect(parentlessSkipLogs()).toHaveLength(0);
  });
});

describe("full-sync reports SYNC_ERROR when a later page fails to parse", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("posts SYNC_ERROR (never COMPLETE) and does NOT persist the fresh start token", async () => {
    await resetSyncTables();
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ startPageToken: "start-9" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            files: [audioFileRow("bp1")],
            nextPageToken: "pg2",
          }),
          { status: 200 },
        ),
      )
      // Page 2 of 2 returns a body that is not valid JSON → parseDriveJson throws.
      .mockResolvedValueOnce(new Response("<not-json>", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-c" },
    } as MessageEvent);

    expect(posted).toContainEqual({ type: "SYNC_ERROR" });
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
  });
});

describe("full-sync reports SYNC_ERROR when bulkPut fails mid-sync", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("posts SYNC_ERROR (never COMPLETE) and does NOT persist the fresh start token", async () => {
    await resetSyncTables();
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ startPageToken: "start-8" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [audioFileRow("bf1")] }), {
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(db.files, "bulkPut").mockRejectedValueOnce(
      new Error("simulated bulkPut failure"),
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-d" },
    } as MessageEvent);

    expect(posted).toContainEqual({ type: "SYNC_ERROR" });
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
  });
});

describe("full-sync reports SYNC_ERROR when a pagination page returns an HTTP failure", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("mid-pagination 400: posts SYNC_ERROR (never COMPLETE), does NOT persist the fresh start token, keeps page-1 rows", async () => {
    await resetSyncTables();
    const { posted } = stubFullSyncRoutes({
      folders: [
        () =>
          new Response(
            JSON.stringify({
              files: [audioFileRow("p1a")],
              nextPageToken: "pg2",
            }),
            { status: 200 },
          ),
        // Mid-chain token issued by THIS pass: a 400 here is a failure, not a
        // stale-checkpoint restart.
        () => new Response("{}", { status: 400 }),
      ],
    });

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-mid400", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(posted).toContainEqual({ type: "SYNC_ERROR" });
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    // A partially synced library must not be branded complete: persisting
    // start-1 here would permanently skip the un-fetched [pg2…] pages.
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
    // Already-persisted page-1 rows stay (the replay is idempotent bulkPut).
    expect(await db.files.get([FIXTURE_EMAIL, "p1a"])).toBeDefined();
  });

  it("first-page 400: posts SYNC_ERROR, does NOT save the token and does NOT run the non-playable cleanup", async () => {
    await resetSyncTables();
    await db.files.bulkPut([
      {
        id: "wvx-old",
        name: "old.wvx",
        mimeType: "audio/x-wavpack",
        parentId: "root",
        size: 1,
        trashed: false,
        isFolder: false,
        userEmail: FIXTURE_EMAIL,
      },
    ]);
    const { posted } = stubFullSyncRoutes(
      {
        audio: [() => new Response("{}", { status: 400 })],
      },
      { startToken: "start-2" },
    );

    await handleWorkerMessage({
      data: {
        type: "sync",
        token: "tok-first400",
        userEmail: FIXTURE_EMAIL,
      },
    } as MessageEvent);

    expect(posted).toContainEqual({ type: "SYNC_ERROR" });
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
    // Cleanup only ever runs at full-sync COMPLETION — a failed pass with a
    // zero-page library must not mass-delete rows it never refreshed.
    expect(await db.files.get([FIXTURE_EMAIL, "wvx-old"])).toBeDefined();
  });
});

describe("delta-sync reports SYNC_ERROR instead of advancing or stalling on an HTTP failure", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("mid-pagination 400 after a newStartPageToken: posts SYNC_ERROR (never COMPLETE), keeps the OLD stored token", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            changes: [
              {
                fileId: "d1",
                file: { id: "d1", name: "d1.mp3", mimeType: "audio/mpeg" },
              },
            ],
            newStartPageToken: "start-mid",
            nextPageToken: "pg2",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-delta400" },
    } as MessageEvent);

    expect(posted).toContainEqual({ type: "SYNC_ERROR" });
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    // An earlier page already delivered start-mid, but page 2 never arrived:
    // advancing the cursor here would permanently skip the un-fetched window.
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
  });

  it("first-page 400: posts SYNC_ERROR and keeps the stored token untouched", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-keep",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-delta-first400" },
    } as MessageEvent);

    expect(posted).toContainEqual({ type: "SYNC_ERROR" });
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-keep" }),
    );
  });
});

describe("worker releases its 401 wait when the main thread cannot refresh", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("resolves the pending token-refresh wait with false immediately on a refresh_failed reply (was: stalled until the timeout)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("self", { postMessage: () => {} });
    const state: SyncRetryState = { count: 0, max: 3 };

    const pending = refreshTokenAndRetry(
      state,
      syncRetryDeps,
      "full-sync/files",
    );
    await handleWorkerMessage({
      data: { type: "refresh_failed" },
    } as MessageEvent);

    await expect(pending).resolves.toBe(false);
    expect(state.count).toBe(1);
  });

  it("a sync whose refresh fails posts SYNC_ERROR through the honest exit path", async () => {
    const posted = stubSelfWithRefreshFailedReply();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ startPageToken: "start-f" }), {
          status: 200,
        }),
      )
      .mockResolvedValue(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-norefresh" },
    } as MessageEvent);

    expect(posted).toContainEqual({ type: "SYNC_ERROR" });
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
  });
});
