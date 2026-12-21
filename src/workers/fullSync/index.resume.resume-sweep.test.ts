import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { handleWorkerMessage } from "../proSync.worker";
import { FULL_SYNC_CHECKPOINT_VERSION, createPassId, newChainCheckpoint, readCheckpointMeta, writeChainCheckpoint, writeCheckpointMeta } from "../fullSyncCheckpoint";
import { START_PAGE_TOKEN_KEY } from "../syncState";
import { captureError } from "../../utils/errorLog";
import { EMAIL, audioRow, jsonPage, resetSyncTables, stubFullSync, countPosted, requestsFor, storedMetaToken } from "./fullSyncResume.testUtils";

vi.mock("../../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));
beforeEach(async () => {
  vi.mocked(captureError).mockClear();
  await resetSyncTables();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await resetSyncTables();
});

describe("resume before delta (slice 3B)", () => {
  it("resumes the interrupted pass instead of running a delta, then stores the pinned start token", async () => {
    const passId = createPassId();
    await writeCheckpointMeta({
      version: FULL_SYNC_CHECKPOINT_VERSION,
      passId,
      ownerEmail: EMAIL,
      // Deliberately different from the stored delta cursor below: the value
      // saved at the end must be the one the interrupted PASS began from.
      startToken: "start-pinned",
    });
    await writeChainCheckpoint("audio", {
      ...newChainCheckpoint(passId),
      pageToken: "mid-page",
      pagesWritten: 1,
      filesWritten: 1,
    });
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY,
      value: "delta-cursor",
    });

    const harness = stubFullSync(
      { audio: [() => jsonPage({ files: [audioRow("resumed")] })] },
      "unused-start",
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-resume", userEmail: EMAIL },
    } as MessageEvent);

    // The delta window was never touched...
    expect(
      harness.paths.filter((path) => path.endsWith("/changes")),
    ).toHaveLength(0);
    // ...the interrupted chain continued from its own cursor, without asking
    // Drive for a fresh start token...
    expect(requestsFor(harness, "audio")).toEqual(["mid-page"]);
    expect(harness.startPageTokenRequests()).toBe(0);
    // ...and the pass completed, saving the PASS's start token (not the stale
    // delta cursor) and dropping the resume data.
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    expect(await db.files.get([EMAIL, "resumed"])).toBeDefined();
    expect(await storedMetaToken()).toBe("start-pinned");
    expect(await readCheckpointMeta(EMAIL)).toBeNull();
  });

  it("runs a delta when no checkpoint exists", async () => {
    await db.syncState.put({
      key: START_PAGE_TOKEN_KEY,
      value: "delta-cursor",
    });
    const harness = stubFullSync({});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string) => {
        const url = new URL(input);
        harness.paths.push(url.pathname);
        return Promise.resolve(
          jsonPage({
            changes: [],
            newStartPageToken: "delta-cursor-next",
          }),
        );
      }),
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-delta", userEmail: EMAIL },
    } as MessageEvent);

    expect(
      harness.paths.filter((path) => path.endsWith("/changes")),
    ).toHaveLength(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(await storedMetaToken()).toBe("delta-cursor-next");
  });
});

describe("reload between passes and the completion sweep (slice 3B)", () => {
  it("keeps the rows a pre-reload page wrote and sweeps only foreign-pass leftovers", async () => {
    const passId = createPassId();
    await writeCheckpointMeta({
      version: FULL_SYNC_CHECKPOINT_VERSION,
      passId,
      ownerEmail: EMAIL,
      startToken: "start-reload",
    });
    await writeChainCheckpoint("audio", {
      ...newChainCheckpoint(passId),
      pageToken: "after-reload",
      pagesWritten: 2,
      filesWritten: 2,
    });

    // State left by the process that died mid-pass: the row below was written
    // by THIS pass (its stamp is the pass id) before the reload. Its name has
    // no playable extension, so only the stamp keeps it out of the sweep.
    await db.files.put({
      id: "pre-reload",
      name: "Half Written.wvx",
      mimeType: "audio/x-wavpack",
      parentId: "root",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: EMAIL,
      seenPassId: passId,
    });
    // A row left by an EARLIER pass: never seen by this one, so the sweep's
    // confirmation decides (404 here → deleted).
    await db.files.put({
      id: "foreign-pass",
      name: "Old Leftover.wvx",
      mimeType: "audio/x-wavpack",
      parentId: "root",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: EMAIL,
      seenPassId: "some-other-pass",
    });

    const harness = stubFullSync(
      { audio: [() => jsonPage({ files: [audioRow("post-reload")] })] },
      "start-reload",
      (fileId) =>
        fileId === "foreign-pass"
          ? new Response("{}", { status: 404 })
          : jsonPage({ files: [] }),
    );

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-reload", userEmail: EMAIL },
    } as MessageEvent);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    expect(requestsFor(harness, "audio")).toEqual(["after-reload"]);
    // The resumed pass did not re-list the page that wrote this row, yet the
    // stamp spared it ...
    expect(await db.files.get([EMAIL, "pre-reload"])).toBeDefined();
    // ... and the row the pass genuinely never saw was swept.
    expect(await db.files.get([EMAIL, "foreign-pass"])).toBeUndefined();
    expect(await db.files.get([EMAIL, "post-reload"])).toBeDefined();
  });

  it("stops silently before the next page when the checkpoint stops naming this pass", async () => {
    const passId = createPassId();
    await writeCheckpointMeta({
      version: FULL_SYNC_CHECKPOINT_VERSION,
      passId,
      ownerEmail: EMAIL,
      startToken: "start-between",
    });
    await writeChainCheckpoint("audio", {
      ...newChainCheckpoint(passId),
      pageToken: "page-2",
      pagesWritten: 1,
      filesWritten: 1,
    });

    const harness = stubFullSync({
      audio: [() => jsonPage({ files: [audioRow("page-2-row")] })],
    });

    // Replace the pass meta while the pass is running, right before a
    // between-pages ownership read sees it. Reads of the meta are: (1) the
    // resume check in startProSync, (2) Phase A adopting the checkpoint,
    // (3) the guard that precedes the chain's next request. Sabotaging on read
    // 3 therefore proves the guard itself stops the pass — before the request.
    const syncStateTable = db.syncState as unknown as {
      get: (key: string) => Promise<{ value?: unknown } | undefined>;
    };
    const realGet = syncStateTable.get.bind(syncStateTable);
    let metaReads = 0;
    vi.spyOn(syncStateTable, "get").mockImplementation(async (key) => {
      if (key === "fullSyncCheckpoint") {
        metaReads += 1;
        if (metaReads === 3) {
          await writeCheckpointMeta({
            version: FULL_SYNC_CHECKPOINT_VERSION,
            passId,
            ownerEmail: "another-account@example.com",
            startToken: "start-between",
          });
        }
      }
      return realGet(key);
    });

    await handleWorkerMessage({
      data: { type: "sync", token: "tok-between", userEmail: EMAIL },
    } as MessageEvent);

    // Silent stop: no request for the page the invalidated pass would have
    // read, no row, and no terminal signal (the caller's turn is over).
    expect(harness.posted).toEqual([]);
    expect(requestsFor(harness, "audio")).toEqual([]);
    expect(await db.files.get([EMAIL, "page-2-row"])).toBeUndefined();
  });
});
