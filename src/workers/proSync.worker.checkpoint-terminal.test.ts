import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type DriveFile } from "../db/db";
import { handleWorkerMessage, partitionValidFiles } from "./proSync.worker";
import { performDeltaSync } from "./deltaSync";
import { performFullSync } from "./fullSync";
import { partitionClassifiableFiles } from "./driveMapping";
import { buildParentToChildren, buildSearchIndex, computeRootMembership, loadRealMetadata } from "../search/searchEngine";
import { captureError } from "../utils/errorLog";
import { START_PAGE_TOKEN_KEY_LOCAL, audioFileRow, resetSyncTables, stubSelfWithTokenReply, stubFullSyncRoutes, DELTA_OWNER, postedCount, deltaFileChange, primeWorkerToken } from "./proSyncWorker.testUtils";

vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));

describe("checkpoint persistence is part of success (Groups C and D)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("C1: a rejected delta checkpoint put posts exactly one SYNC_ERROR and leaves the old token", async () => {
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
            changes: [deltaFileChange("c1", "c1.mp3")],
            newStartPageToken: "start-new",
          }),
          { status: 200 },
        ),
      ),
    );
    vi.spyOn(db.syncState, "put").mockRejectedValueOnce(
      new Error("simulated syncState failure"),
    );

    await primeWorkerToken("tok-c1");
    await performDeltaSync("start-old", DELTA_OWNER);

    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-old" }),
    );
  });

  it("D1: a rejected full-sync checkpoint put posts exactly one SYNC_ERROR, keeps the old token and never reaches the success tail", async () => {
    await resetSyncTables();
    // A real previous token (the pass must not be brandable complete).
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-prev",
    });
    await db.files.put({
      id: "d1-stale",
      name: "stale.wvx",
      mimeType: "audio/x-wavpack",
      parentId: "root",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: DELTA_OWNER,
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.includes("startPageToken")) {
          return Promise.resolve(
            new Response(JSON.stringify({ startPageToken: "start-fresh" }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ files: [audioFileRow("d1-new")] }), {
            status: 200,
          }),
        );
      }),
    );
    vi.spyOn(db.syncState, "put").mockRejectedValueOnce(
      new Error("simulated syncState failure"),
    );

    await primeWorkerToken("tok-d1");
    await performFullSync(DELTA_OWNER);

    expect(postedCount(posted, "SYNC_ERROR")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-prev" }),
    );
    // The success tail (cleanup sweep) was never reached.
    expect(await db.files.get([DELTA_OWNER, "d1-stale"])).toBeDefined();
  });
});

