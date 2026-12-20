import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { getMediaListChains, type MediaListChainId } from "../../utils/audioQuery";
import { handleWorkerMessage } from "../proSync.worker";
import { performFullSync } from "./index";
import {
  FULL_SYNC_CHECKPOINT_VERSION,
  FULL_SYNC_META_KEY,
  createPassId,
  fullSyncChainKey,
  newChainCheckpoint,
  readChainCheckpoints,
  readCheckpointMeta,
  writeChainCheckpoint,
  writeCheckpointMeta,
} from "../fullSyncCheckpoint";
import { START_PAGE_TOKEN_KEY } from "../syncState";

// The checkpoint/sweep telemetry is asserted through the log sink; mocking it
// keeps this suite off the errorLogs table (no async write racing cleanup).
vi.mock("../../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { captureError } from "../../utils/errorLog";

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
  /** Pathname of every request, so "the delta endpoint was never called" is assertable. */
  paths: string[];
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
  confirm?: (fileId: string) => Response,
): Harness {
  const posted: Array<{ type: string }> = [];
  const requests: Array<{
    chain: MediaListChainId | undefined;
    pageToken: string | null;
  }> = [];
  const paths: string[] = [];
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
      paths.push(url.pathname);
      if (url.pathname.endsWith("/startPageToken")) {
        startTokenCalls.count += 1;
        return Promise.resolve(jsonPage({ startPageToken: startToken }));
      }
      // Completion-sweep confirmation: `GET /files/{id}`. Without an explicit
      // verdict the reply is a 200 that proves nothing, so the sweep keeps the
      // row (the behaviour older tests rely on).
      const fileResource = /\/files\/([^/]+)$/.exec(url.pathname);
      if (fileResource?.[1] !== undefined) {
        return Promise.resolve(
          confirm?.(decodeURIComponent(fileResource[1])) ??
            jsonPage({ files: [] }),
        );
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
    paths,
    startPageTokenRequests: () => startTokenCalls.count,
    resetRequests: () => {
      requests.length = 0;
      paths.length = 0;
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

// ---------------------------------------------------------------------------
// Slice 3B — resume BEFORE delta, and the reload/resume/stamping interaction.
//
// An interrupted pass is the only consumer of `startPageToken`: running a
// delta first would move the changes window past pages the interrupted pass
// still has to read, so the pass must be finished first. The tests below drive
// the real "sync" entry point (startProSync owns that decision).
// ---------------------------------------------------------------------------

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
