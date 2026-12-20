import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type DriveFile } from "../../db/db";
import { handleWorkerMessage } from "../proSync.worker";
import { performFullSync } from "./index";
import { FOLDER_MIME } from "../../utils/driveApi";

// Completion sweep (slice 3A): the pass deletes a row only after Drive CONFIRMS
// it is gone or no longer qualifies. Every failure mode keeps the row — a stale
// row costs one extra full-sync cycle, a wrongly deleted folder orphans a whole
// subtree.
vi.mock("../../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { captureError } from "../../utils/errorLog";

const EMAIL = "sweep-owner@example.com";
const OTHER_EMAIL = "other-sweep-owner@example.com";

function jsonPage(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

interface SweepHarness {
  posted: Array<{ type: string }>;
  /** Ids passed to the confirmation GET, in request order. */
  confirmed: string[];
}

// Full sync whose three listing chains answer empty pages (nothing to upsert),
// with the completion sweep's `files.get` confirmation routed to `confirm`.
function stubSweepPass(
  confirm: (id: string) => Response | Promise<Response>,
): SweepHarness {
  const posted: Array<{ type: string }> = [];
  const confirmed: string[] = [];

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
        return Promise.resolve(jsonPage({ startPageToken: "start-sweep" }));
      }
      const fileResource = /\/files\/([^/]+)$/.exec(url.pathname);
      if (fileResource?.[1] !== undefined) {
        const id = decodeURIComponent(fileResource[1]);
        confirmed.push(id);
        return Promise.resolve(confirm(id));
      }
      return Promise.resolve(jsonPage({ files: [] }));
    }),
  );

  return { posted, confirmed };
}

function legacyRow(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id,
    name: "Legacy Folder",
    mimeType: "audio/x-wavpack",
    parentId: "root",
    size: 1,
    trashed: false,
    isFolder: false,
    userEmail: EMAIL,
    ...overrides,
  };
}

function countPosted(posted: Array<{ type: string }>, type: string): number {
  return posted.filter((msg) => msg.type === type).length;
}

async function primeWorkerToken(token: string): Promise<void> {
  await handleWorkerMessage({
    data: { type: "token", token },
  } as MessageEvent);
}

