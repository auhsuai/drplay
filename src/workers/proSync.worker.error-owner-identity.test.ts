import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { handleWorkerMessage } from "./proSync.worker";
import { syncRetry } from "./syncState";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";
import { captureError } from "../utils/errorLog";
import { FIXTURE_EMAIL, START_PAGE_TOKEN_KEY_LOCAL, audioFileRow, resetSyncTables, stubSelfWithTokenReply, stubSelfWithRefreshFailedReply, stubFullSyncRoutes, WIRE_EMAIL, ownedRow } from "./proSyncWorker.testUtils";

vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));

describe("terminal signals: exactly one SYNC_ERROR per failed pass", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    syncRetry.count = 0;
    await resetSyncTables();
  });

  function countSyncErrors(posted: Array<{ type: string }>): number {
    return posted.filter((m) => m.type === "SYNC_ERROR").length;
  }

  it("start-pageToken 401 whose refresh fails posts exactly one SYNC_ERROR", async () => {
    await resetSyncTables();
    syncRetry.count = 0;
    const posted = stubSelfWithRefreshFailedReply();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-start401", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(countSyncErrors(posted)).toBe(1);
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
  });

  it("start-pageToken network failure (fetch rejects) posts exactly one SYNC_ERROR", async () => {
    await resetSyncTables();
    syncRetry.count = 0;
    const posted = stubSelfWithRefreshFailedReply();
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-net-down", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(countSyncErrors(posted)).toBe(1);
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
  });

  it("budget-exhausted 401 at the files loop posts exactly one SYNC_ERROR (no double signal)", async () => {
    await resetSyncTables();
    syncRetry.count = 3; // budget already exhausted (sticky across passes)
    const posted = stubSelfWithRefreshFailedReply();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ startPageToken: "start-x" }), {
          status: 200,
        }),
      )
      .mockResolvedValue(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-budget", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(countSyncErrors(posted)).toBe(1);
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
  });
});

describe("bounded 401 auth retries per call", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    syncRetry.count = 0;
    await resetSyncTables();
  });

  it("stops refreshing at the ceiling even when the NEXT response would succeed (bound is per call)", async () => {
    await resetSyncTables();
    syncRetry.count = 0;
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValue(
        new Response(JSON.stringify({ startPageToken: "start-late" }), {
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-401-bound", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    // 1 initial attempt + 3 bounded auth retries, then give up honestly —
    // the unbounded loop used to keep refreshing until the 200 arrived.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(posted.filter((m) => m.type === "SYNC_ERROR")).toHaveLength(1);
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toBeUndefined();
  });

  it("gives up on an always-401 Drive even though every refresh succeeds", async () => {
    await resetSyncTables();
    syncRetry.count = 0;
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-401-loop", userEmail: FIXTURE_EMAIL },
    } as MessageEvent);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(posted.filter((m) => m.type === "SYNC_ERROR")).toHaveLength(1);
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
  });
});

describe("auth-ceiling log names the real exit reason", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    syncRetry.count = 0;
    await resetSyncTables();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Answers each TOKEN_EXPIRED with the next scripted reply: a token string
  // refreshes successfully, "refresh_failed" releases the wait as false.
  function stubScriptedRefreshReplies(
    replies: string[],
  ): Array<{ type: string }> {
    const posted: Array<{ type: string }> = [];
    let call = 0;
    vi.stubGlobal("self", {
      postMessage: (msg: { type: string }) => {
        posted.push(msg);
        if (msg.type === "TOKEN_EXPIRED") {
          const reply =
            replies[Math.min(call, replies.length - 1)] ?? "refresh_failed";
          call += 1;
          setTimeout(() => {
            void handleWorkerMessage({
              data:
                reply === "refresh_failed"
                  ? { type: "refresh_failed" }
                  : { type: "token", token: reply },
            } as MessageEvent);
          }, 0);
        }
      },
    });
    return posted;
  }

  function ceilingLogCalls(): number {
    return vi
      .mocked(captureError)
      .mock.calls.filter((call) =>
        call[0].message.includes("max-auth-attempts-per-call"),
      ).length;
  }

  it("does NOT log the ceiling when the loop stops because the LAST refresh failed", async () => {
    await resetSyncTables();
    syncRetry.count = 0;
    const posted = stubScriptedRefreshReplies([
      "fresh-1",
      "fresh-2",
      "refresh_failed",
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: {
        type: "sync",
        token: "tok-last-fail",
        userEmail: FIXTURE_EMAIL,
      },
    } as MessageEvent);

    // 1 initial fetch + one refetch after each of the 2 successful refreshes;
    // the third refresh fails → break, response is still the previous 401.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(ceilingLogCalls()).toBe(0);
    expect(posted.filter((m) => m.type === "SYNC_ERROR")).toHaveLength(1);
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
  });

  it("logs the ceiling exactly once when refresh keeps succeeding but Drive always answers 401", async () => {
    await resetSyncTables();
    syncRetry.count = 0;
    const posted = stubScriptedRefreshReplies([
      "fresh-1",
      "fresh-2",
      "fresh-3",
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: {
        type: "sync",
        token: "tok-real-ceiling",
        userEmail: FIXTURE_EMAIL,
      },
    } as MessageEvent);

    // 1 initial fetch + 3 bounded auth retries, then give up honestly.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(ceilingLogCalls()).toBe(1);
    expect(posted.filter((m) => m.type === "SYNC_ERROR")).toHaveLength(1);
    expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
  });
});

