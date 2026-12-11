import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { getMediaListChains, type MediaListChainId } from "../utils/audioQuery";
import { handleWorkerMessage } from "./proSync.worker";
import { performFullSync } from "./fullSync";
import {
  FULL_SYNC_CHECKPOINT_VERSION,
  FULL_SYNC_META_KEY,
  MAX_PERSISTED_UNCLASSIFIABLE_IDS,
  createPassId,
  fullSyncChainKey,
  newChainCheckpoint,
  readChainCheckpoints,
  readCheckpointMeta,
  writeChainCheckpoint,
  writeCheckpointMeta,
} from "./fullSyncCheckpoint";
import { START_PAGE_TOKEN_KEY } from "./syncState";

// The checkpoint/sweep telemetry is asserted through the log sink; mocking it
// keeps this suite off the errorLogs table (no async write racing cleanup).
vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { captureError } from "../utils/errorLog";

// Full-sync resume contract (slice 2/2): the pass walks three independent
// `files.list` chains and persists a checkpoint per chain, so a failure in the
// middle of one chain is resumed — not restarted — by the next pass.
//
// Every route is keyed by the request's `q` (exact match against
// getMediaListChains()), never by call order: the three chains run in parallel,
// so an order-based mock would be a race.

const EMAIL = "resume-owner@example.com";

const CHAIN_BY_QUERY = new Map(
  getMediaListChains().map((chain) => [chain.query, chain.id]),
);

type QueuedReply = () => Response | Promise<Response>;

function chainIdOf(url: URL): MediaListChainId | undefined {
  return CHAIN_BY_QUERY.get(url.searchParams.get("q") ?? "");
}

function audioRow(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parents: ["root"],
    size: "10",
    modifiedTime: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function jsonPage(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function resetSyncTables(): Promise<void> {
  await db.files.clear();
  await db.syncState.clear();
}

interface Harness {
  posted: Array<{ type: string }>;
  requests: Array<{
    chain: MediaListChainId | undefined;
    pageToken: string | null;
  }>;
  startPageTokenRequests: () => number;
  resetRequests: () => void;
  /** Adds replies to a chain's queue (e.g. between two passes of a resume). */
  queue: (chain: MediaListChainId, replies: QueuedReply[]) => void;
}

// Routes a `files.list` request to the queue of the chain named by its `q`.
// An exhausted queue answers an empty page, so a chain the test does not care
// about simply finishes; the startPageToken endpoint is answered separately
// (and counted, so "resume never asks for it again" is assertable).
function stubFullSync(
  routes: Partial<Record<MediaListChainId, QueuedReply[]>>,
  startToken = "start-1",
): Harness {
  const posted: Array<{ type: string }> = [];
  const requests: Array<{
    chain: MediaListChainId | undefined;
    pageToken: string | null;
  }> = [];
  const startTokenCalls = { count: 0 };
  const queues = new Map<MediaListChainId, QueuedReply[]>();
  for (const chain of getMediaListChains()) {
    const queue = routes[chain.id];
    if (queue !== undefined) queues.set(chain.id, [...queue]);
  }

  vi.stubGlobal("self", {
    postMessage: (msg: { type: string }) => {
      posted.push(msg);
    },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/startPageToken")) {
        startTokenCalls.count += 1;
        return Promise.resolve(jsonPage({ startPageToken: startToken }));
      }
      const chain = chainIdOf(url);
      const pageToken = url.searchParams.get("pageToken");
      requests.push({ chain, pageToken });
      const next = chain === undefined ? undefined : queues.get(chain)?.shift();
      return Promise.resolve(next ? next() : jsonPage({ files: [] }));
    }),
  );

  return {
    posted,
    requests,
    startPageTokenRequests: () => startTokenCalls.count,
    resetRequests: () => {
      requests.length = 0;
      startTokenCalls.count = 0;
    },
    queue: (chain, replies) => {
      const existing = queues.get(chain);
      if (existing === undefined) queues.set(chain, [...replies]);
      else existing.push(...replies);
    },
  };
}

async function primeWorkerToken(token: string): Promise<void> {
  await handleWorkerMessage({
    data: { type: "token", token },
  } as MessageEvent);
}

function countPosted(posted: Array<{ type: string }>, type: string): number {
  return posted.filter((msg) => msg.type === type).length;
}

function requestsFor(
  harness: Harness,
  chain: MediaListChainId,
): Array<string | null> {
  return harness.requests
    .filter((request) => request.chain === chain)
    .map((request) => request.pageToken);
}

async function storedMetaToken(): Promise<string | undefined> {
  return (await db.syncState.get(START_PAGE_TOKEN_KEY))?.value as
    string | undefined;
}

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

  it("carries unclassifiable ids across a resume so the cleanup sweep still spares the legacy row", async () => {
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
            files: [{ id: "ghost", parents: ["root"] }],
            nextPageToken: "g2",
          }),
        () => new Response("{}", { status: 404 }),
      ],
    });

    await primeWorkerToken("tok-sweep-1");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(1);
    expect(await db.files.get([EMAIL, "ghost"])).toBeDefined();

    harness.posted.length = 0;
    await primeWorkerToken("tok-sweep-2");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    // Persisted through the checkpoint: the resumed pass never re-read the
    // page that carried the id, yet the sweep still spares the row.
    expect(await db.files.get([EMAIL, "ghost"])).toBeDefined();
    expect(await storedMetaToken()).toBe("start-1");
    expect(await db.syncState.get(FULL_SYNC_META_KEY)).toBeUndefined();
  });

  it("skips the cleanup sweep when the unclassifiable id list overflowed its cap (incomplete protection list)", async () => {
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
    // One id past the persisted cap: the checkpoint can no longer prove it
    // holds EVERY id this pass could not classify.
    const overflow = Array.from(
      { length: MAX_PERSISTED_UNCLASSIFIABLE_IDS + 1 },
      (_unused, index) => ({ id: `cap-${String(index)}`, parents: ["root"] }),
    );
    const harness = stubFullSync({
      audio: [() => jsonPage({ files: overflow })],
    });

    await primeWorkerToken("tok-truncated");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    // Deleting on an incomplete protection list could destroy a real folder;
    // keeping one stale row is the safe, honest trade-off.
    expect(await db.files.get([EMAIL, "legacy-sweep"])).toBeDefined();
    const sweepSkipLogs = vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0].message)
      .filter((message) => message.includes("sweep-skipped-id-truncated"));
    expect(sweepSkipLogs).toHaveLength(1);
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