describe("terminal-signal contracts (Group E)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetSyncTables();
  });

  it("E1: a successful full sync posts exactly one SYNC_COMPLETE and no SYNC_ERROR", async () => {
    await resetSyncTables();
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.includes("startPageToken")) {
          return Promise.resolve(
            new Response(JSON.stringify({ startPageToken: "start-ok" }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ files: [audioFileRow("e1")] }), {
            status: 200,
          }),
        );
      }),
    );

    await primeWorkerToken("tok-e1");
    await performFullSync(DELTA_OWNER);

    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-ok" }),
    );
  });

  it("E2: a successful delta run posts exactly one SYNC_COMPLETE and no SYNC_ERROR", async () => {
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
            changes: [deltaFileChange("e2", "e2.mp3")],
            newStartPageToken: "start-e2",
          }),
          { status: 200 },
        ),
      ),
    );

    await primeWorkerToken("tok-e2");
    await performDeltaSync("start-old", DELTA_OWNER);

    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(await db.files.get([DELTA_OWNER, "e2"])).toBeDefined();
  });

  it("E3: a no-change run (same startPageToken, no changes) posts exactly one SYNC_COMPLETE and saves nothing", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-same",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ changes: [], newStartPageToken: "start-same" }),
            { status: 200 },
          ),
        ),
    );
    const putSpy = vi.spyOn(db.syncState, "put");

    await primeWorkerToken("tok-e3");
    await performDeltaSync("start-same", DELTA_OWNER);

    // Previously this run posted NOTHING, leaving the poller waiting forever.
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(putSpy).not.toHaveBeenCalled();
    expect(await db.syncState.get(START_PAGE_TOKEN_KEY_LOCAL)).toEqual(
      expect.objectContaining({ value: "start-same" }),
    );
  });

  it("E4: a second sync while one is in flight still posts SYNC_BUSY once and completes the first", async () => {
    await resetSyncTables();
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY_LOCAL,
      value: "start-old",
    });
    const posted = stubSelfWithTokenReply("fresh-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              changes: [deltaFileChange("e4", "e4.mp3")],
              newStartPageToken: "start-e4",
            }),
            { status: 200 },
          ),
        ),
      ),
    );

    const first = handleWorkerMessage({
      data: { type: "sync", token: "tok-e4", userEmail: DELTA_OWNER },
    } as MessageEvent);
    const second = handleWorkerMessage({
      data: { type: "sync", token: "tok-e4", userEmail: DELTA_OWNER },
    } as MessageEvent);
    await Promise.all([first, second]);

    expect(postedCount(posted, "SYNC_BUSY")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(await db.files.get([DELTA_OWNER, "e4"])).toBeDefined();
  });

  it("E5: a sync frame with an empty token still posts SYNC_NO_TOKEN and fetches nothing", async () => {
    await resetSyncTables();
    const posted = stubSelfWithTokenReply("fresh-token");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await handleWorkerMessage({
      data: { type: "sync", token: "", userEmail: DELTA_OWNER },
    } as MessageEvent);

    expect(postedCount(posted, "SYNC_NO_TOKEN")).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(0);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("full-sync classification precondition (S-02)", () => {
  const S02_OWNER = "s02-owner@example.com";

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await resetSyncTables();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Full-sync pass with one files page in the AUDIO chain (the other two
  // chains answer empty pages). Routed by `q`, never by call order: the chains
  // page in parallel, and the unclassifiable bucket must be logged exactly once
  // per page (an order-based mock would feed the same page to all three).
  function stubFullSyncPages(files: Array<Record<string, unknown>>) {
    return stubFullSyncRoutes(
      {
        audio: [() => new Response(JSON.stringify({ files }), { status: 200 })],
      },
      { startToken: "start-s02" },
    );
  }

  // The legacy shape a pre-fix pass wrote for a folder whose mimeType was
  // missing: a non-folder row with a non-playable name and a proven parent.
  function legacyMalformedFolderRow(id: string, name: string) {
    return {
      id,
      name,
      mimeType: "audio/x-wavpack",
      parentId: "root",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: S02_OWNER,
    };
  }

  const unclassifiablePageShapes: Array<{
    label: string;
    mimeType: string | undefined;
  }> = [
    { label: "ABSENT", mimeType: undefined },
    { label: "EMPTY", mimeType: "" },
    { label: "WHITESPACE-ONLY", mimeType: "   " },
  ];

  for (const { label, mimeType } of unclassifiablePageShapes) {
    it(`keeps a ${label} mimeType folder row out of the sweep and its subtree in root membership`, async () => {
      await resetSyncTables();
      const seeded = legacyMalformedFolderRow("s02-folder", "Album");
      await db.files.put(seeded);
      const { posted } = stubFullSyncPages([
        {
          id: "s02-folder",
          name: "Album",
          ...(mimeType !== undefined ? { mimeType } : {}),
          parents: ["root"],
        },
        {
          id: "s02-child",
          name: "child.flac",
          mimeType: "audio/flac",
          parents: ["s02-folder"],
        },
      ]);

      await primeWorkerToken("tok-s02");
      await performFullSync(S02_OWNER);

      // Not written: apart from the pass stamp this row is byte-identical to
      // the seeded one (the page's own mimeType never reaches the DB) ...
      const { seenPassId, ...untouched } = (await db.files.get([
        S02_OWNER,
        "s02-folder",
      ])) as DriveFile & { seenPassId?: string };
      expect(untouched).toEqual(seeded);
      // ... and the pass stamp (slice 3A) is what keeps it out of the sweep.
      expect(seenPassId).toEqual(expect.any(String));
      // ... and not swept: the id was seen as unclassifiable in this pass.
      const stored = await db.files.get([S02_OWNER, "s02-folder"]);
      expect(stored).toBeDefined();
      expect(await db.files.get([S02_OWNER, "s02-child"])).toBeDefined();

      // The subtree stays reachable from the configured root.
      const rows = await db.files
        .where("userEmail")
        .equals(S02_OWNER)
        .toArray();
      const index = buildSearchIndex(rows, loadRealMetadata([], null));
      const membership = computeRootMembership(
        index,
        buildParentToChildren(index),
        ["root"],
      );
      expect(membership.has("s02-folder")).toBe(true);
      expect(membership.has("s02-child")).toBe(true);

      // Not a failure, not a silent drop: exactly one completion signal and
      // one aggregate warn line for the unclassifiable bucket.
      expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
      expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
      expect(unclassifiableLogCount()).toBe(1);
    });
  }

  it("never writes a row for an unclassifiable file with no prior row (absent mimeType)", async () => {
    await resetSyncTables();
    const { posted } = stubFullSyncPages([
      { id: "s02-ghost", name: "Ghost Folder", parents: ["root"] },
    ]);

    await primeWorkerToken("tok-s02-ghost");
    await performFullSync(S02_OWNER);

    expect(await db.files.get([S02_OWNER, "s02-ghost"])).toBeUndefined();
    // Nothing was built: no row upserted => no progress event for this page.
    expect(postedCount(posted, "SYNC_PROGRESS")).toBe(0);
    expect(unclassifiableLogCount()).toBe(1);
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
  });

  it("does not abort the cleanup sweep when a page file omits its name", async () => {
    await resetSyncTables();
    await db.files.bulkPut([
      {
        id: "s02-stale",
        name: "stale.wvx",
        mimeType: "audio/x-wavpack",
        parentId: "root",
        size: 1,
        trashed: false,
        isFolder: false,
        userEmail: S02_OWNER,
      },
    ]);
    const { posted } = stubFullSyncPages([
      { id: "s02-nameless", mimeType: "audio/mpeg", parents: ["root"] },
      {
        id: "s02-playable",
        name: "ok.flac",
        mimeType: "audio/flac",
        parents: ["root"],
      },
    ]);

    await primeWorkerToken("tok-s02-name");
    await performFullSync(S02_OWNER);

    // The nameless file was never written ...
    expect(await db.files.get([S02_OWNER, "s02-nameless"])).toBeUndefined();
    // ... so the sweep predicate never met a non-string name and STILL ran.
    expect(await db.files.get([S02_OWNER, "s02-stale"])).toBeUndefined();
    expect(await db.files.get([S02_OWNER, "s02-playable"])).toBeDefined();
    expect(postedCount(posted, "SYNC_COMPLETE")).toBe(1);
    expect(postedCount(posted, "SYNC_ERROR")).toBe(0);
  });

  function unclassifiableLogCount(): number {
    return vi
      .mocked(captureError)
      .mock.calls.filter((call) => call[0].message.includes("unclassifiable"))
      .length;
  }

  it("partitionClassifiableFiles splits classifiable rows, missing ids and unclassifiable rows", () => {
    const files = [
      { id: "a", name: "a.mp3", mimeType: "audio/mpeg" },
      { id: "b", name: "Album", mimeType: "" },
      { id: "c", name: "Album", mimeType: "   " },
      { id: "d", name: "Album" },
      { id: "e", mimeType: "audio/mpeg" },
      { name: "no-id.mp3", mimeType: "audio/mpeg" },
    ];
    const { valid, skippedCount, unclassifiable, unclassifiableIds } =
      partitionClassifiableFiles(files);
    expect(skippedCount).toBe(1);
    expect(valid.map((f) => f.id)).toEqual(["a"]);
    expect(unclassifiable.map((f) => f.id)).toEqual(["b", "c", "d", "e"]);
    expect([...unclassifiableIds].sort()).toEqual(["b", "c", "d", "e"]);
    // No usability claim leaks into the id-only contract.
    expect(partitionValidFiles(files).valid).toHaveLength(5);
  });
});
