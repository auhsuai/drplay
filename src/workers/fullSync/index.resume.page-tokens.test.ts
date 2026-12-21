import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { performFullSync } from "./index";
import { FULL_SYNC_CHECKPOINT_VERSION, FULL_SYNC_META_KEY, createPassId, fullSyncChainKey, newChainCheckpoint, readChainCheckpoints, readCheckpointMeta, writeChainCheckpoint, writeCheckpointMeta } from "../fullSyncCheckpoint";
import { START_PAGE_TOKEN_KEY } from "../syncState";
import { captureError } from "../../utils/errorLog";
import { EMAIL, audioRow, jsonPage, resetSyncTables, stubFullSync, primeWorkerToken, countPosted, requestsFor, storedMetaToken } from "./fullSyncResume.testUtils";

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

describe("full-sync page-token rules (slice 3A)", () => {
  // A resume cursor left by an earlier pass: the ONLY token this pass did not
  // mint itself, and therefore the only one whose rejection may restart.
  async function seedStaleAudioCursor(): Promise<string> {
    const passId = createPassId();
    await writeCheckpointMeta({
      version: FULL_SYNC_CHECKPOINT_VERSION,
      passId,
      ownerEmail: EMAIL,
      startToken: "start-old",
    });
    await writeChainCheckpoint("audio", {
      ...newChainCheckpoint(passId),
      pageToken: "stale",
      pagesWritten: 1,
      filesWritten: 1,
    });
    return passId;
  }

  function loggedMessages(): string[] {
    return vi.mocked(captureError).mock.calls.map((call) => call[0].message);
  }

  it("restarts a rejected checkpoint token exactly once, then fails the pass when the restart fails too", async () => {
    const passId = await seedStaleAudioCursor();
    const harness = stubFullSync({
      audio: [
        () => new Response("{}", { status: 400 }),
        // The restart (page 1, no token) fails as well: no second restart.
        () => new Response("{}", { status: 400 }),
      ],
    });

    await primeWorkerToken("tok-restart-fail");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    expect(requestsFor(harness, "audio")).toEqual(["stale", null]);
    // The cursor of the unfinished chain is untouched: the pass never wrote a
    // "" (finished) cursor for a chain it could not page to the end.
    const chains = await readChainCheckpoints(passId, ["audio"]);
    expect(chains.get("audio")?.pageToken).toBe("stale");
    expect(await storedMetaToken()).toBeUndefined();
    expect(loggedMessages().some((m) => m.includes("invalid-page-token"))).toBe(
      true,
    );
  });

  it("restarts a chain whose checkpoint token is rejected with a 405 (any non-401/403/429 4xx)", async () => {
    await seedStaleAudioCursor();
    const harness = stubFullSync({
      audio: [
        () => new Response("{}", { status: 405 }),
        () => jsonPage({ files: [audioRow("z1")] }),
      ],
    });

    await primeWorkerToken("tok-405");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    expect(requestsFor(harness, "audio")).toEqual(["stale", null]);
    expect(await db.files.get([EMAIL, "z1"])).toBeDefined();
  });

  it("treats a 403 permission refusal on a checkpoint token as a failure, never a restart", async () => {
    const passId = await seedStaleAudioCursor();
    const harness = stubFullSync({
      audio: [
        () =>
          new Response(
            JSON.stringify({
              error: { errors: [{ reason: "accessNotConfigured" }] },
            }),
            { status: 403 },
          ),
      ],
    });

    await primeWorkerToken("tok-403-permission");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    // One attempt: a permission problem is not a stale cursor.
    expect(requestsFor(harness, "audio")).toEqual(["stale"]);
    expect(
      (await readChainCheckpoints(passId, ["audio"])).get("audio")?.pageToken,
    ).toBe("stale");
  });

  it("treats a 403 rate-limit on a checkpoint token as a failure after the fetch retries, never a restart", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await seedStaleAudioCursor();
    const rateLimited = (): Response =>
      new Response(
        JSON.stringify({
          error: { errors: [{ reason: "rateLimitExceeded" }] },
        }),
        { status: 403, headers: { "Retry-After": "0" } },
      );
    const harness = stubFullSync({
      audio: [rateLimited, rateLimited, rateLimited],
    });

    await primeWorkerToken("tok-403-ratelimit");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    // Three bounded attempts on the SAME page (fetchDrive's transient retry),
    // then the failure — never a fall-back to page 1.
    expect(requestsFor(harness, "audio")).toEqual(["stale", "stale", "stale"]);
  });

  it("treats a 429 on a checkpoint token as a failure after the fetch retries, never a restart", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await seedStaleAudioCursor();
    const rateLimited = (): Response =>
      new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
    const harness = stubFullSync({
      audio: [rateLimited, rateLimited, rateLimited],
    });

    await primeWorkerToken("tok-429-checkpoint");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    expect(requestsFor(harness, "audio")).toEqual(["stale", "stale", "stale"]);
  });

  it("aborts the pass on incompleteSearch: keeps the page, drops the checkpoint and never sweeps", async () => {
    // A legacy non-playable row: it must survive because the sweep is skipped.
    await db.files.put({
      id: "legacy-incomplete",
      name: "Legacy Folder",
      mimeType: "audio/x-wavpack",
      parentId: "root",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: EMAIL,
    });
    const harness = stubFullSync({
      audio: [
        () =>
          jsonPage({
            files: [audioRow("inc1")],
            incompleteSearch: true,
            nextPageToken: "inc2",
          }),
      ],
    });

    await primeWorkerToken("tok-incomplete-search");
    await performFullSync(EMAIL);

    // The rows of the partial page are kept (data is never thrown away) ...
    expect(await db.files.get([EMAIL, "inc1"])).toBeDefined();
    // ... but the pass is not a success in any sense.
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    expect(await storedMetaToken()).toBeUndefined();
    expect(await db.syncState.get(FULL_SYNC_META_KEY)).toBeUndefined();
    expect(await db.syncState.get(fullSyncChainKey("audio"))).toBeUndefined();
    // No sweep ran on a partial listing.
    expect(await db.files.get([EMAIL, "legacy-incomplete"])).toBeDefined();
    expect(
      loggedMessages().filter((m) => m.includes("incomplete-search")),
    ).toHaveLength(1);
  });

  it("pages past an empty page that still carries a nextPageToken", async () => {
    const harness = stubFullSync({
      audio: [
        () => jsonPage({ files: [], nextPageToken: "p2" }),
        () => jsonPage({ files: [audioRow("p2-row")] }),
      ],
    });

    await primeWorkerToken("tok-empty-page");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    // An empty page is NOT the end of a chain: only a missing nextPageToken is.
    expect(requestsFor(harness, "audio")).toEqual([null, "p2"]);
    expect(await db.files.get([EMAIL, "p2-row"])).toBeDefined();
  });

  it("stops silently when the pass checkpoint stops naming this account mid-pass", async () => {
    const passId = await seedStaleAudioCursor();
    const harness = stubFullSync({
      audio: [
        async () => {
          // Account switched (or the checkpoint was replaced) while the pass
          // was already listing: the page transaction must notice and stop.
          await writeCheckpointMeta({
            version: FULL_SYNC_CHECKPOINT_VERSION,
            passId,
            ownerEmail: "another-account@example.com",
            startToken: "start-old",
          });
          return jsonPage({ files: [audioRow("late1")] });
        },
      ],
    });

    await primeWorkerToken("tok-invalidated");
    await performFullSync(EMAIL);

    // Silent stop: the pass no longer owns the mirror, so it reports nothing
    // and writes nothing (the base for the account-switch slice).
    expect(harness.posted).toEqual([]);
    expect(await db.files.get([EMAIL, "late1"])).toBeUndefined();
  });

  it("rolls the page back when its checkpoint cannot be written, leaving no row and no cursor", async () => {
    const harness = stubFullSync({
      audio: [() => jsonPage({ files: [audioRow("rb1")] })],
    });
    // Only the chain cursors fail: the pass meta must still be written.
    const realPut = db.syncState.put.bind(db.syncState);
    vi.spyOn(db.syncState, "put").mockImplementation((row) =>
      row.key.startsWith("fullSyncChain:")
        ? (Promise.reject(
            new Error("simulated checkpoint failure"),
          ) as ReturnType<typeof realPut>)
        : realPut(row),
    );

    await primeWorkerToken("tok-atomic");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    // Rows and cursor commit together or not at all: a page whose checkpoint
    // was not persisted must not leave its rows behind (they would be swept as
    // unseen by the next pass only after a full re-listing — this pass chooses
    // the honest all-or-nothing page instead).
    expect(await db.files.get([EMAIL, "rb1"])).toBeUndefined();
    expect(await db.syncState.get(fullSyncChainKey("audio"))).toBeUndefined();
    expect(await db.syncState.get(fullSyncChainKey("folders"))).toBeUndefined();
  });
});