async function resetSyncTables(): Promise<void> {
  await db.files.clear();
  await db.syncState.clear();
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

describe("full-sync completion sweep confirmation", () => {
  it("keeps the row when the confirmation answers 5xx (fetchDrive exhausts its retries)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await db.files.put(legacyRow("keep-500"));
    const harness = stubSweepPass(
      () =>
        new Response("{}", { status: 500, headers: { "Retry-After": "0" } }),
    );

    await primeWorkerToken("tok-sweep-500");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(countPosted(harness.posted, "SYNC_ERROR")).toBe(0);
    // Fail-closed: an unconfirmed row is KEPT.
    expect(await db.files.get([EMAIL, "keep-500"])).toBeDefined();
    expect(harness.confirmed).toEqual(["keep-500", "keep-500", "keep-500"]);
    // The failure is logged with context but never with the account email.
    const messages = vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0].message);
    expect(messages.some((m) => m.includes("sweep-confirm"))).toBe(true);
    expect(messages.every((m) => !m.includes(EMAIL))).toBe(true);
  });

  it("keeps the row when the confirmation request itself throws (network)", async () => {
    await db.files.put(legacyRow("keep-network"));
    const harness = stubSweepPass(() =>
      Promise.reject(new TypeError("Failed to fetch")),
    );

    await primeWorkerToken("tok-sweep-network");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(await db.files.get([EMAIL, "keep-network"])).toBeDefined();
    expect(harness.confirmed).toEqual(["keep-network"]);
  });

  it("keeps the row when Drive still reports it as playable media", async () => {
    await db.files.put(legacyRow("still-playable"));
    stubSweepPass(() =>
      jsonPage({
        id: "still-playable",
        name: "actually-playable.flac",
        mimeType: "audio/flac",
        trashed: false,
      }),
    );

    await primeWorkerToken("tok-sweep-playable");
    await performFullSync(EMAIL);

    expect(await db.files.get([EMAIL, "still-playable"])).toBeDefined();
  });

  it("keeps the row when Drive reports it as a folder (the name never proves it)", async () => {
    await db.files.put(legacyRow("is-folder"));
    stubSweepPass(() =>
      jsonPage({
        id: "is-folder",
        name: "Legacy Folder",
        mimeType: FOLDER_MIME,
        trashed: false,
      }),
    );

    await primeWorkerToken("tok-sweep-folder");
    await performFullSync(EMAIL);

    expect(await db.files.get([EMAIL, "is-folder"])).toBeDefined();
  });

  it("keeps the row when Drive reports it as trashed", async () => {
    await db.files.put(legacyRow("trashed"));
    stubSweepPass(() =>
      jsonPage({
        id: "trashed",
        name: "Legacy Folder",
        mimeType: "audio/x-wavpack",
        trashed: true,
      }),
    );

    await primeWorkerToken("tok-sweep-trashed");
    await performFullSync(EMAIL);

    expect(await db.files.get([EMAIL, "trashed"])).toBeDefined();
  });

  it("keeps the row when the confirmation body omits the name", async () => {
    await db.files.put(legacyRow("nameless"));
    stubSweepPass(() =>
      jsonPage({ id: "nameless", mimeType: "audio/x-wavpack" }),
    );

    await primeWorkerToken("tok-sweep-nameless");
    await performFullSync(EMAIL);

    expect(await db.files.get([EMAIL, "nameless"])).toBeDefined();
  });

  it("deletes the row when Drive answers 404 (the file is gone)", async () => {
    await db.files.put(legacyRow("gone"));
    const harness = stubSweepPass(() => new Response("{}", { status: 404 }));

    await primeWorkerToken("tok-sweep-404");
    await performFullSync(EMAIL);

    expect(countPosted(harness.posted, "SYNC_COMPLETE")).toBe(1);
    expect(await db.files.get([EMAIL, "gone"])).toBeUndefined();
    expect(harness.confirmed).toEqual(["gone"]);
  });

  it("deletes the row when Drive confirms it is an untrashed non-playable file", async () => {
    await db.files.put(legacyRow("unplayable"));
    stubSweepPass(() =>
      jsonPage({
        id: "unplayable",
        name: "old.wvx",
        mimeType: "audio/x-wavpack",
        trashed: false,
      }),
    );

    await primeWorkerToken("tok-sweep-unplayable");
    await performFullSync(EMAIL);

    expect(await db.files.get([EMAIL, "unplayable"])).toBeUndefined();
  });

  it("never asks Drive when no row is a candidate", async () => {
    await db.files.put(legacyRow("playable-row", { name: "ok.mp3" }));
    const harness = stubSweepPass(() => new Response("{}", { status: 404 }));

    await primeWorkerToken("tok-sweep-nocandidate");
    await performFullSync(EMAIL);

    expect(harness.confirmed).toEqual([]);
    expect(await db.files.get([EMAIL, "playable-row"])).toBeDefined();
  });

  it("never confirms or deletes another account's non-playable row", async () => {
    await db.files.put(legacyRow("theirs", { userEmail: OTHER_EMAIL }));
    const harness = stubSweepPass(() => new Response("{}", { status: 404 }));

    await primeWorkerToken("tok-sweep-scope");
    await performFullSync(EMAIL);

    expect(harness.confirmed).toEqual([]);
    expect(await db.files.get([OTHER_EMAIL, "theirs"])).toBeDefined();
  });

  it("confirms at most four candidates at a time", async () => {
    const ids = Array.from(
      { length: 10 },
      (_unused, index) => `bulk-${String(index)}`,
    );
    await db.files.bulkPut(ids.map((id) => legacyRow(id)));
    let inFlight = 0;
    let maxInFlight = 0;
    const harness = stubSweepPass(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      return new Response("{}", { status: 404 });
    });

    await primeWorkerToken("tok-sweep-concurrency");
    await performFullSync(EMAIL);

    expect(harness.confirmed).toHaveLength(10);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1);
    for (const id of ids) {
      expect(await db.files.get([EMAIL, id])).toBeUndefined();
    }
  });
});
