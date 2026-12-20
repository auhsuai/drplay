// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../db/db";
import { __setSyncWorkerUrlForTests } from "../syncClient";
import { runSyncCycle } from "./index";
import { WORKER, EMAIL, FakeWorker, COLLECTIONS_ONLY, options, requireCollectionsDoc, clearDb } from "./engine.testUtils";
import type { CapturedError } from "./engine.testUtils";

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));
vi.mock("../../errorLog", () => ({ captureError: captureErrorMock }));
let worker: FakeWorker;
beforeEach(async () => {
  localStorage.clear();
  await clearDb();
  vi.clearAllMocks();
  worker = new FakeWorker();
  vi.stubGlobal("fetch", worker.fetch);
  __setSyncWorkerUrlForTests(WORKER);
});
afterEach(() => {
  __setSyncWorkerUrlForTests("");
  vi.unstubAllGlobals();
});

describe("collections", () => {
  it("propagates the newer tombstone and deletes the row it defeats", async () => {
    const now = Date.now();
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: now - 10_000,
      updatedAt: now - 1000,
      deleted: true,
      tracks: [],
    });
    await db.playlists.put({
      id: "p2",
      userEmail: EMAIL,
      name: "Gone",
      createdAt: now - 10_000,
      updatedAt: now - 4000,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [
        {
          id: "p1",
          updatedAt: now - 5000,
          createdAt: now - 10_000,
          name: "Mix",
          tracks: [],
        },
        {
          id: "p2",
          updatedAt: now - 500,
          createdAt: now - 10_000,
          name: "Gone",
          tracks: [],
          deleted: true,
        },
      ],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("synced");
    const remote = requireCollectionsDoc(worker);
    const remoteP1 = remote.playlists.find((row) => row.id === "p1");
    // Local tombstone was newer ⇒ the deletion travels as `deleted: true`.
    expect(remoteP1?.deleted).toBe(true);
    // …and the local tombstone itself survives (not pushed away).
    expect((await db.playlists.get("p1"))?.deleted).toBe(true);

    // Remote tombstone was newer ⇒ this machine's live row is gone from the DB.
    expect(await db.playlists.get("p2")).toBeUndefined();
  });

  it("never prunes a tombstone when the push did not go through", async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    // Older than TOMBSTONE_MAX_AGE_MS (30 days): prune-eligible…
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Old Mix",
      createdAt: now - 40 * dayMs,
      updatedAt: now - 31 * dayMs,
      deleted: true,
      tracks: [],
    });
    // …but the cloud does not carry the deletion yet, and the PUT fails.
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
    });
    worker.forcedPutStatuses.push(500);

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("failed");
    expect(outcome.status).toBe("error");
    // Pruning now would resurrect the playlist on the other device's next push.
    const row = await db.playlists.get("p1");
    expect(row?.deleted).toBe(true);
  });

  it("prunes the local tombstone once the cloud carries the deletion", async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    // Old enough to expire AND already on the cloud: the one state in which the
    // local row may be dropped (see the failure case below).
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Old Mix",
      createdAt: now - 40 * dayMs,
      updatedAt: now - 31 * dayMs,
      deleted: true,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [
        {
          id: "p1",
          updatedAt: now - 31 * dayMs,
          createdAt: now - 40 * dayMs,
          name: "Old Mix",
          tracks: [],
          deleted: true,
        },
      ],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    // The accepted write is what licenses the prune.
    expect(outcome.parts.collections).toBe("pushed");
    expect(await db.playlists.get("p1")).toBeUndefined();
    // …and the published document no longer advertises the tombstone either.
    expect(requireCollectionsDoc(worker).playlists).toEqual([]);
  });

  it("leaves local collections alone when the remote document has an unknown version", async () => {
    const now = Date.now();
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: now - 10_000,
      updatedAt: now - 1000,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 2,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("failed");
    expect(outcome.status).toBe("error");
    // Neither side is rewritten: the local row survives and the newer document
    // is not published over.
    expect((await db.playlists.get("p1"))?.name).toBe("Mix");
    expect(worker.putCalls).toBe(0);
    expect(worker.doc("history-collections")).toMatchObject({ v: 2 });
  });

  it("adopts a newer remote pin and reports pulled when only pins changed", async () => {
    const now = Date.now();
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
      pins: [{ id: "pin1", updatedAt: now - 1000, createdAt: now - 2000 }],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("pulled");
    expect(await db.pins.get([EMAIL, "pin1"])).toEqual({
      id: "pin1",
      userEmail: EMAIL,
      createdAt: now - 2000,
      updatedAt: now - 1000,
    });
  });

  it("accepts an old cloud document without pins and publishes local pins", async () => {
    const now = Date.now();
    await db.pins.put({
      id: "pin1",
      userEmail: EMAIL,
      createdAt: now - 2000,
      updatedAt: now - 1000,
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("pushed");
    const remote = requireCollectionsDoc(worker);
    expect(remote.pins.map((row) => row.id)).toEqual(["pin1"]);
  });

  it("prunes an expired pin tombstone only after the push succeeds", async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    await db.pins.put({
      id: "pin-old",
      userEmail: EMAIL,
      createdAt: now - 40 * dayMs,
      updatedAt: now - 31 * dayMs,
      deleted: true,
    });
    const emptyDoc = {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
      pins: [],
    };
    worker.seed("history-collections", emptyDoc);
    worker.forcedPutStatuses.push(500);

    const failedOutcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));
    expect(failedOutcome.parts.collections).toBe("failed");
    expect((await db.pins.get([EMAIL, "pin-old"]))?.deleted).toBe(true);

    // The next push carries the tombstone and only then may local pruning run.
    worker.seed("history-collections", {
      ...emptyDoc,
      pins: [
        {
          id: "pin-old",
          updatedAt: now - 31 * dayMs,
          createdAt: now - 40 * dayMs,
          deleted: true,
        },
      ],
    });
    const successOutcome = await runSyncCycle(
      options("both", COLLECTIONS_ONLY),
    );
    expect(successOutcome.parts.collections).toBe("pushed");
    expect(await db.pins.get([EMAIL, "pin-old"])).toBeUndefined();
    expect(requireCollectionsDoc(worker).pins).toEqual([]);
  });

  it("keeps this machine's cover image when a remote row wins", async () => {
    const now = Date.now();
    const cover = "data:image/png;base64,AAAA";
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Local Mix",
      createdAt: now - 10_000,
      updatedAt: now - 8000,
      coverImage: cover,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [
        {
          id: "p1",
          updatedAt: now - 1000,
          createdAt: now - 10_000,
          name: "Remote Mix",
          tracks: [],
        },
      ],
    });

    await runSyncCycle(options("both", COLLECTIONS_ONLY));

    const row = await db.playlists.get("p1");
    // The remote row won (name), but it carries no cover…
    expect(row?.name).toBe("Remote Mix");
    // …so the local cover must survive: the document never had one.
    expect(row?.coverImage).toBe(cover);
    const remoteRow = requireCollectionsDoc(worker).playlists.find(
      (entry) => entry.id === "p1",
    );
    expect(remoteRow).not.toHaveProperty("coverImage");
  });
});
