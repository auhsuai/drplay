import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { getMediaListChains } from "../../utils/audioQuery";
import { performFullSync } from "./index";
import { FULL_SYNC_CHECKPOINT_VERSION, FULL_SYNC_META_KEY, createPassId, fullSyncChainKey, newChainCheckpoint, readChainCheckpoints, readCheckpointMeta, writeChainCheckpoint, writeCheckpointMeta } from "../fullSyncCheckpoint";
import { captureError } from "../../utils/errorLog";
import { EMAIL, audioRow, jsonPage, deferred, resetSyncTables, stubFullSync, primeWorkerToken, countPosted, requestsFor, storedMetaToken } from "./fullSyncResume.testUtils";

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

describe("full-sync resume after a chain fails mid-pagination", () => {
  it("resumes the failed chain from its checkpoint, never re-fetches the start token and clears the checkpoint on success", async () => {
    const harness = stubFullSync(
      {
        audio: [
          () => jsonPage({ files: [audioRow("a1")], nextPageToken: "a2" }),
          // Non-transient: no backoff, the chain fails immediately.
          () => new Response("{}", { status: 404 }),
        ],
      },
      "start-1",
    );

    await primeWorkerToken("tok-pass-1");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    expect(await storedMetaToken()).toBeUndefined();
    const meta = await readCheckpointMeta(EMAIL);
    expect(meta).not.toBeNull();
    expect(meta?.startToken).toBe("start-1");
    expect(await db.files.get([EMAIL, "a1"])).toBeDefined();
    const chains = await readChainCheckpoints(meta?.passId ?? "", [
      "folders",
      "audio",
      "video",
    ]);
    expect(chains.get("audio")?.pageToken).toBe("a2");

    harness.resetRequests();
    harness.posted.length = 0;
    harness.queue("audio", [() => jsonPage({ files: [audioRow("a2")] })]);
    await primeWorkerToken("tok-pass-2");
    await performFullSync(EMAIL);

    // Resume: the start token of the pass was pinned in the meta, so the pass
    // must NOT ask Drive for a new one (that would move the delta window).
    expect(harness.startPageTokenRequests()).toBe(0);
    // The failed chain continues from the page its checkpoint named.
    expect(requestsFor(harness, "audio")).toEqual(["a2"]);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    expect(await storedMetaToken()).toBe("start-1");
    expect(await db.files.get([EMAIL, "a1"])).toBeDefined();
    expect(await db.files.get([EMAIL, "a2"])).toBeDefined();
    expect(await db.files.count()).toBe(2);
    // The finished pass leaves no checkpoint behind.
    expect(await readCheckpointMeta(EMAIL)).toBeNull();
    expect(await db.syncState.get(fullSyncChainKey("audio"))).toBeUndefined();
  });

  it("restarts a chain from page 1 when its stored page token is no longer accepted (400), without failing the pass", async () => {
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

    const harness = stubFullSync(
      {
        audio: [
          () => new Response("{}", { status: 400 }),
          () => jsonPage({ files: [audioRow("z1")] }),
        ],
      },
      "unused-start-token",
    );

    await primeWorkerToken("tok-stale");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    expect(await db.files.get([EMAIL, "z1"])).toBeDefined();
    // The pinned token of the pass is saved, not a freshly fetched one.
    expect(await storedMetaToken()).toBe("start-old");
    expect(await readCheckpointMeta(EMAIL)).toBeNull();
    // Exactly one stale-token attempt and exactly one restart with no token.
    expect(requestsFor(harness, "audio")).toEqual(["stale", null]);
    expect(harness.startPageTokenRequests()).toBe(0);
  });
});