describe("full-sync success tail", () => {
  it("keeps the checkpoint and never sweeps when the pinned start token cannot be saved", async () => {
    await db.files.put({
      id: "legacy-tail",
      name: "Legacy Folder",
      mimeType: "audio/x-wavpack",
      parentId: "root",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: EMAIL,
    });
    const harness = stubFullSync({
      audio: [() => jsonPage({ files: [] })],
    });
    // Every other syncState write (pass meta, chain cursors) must succeed, so
    // only the DELTA cursor write fails — the tail's own failure path.
    const realPut = db.syncState.put.bind(db.syncState);
    vi.spyOn(db.syncState, "put").mockImplementation((row) =>
      row.key === START_PAGE_TOKEN_KEY
        ? (Promise.reject(
            new Error("simulated syncState failure"),
          ) as ReturnType<typeof realPut>)
        : realPut(row),
    );

    await primeWorkerToken("tok-tail-fail");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    expect(await storedMetaToken()).toBeUndefined();
    // The pass is not complete: the checkpoint stays, so the next run can
    // retry the tail instead of re-listing the whole library.
    expect(await readCheckpointMeta(EMAIL)).not.toBeNull();
    // ...and the sweep never ran on this unfinished pass.
    expect(await db.files.get([EMAIL, "legacy-tail"])).toBeDefined();
  });
});