describe("sync stamps every row with the userEmail from the wire frame", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("full-sync persists rows under [userEmail+id] from the message, never under 'default'", async () => {
    await resetSyncTables();
    const { posted } = stubFullSyncRoutes(
      {
        audio: [
          () =>
            new Response(JSON.stringify({ files: [audioFileRow("ua1")] }), {
              status: 200,
            }),
        ],
      },
      { startToken: "start-a" },
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-owner", userEmail: WIRE_EMAIL },
    } as MessageEvent);

    expect(await db.files.get([WIRE_EMAIL, "ua1"])).toBeDefined();
    expect(await db.files.get([DEFAULT_USER_EMAIL, "ua1"])).toBeUndefined();
    expect(await db.files.count()).toBe(1);
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
  });

  it("delta-sync applies changes under the message email (put) and deletes by [userEmail+id]", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    await db.files.bulkPut([ownedRow("del-me")]);
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          changes: [
            {
              fileId: "dx9",
              file: {
                id: "dx9",
                name: "dx9.mp3",
                mimeType: "audio/mpeg",
                parents: ["root"],
              },
            },
            { fileId: "del-me", removed: true },
          ],
          newStartPageToken: "start-new",
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-delta-owner", userEmail: WIRE_EMAIL },
    } as MessageEvent);

    // Put landed under the real account...
    expect(await db.files.get([WIRE_EMAIL, "dx9"])).toBeDefined();
    expect(await db.files.get([DEFAULT_USER_EMAIL, "dx9"])).toBeUndefined();
    // ...and the removal deleted by the SAME account's compound key.
    expect(await db.files.get([WIRE_EMAIL, "del-me"])).toBeUndefined();
    expect(posted).toContainEqual({ type: "SYNC_COMPLETE" });
  });
});

describe("sync without a usable owner email is rejected before any write", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it.each([
    ["missing userEmail", undefined],
    ["empty userEmail", ""],
    ["sentinel userEmail", DEFAULT_USER_EMAIL],
  ])(
    "%s: posts SYNC_ERROR (never COMPLETE) and writes ZERO rows",
    async (_label, userEmail) => {
      await resetSyncTables();
      const posted = stubSelfWithTokenReply("fresh-token");
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ startPageToken: "start-z" }), {
            status: 200,
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ files: [audioFileRow("uz1")] }), {
            status: 200,
          }),
        );
      vi.stubGlobal("fetch", fetchMock);

      await handleWorkerMessage({
        data:
          userEmail === undefined
            ? { type: "sync", token: "tok-gate" }
            : { type: "sync", token: "tok-gate", userEmail },
      } as MessageEvent);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(posted).toContainEqual({ type: "SYNC_ERROR" });
      expect(posted).not.toContainEqual({ type: "SYNC_COMPLETE" });
      expect(await db.files.count()).toBe(0);
      // The gate must not consume the run either — no cursor was advanced.
      expect(
        await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL),
      ).toBeUndefined();
    },
  );
});