describe("full-sync parallel chains", () => {
  it("keeps exactly one row when a name matches both file chains (audio/video overlap)", async () => {
    const harness = stubFullSync({
      audio: [
        () =>
          jsonPage({
            files: [
              audioRow("mix", { name: "mix.mp3.mp4", mimeType: "audio/mpeg" }),
            ],
          }),
      ],
      video: [
        () =>
          jsonPage({
            files: [
              audioRow("mix", { name: "mix.mp3.mp4", mimeType: "video/mp4" }),
            ],
          }),
      ],
    });

    await primeWorkerToken("tok-overlap");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    const rows = await db.files.where("userEmail").equals(EMAIL).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("mix");
    expect(rows[0]?.name).toBe("mix.mp3.mp4");
  });

  it("posts exactly one SYNC_ERROR for a failed chain and resumes every unfinished chain, skipping the finished one", async () => {
    // The folders chain is held on its second page until the audio chain has
    // consumed its own failing second page, so BOTH cursors land on "the next
    // unread page" deterministically instead of depending on which chain's
    // failure wins the race for the shared stop flag.
    const audioPage2 = deferred();
    const harness = stubFullSync({
      audio: [
        () => jsonPage({ files: [audioRow("p1")], nextPageToken: "a2" }),
        () => {
          audioPage2.resolve();
          return new Response("{}", { status: 404 });
        },
      ],
      folders: [
        () => jsonPage({ files: [], nextPageToken: "f2" }),
        async () => {
          await audioPage2.promise;
          return new Response("{}", { status: 404 });
        },
      ],
    });

    await primeWorkerToken("tok-fail-1");
    await performFullSync(EMAIL);

    // Two failing chains, still exactly ONE terminal signal for the pass.
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(0);
    expect(await storedMetaToken()).toBeUndefined();
    const meta = await readCheckpointMeta(EMAIL);
    const chains = await readChainCheckpoints(meta?.passId ?? "", [
      "folders",
      "audio",
      "video",
    ]);
    // The failed chains keep the cursor of the next unread page...
    expect(chains.get("audio")?.pageToken).toBe("a2");
    expect(chains.get("folders")?.pageToken).toBe("f2");
    // ...while the chain that reached its last page is marked finished.
    expect(chains.get("video")?.pageToken).toBe("");

    harness.resetRequests();
    harness.posted.length = 0;
    harness.queue("audio", [() => jsonPage({ files: [] })]);
    harness.queue("folders", [() => jsonPage({ files: [] })]);
    await primeWorkerToken("tok-fail-2");
    await performFullSync(EMAIL);

    // A finished chain is not requested again; the others continue mid-way.
    expect(requestsFor(harness, "video")).toEqual([]);
    expect(requestsFor(harness, "audio")).toEqual(["a2"]);
    expect(requestsFor(harness, "folders")).toEqual(["f2"]);
    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    expect(await storedMetaToken()).toBe("start-1");
  });

  it("retries a 429 on the same page instead of restarting the chain", async () => {
    // Retry-After: 0 plus a zero jitter keeps the retry wait at 0ms (no fake
    // timers needed); createPassId's random suffix is irrelevant to this test.
    vi.spyOn(Math, "random").mockReturnValue(0);
    const harness = stubFullSync({
      audio: [
        () =>
          new Response("{}", {
            status: 429,
            headers: { "Retry-After": "0" },
          }),
        () => jsonPage({ files: [audioRow("r1")], nextPageToken: "r2" }),
        () => jsonPage({ files: [] }),
      ],
    });

    await primeWorkerToken("tok-429");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    expect(await db.files.get([EMAIL, "r1"])).toBeDefined();
    // Both attempts of the rate-limited page carry the SAME (absent) token:
    // the retry never skips a page.
    expect(requestsFor(harness, "audio")).toEqual([null, null, "r2"]);
  });

  // Stamping (slice 3A): rows this pass wrote carry its id, and a row whose
  // file the pass could not CLASSIFY is stamped too — without an upsert, so
  // the value must survive independently of the page payload. Both survive a
  // resume because they live on the row, not in the checkpoint id list.
  it("stamps unclassifiable ids across a resume so the cleanup sweep still spares the legacy row", async () => {
    // A legacy row a pre-fix pass mislabeled as a non-playable file; its name
    // has no media extension, so an unguarded sweep would delete it.
    await db.files.put({
      id: "ghost",
      name: "Ghost Folder",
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
            // No name/mimeType: seen as unclassifiable in this pass.
            files: [{ id: "ghost", parents: ["root"] }, audioRow("a1")],
            nextPageToken: "g2",
          }),
        () => new Response("{}", { status: 404 }),
      ],
    });

    await primeWorkerToken("tok-sweep-1");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(await db.files.get([EMAIL, "ghost"])).toBeDefined();
    // The page that carried the unclassifiable id was still written in full.
    expect(await db.files.get([EMAIL, "a1"])).toBeDefined();
    const passId = (await readCheckpointMeta(EMAIL))?.passId;
    expect(passId).toBeDefined();
    // The stamp is the protection: no id list is checkpointed any more.
    expect((await db.files.get([EMAIL, "ghost"]))?.seenPassId).toBe(passId);

    harness.posted.length = 0;
    await primeWorkerToken("tok-sweep-2");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    // Persisted on the ROW: the resumed pass never re-read the page that
    // carried the id, yet the sweep still spares it.
    expect(await db.files.get([EMAIL, "ghost"])).toBeDefined();
    expect(await db.files.get([EMAIL, "a1"])).toBeDefined();
    expect(await storedMetaToken()).toBe("start-1");
    expect(await db.syncState.get(FULL_SYNC_META_KEY)).toBeUndefined();
  });

  it("skips the cleanup sweep when a chain checkpoint reports a truncated id list", async () => {
    await db.files.put({
      id: "legacy-sweep",
      name: "Legacy Folder",
      mimeType: "audio/x-wavpack",
      parentId: "root",
      size: 1,
      trashed: false,
      isFolder: false,
      userEmail: EMAIL,
    });
    // A checkpoint left by an older build can still claim its protection list
    // was truncated. Every chain is finished ("" cursor), so the pass only has
    // its tail left — and that tail must refuse to sweep.
    const passId = createPassId();
    await writeCheckpointMeta({
      version: FULL_SYNC_CHECKPOINT_VERSION,
      passId,
      ownerEmail: EMAIL,
      startToken: "start-old",
    });
    for (const chain of getMediaListChains()) {
      await writeChainCheckpoint(chain.id, {
        ...newChainCheckpoint(passId),
        pageToken: "",
        idsTruncated: chain.id === "audio",
      });
    }
    const harness = stubFullSync({});

    await primeWorkerToken("tok-truncated");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    // Every chain was already finished: no listing request at all.
    expect(harness.requests).toEqual([]);
    // Deleting on an incomplete protection list could destroy a real folder;
    // keeping one stale row is the safe, honest trade-off.
    expect(await db.files.get([EMAIL, "legacy-sweep"])).toBeDefined();
    expect(await storedMetaToken()).toBe("start-old");
    const sweepSkipLogs = vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0].message)
      .filter((message) => message.includes("sweep-skipped-id-truncated"));
    expect(sweepSkipLogs).toHaveLength(1);
  });
});
