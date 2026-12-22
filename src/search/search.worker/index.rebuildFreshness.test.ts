import { beforeEach, describe, expect, it } from "vitest";
import { buildSearchIndex } from "../searchEngine";
import {
  handleSearchWorkerMessage,
  resetSearchWorkerState,
  searchWorkerState,
  type SearchWorkerResponse,
} from "./index";
import type { DriveFile } from "../../db/db";
import {
  defaultContext,
  makeFile,
  makeDeps,
  hitsOf,
  queryFrame,
} from "./testUtils";

// Worker handler tests run in the vitest node environment: handleSearchWorkerMessage
// is pure-ish with injectable deps (db/build/query/post), so no real Worker and
// no fake-indexeddb are needed — mirrors proSync.worker.test.ts.
// Module-level rebuild state is reset per test via resetSearchWorkerState().

// Every query frame must carry a scope (fail-closed wire, FIX 1/B2).
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// Drains the promise chain of one rebuild attempt (toArray -> build ->
// ensureFreshIndex .finally -> retry loop tick).
async function ticks(n = 20): Promise<void> {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

describe("search.worker", () => {
  beforeEach(() => {
    resetSearchWorkerState();
  });

  // ---- Rebuild freshness / account boundary (P0-1) -------------------------

  it("A. a rebuild invalidated mid-flight never serves the OLD (stale) index", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    // Prime the index: a query with f1 publishes it.
    await handleSearchWorkerMessage(queryFrame(60, "anh"), deps);
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["f1"]);

    // The next rebuild reads the NEW data (f2) but parks inside the DB read.
    const gate = deferred<DriveFile[]>();
    deps.db.files.toArray = () => gate.promise;
    const second = handleSearchWorkerMessage(queryFrame(61, "anh"), deps);
    // Invalidate AGAIN while the rebuild is parked: its snapshot is obsolete.
    await handleSearchWorkerMessage({ type: "invalidate" }, deps);
    gate.resolve([makeFile("f2", "Anh.mp3")]);
    await second;

    const ids = hitsOf(deps.posts).map((h) => h.id);
    // The old index (f1) must never be queried: the retry published f2.
    expect(ids).not.toContain("f1");
    expect(ids).toEqual(["f2"]);
    expect(searchWorkerState.stale).toBe(false);
  });

  it("A2. stale existing index + rebuild blocked on Dexie + second invalidation → intermediate snapshot never published, retry serves latest", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });

    // 1. Prime a REAL index (f1) so the code under test starts from
    // index !== null — unlike test 10 (index === null) this exercises the
    // fast-path predicate being FALSIFIED while an index already exists.
    await handleSearchWorkerMessage(queryFrame(60, "anh"), deps);
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["f1"]);
    expect(searchWorkerState.index).not.toBeNull();
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);

    // 2. Invalidation #1 while the index EXISTS: mark stale so the next query
    // must not take ensureFreshIndex's fast path.
    await handleSearchWorkerMessage({ type: "invalidate" }, deps);
    expect(searchWorkerState.stale).toBe(true);

    // 3+4. The next rebuild's Dexie read parks on gate1. readStarted is
    // resolved from INSIDE the fake toArray, which is the deterministic proof
    // that the rebuild is genuinely in flight (no sleep / setTimeout).
    const gate1 = deferred<DriveFile[]>();
    const readStarted = deferred<null>();
    let fileReads = 0;
    deps.db.files.toArray = () => {
      fileReads += 1;
      if (fileReads === 1) {
        readStarted.resolve(null);
        return gate1.promise;
      }
      // 7. Every later read resolves immediately with the FINAL snapshot.
      return Promise.resolve([makeFile("f3", "Anh.mp3")]);
    };

    // 4. Post the query; it rebuilds because the index is stale.
    const interrupted = handleSearchWorkerMessage(queryFrame(61, "anh"), deps);
    await readStarted.promise;
    // Rebuild is parked on the unresolved gate1 at this point.
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);

    // 5. Invalidation #2 lands INSIDE the blocked DB-read window, i.e. after
    // the rebuild captured its generation/owner but before it publishes.
    await handleSearchWorkerMessage({ type: "invalidate" }, deps);
    expect(searchWorkerState.stale).toBe(true);

    // 6. Release the INTERMEDIATE snapshot (f2): it is already obsolete, so
    // performRebuild's generation guard must abort it without publishing.
    gate1.resolve([makeFile("f2", "Anh.mp3")]);
    await interrupted;

    // 8/9. The retry after the abort reads the FINAL snapshot and serves it.
    const finalHits = deps.posts.filter(
      (p): p is Extract<SearchWorkerResponse, { type: "results" }> =>
        p.type === "results" && p.requestId === 61,
    );
    expect(finalHits).toHaveLength(1);
    expect(finalHits[0]?.hits.map((h) => h.id)).toEqual(["f3"]);

    // The interrupted request itself never exposed the intermediate or the
    // old data (the earlier prime request legitimately served f1, so the
    // scope here is requestId 61 only).
    const interruptedIds = finalHits.flatMap((p) => p.hits.map((h) => h.id));
    expect(interruptedIds).not.toContain("f2");
    expect(interruptedIds).not.toContain("f1");

    // One build for the prime + one for the retry: the aborted attempt never
    // reached deps.build, which is exactly the "intermediate never published"
    // guarantee.
    expect(deps.buildSpy).toHaveBeenCalledTimes(2);
    const builtIds = deps.buildSpy.mock.calls.map((call) =>
      (call[0] as DriveFile[]).map((f) => f.id),
    );
    expect(builtIds).toEqual([["f1"], ["f3"]]);

    // Reads are bounded: the blocked read plus exactly one retry read.
    expect(fileReads).toBe(2);

    // The published retry index is usable again (no extra rebuild).
    expect(searchWorkerState.stale).toBe(false);
    expect(searchWorkerState.indexOwnerEmail).toBe("default");
    await handleSearchWorkerMessage(queryFrame(62, "anh"), deps);
    expect(deps.buildSpy).toHaveBeenCalledTimes(2);
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["f3"]);
  });

  it("B. repeated invalidations never publish obsolete data and bound the retry", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    const gates: Array<(v: DriveFile[]) => void> = [];
    deps.db.files.toArray = () =>
      new Promise<DriveFile[]>((resolve) => {
        gates.push(resolve);
      });
    const pending = handleSearchWorkerMessage(queryFrame(62, "anh"), deps);
    await ticks(2);

    for (let i = 0; i < 6; i += 1) {
      const resolveGate = gates.shift();
      if (resolveGate === undefined) break;
      // Invalidate BEFORE releasing each snapshot: every snapshot is obsolete.
      await handleSearchWorkerMessage({ type: "invalidate" }, deps);
      resolveGate([makeFile("f1", "Anh.mp3")]);
      await ticks();
    }
    await pending;

    // Bounded: at most MAX_ATTEMPTS rebuilds, and every snapshot predated an
    // invalidate so none may be published.
    expect(deps.buildSpy.mock.calls.length).toBeLessThanOrEqual(3);
    expect(deps.buildSpy).not.toHaveBeenCalled();
    const results = deps.posts.filter(
      (p): p is Extract<SearchWorkerResponse, { type: "results" }> =>
        p.type === "results",
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({ type: "results", requestId: 62, hits: [] });
  });

  it("C. an owner switch mid-rebuild never crosses accounts (A gets no B rows, B gets only B rows)", async () => {
    const allFiles = [
      makeFile("a-song", "Song A.mp3", { userEmail: "a@x" }),
      makeFile("b-song", "Song B.mp3", { userEmail: "b@x" }),
    ];
    const deps = makeDeps({ files: allFiles });
    const gate = deferred<DriveFile[]>();
    deps.db.files.toArray = () => gate.promise;

    // Account A starts the rebuild, then B arrives (owner switch) before the
    // DB read resolves.
    const aQuery = handleSearchWorkerMessage(
      queryFrame(63, "song", "a@x"),
      deps,
    );
    await ticks(2);
    const bQuery = handleSearchWorkerMessage(
      queryFrame(64, "song", "b@x"),
      deps,
    );
    await ticks(2);
    gate.resolve(allFiles);
    await Promise.all([aQuery, bQuery]);

    // A must never receive A's stale index (pre-switch) nor B's rows.
    const aResults = deps.posts.filter(
      (p): p is Extract<SearchWorkerResponse, { type: "results" }> =>
        p.type === "results" && p.requestId === 63,
    );
    expect(aResults).toHaveLength(1);
    expect(aResults[0]?.hits).toEqual([]);

    const bResults = deps.posts.filter(
      (p): p is Extract<SearchWorkerResponse, { type: "results" }> =>
        p.type === "results" && p.requestId === 64,
    );
    const bLast = bResults[bResults.length - 1];
    expect(bLast?.hits.map((h) => h.id)).toEqual(["b-song"]);
  });

  it("D. a published fresh index is reused: no redundant rebuild for the next query", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(queryFrame(65, "anh"), deps);
    await handleSearchWorkerMessage(queryFrame(66, "anh"), deps);
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);
    expect(deps.querySpy).toHaveBeenCalledTimes(2);
    expect(searchWorkerState.stale).toBe(false);
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["f1"]);
  });

  it("E. membership/adjacency follow the NEW index after a parent change + rebuild", async () => {
    const folder = makeFile("foldA", "Folder A", {
      isFolder: true,
      mimeType: "application/vnd.google-apps.folder",
    });
    const deps = makeDeps({
      files: [
        folder,
        makeFile("child1", "Song child.mp3", { parentId: "missing" }),
      ],
    });
    const recursiveCtx = {
      ...defaultContext,
      mode: "recursive" as const,
      currentFolderId: "foldA",
    };
    // Warm the membership/adjacency cache with the OLD hierarchy: child1 is
    // orphaned, so the subtree of foldA is empty.
    await handleSearchWorkerMessage(
      queryFrame(67, "song", "default", recursiveCtx),
      deps,
    );
    expect(hitsOf(deps.posts)).toEqual([]);

    // The parent changes: child1 now lives under foldA.
    deps.db.files.toArray = () =>
      Promise.resolve([
        folder,
        makeFile("child1", "Song child.mp3", { parentId: "foldA" }),
      ]);
    await handleSearchWorkerMessage({ type: "invalidate" }, deps);
    await handleSearchWorkerMessage(
      queryFrame(68, "song", "default", recursiveCtx),
      deps,
    );

    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["child1"]);
    expect(deps.buildSpy).toHaveBeenCalledTimes(2);
  });

  it("F. a throwing rebuild answers {type:'error'} (never stale hits) and the worker recovers", async () => {
    let buildCalls = 0;
    const deps = makeDeps({
      files: [makeFile("f1", "Anh.mp3")],
      buildImpl: (files, meta) => {
        buildCalls += 1;
        if (buildCalls === 1) throw new Error("db explode");
        return buildSearchIndex(files, meta);
      },
    });
    await handleSearchWorkerMessage(queryFrame(69, "anh"), deps);
    expect(deps.posts).toHaveLength(1);
    expect(deps.posts[0]).toMatchObject({ type: "error", requestId: 69 });
    expect(deps.posts[0]).toHaveProperty(
      "message",
      expect.stringContaining("db explode"),
    );
    expect(deps.posts.some((p) => p.type === "results")).toBe(false);

    // Recovery: the next query rebuilds and serves fresh data.
    await handleSearchWorkerMessage(queryFrame(70, "anh"), deps);
    const last = deps.posts[deps.posts.length - 1];
    expect(last).toMatchObject({ type: "results", requestId: 70 });
    if (last?.type === "results") {
      expect(last.hits.map((h) => h.id)).toEqual(["f1"]);
    }
  });
});
