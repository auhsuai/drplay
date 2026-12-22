import { beforeEach, describe, expect, it } from "vitest";
import {
  handleSearchWorkerMessage,
  resetSearchWorkerState,
  type SearchWorkerRequest,
} from "./search.worker";
import {
  defaultContext,
  makeFile,
  makeDeps,
  hitsOf,
} from "./search.worker.testUtils";

// Worker handler tests run in the vitest node environment: handleSearchWorkerMessage
// is pure-ish with injectable deps (db/build/query/post), so no real Worker and
// no fake-indexeddb are needed — mirrors proSync.worker.test.ts.
// Module-level rebuild state is reset per test via resetSearchWorkerState().

// Every query frame must carry a scope (fail-closed wire, FIX 1/B2).
// Drains the promise chain of one rebuild attempt (toArray -> build ->
// ensureFreshIndex .finally -> retry loop tick).

describe("search.worker", () => {
  beforeEach(() => {
    resetSearchWorkerState();
  });

  // ---- Root-scoped context (I1/B1/B2) -------------------------------------

  it("W1. empty rootIds posts [] WITHOUT rebuilding or querying (fail closed)", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 20,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: { ...defaultContext, rootIds: [] },
      },
      deps,
    );
    expect(deps.posts).toEqual([{ type: "results", requestId: 20, hits: [] }]);
    expect(deps.buildSpy).not.toHaveBeenCalled();
    expect(deps.querySpy).not.toHaveBeenCalled();
  });

  it("W2. root-scoped query filters out-of-root hits before the limit", async () => {
    const deps = makeDeps({
      files: [
        makeFile("rootf", "Root Folder", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
        }),
        makeFile("in1", "Song in.mp3", { parentId: "rootf" }),
        makeFile("in2", "Song in two.mp3", { parentId: "rootf" }),
        // Out-of-root: sits under an unconfigured parent AND outside rootf.
        makeFile("out", "Song out.mp3", { parentId: "elsewhere" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 21,
        query: "song",
        limit: 2,
        userEmail: "default",
        context: { ...defaultContext, rootIds: ["rootf"] },
      },
      deps,
    );
    expect(
      hitsOf(deps.posts)
        .map((h) => h.id)
        .sort(),
    ).toEqual(["in1", "in2"]);
  });

  it("W3. recursive mode scopes to the current folder subtree (folder itself excluded)", async () => {
    const deps = makeDeps({
      files: [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
        }),
        makeFile("child1", "Song child.mp3", { parentId: "foldA" }),
        makeFile("other", "Song other.mp3", { parentId: "foldB" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 22,
        query: "song",
        limit: 10,
        userEmail: "default",
        context: {
          mode: "recursive",
          rootIds: ["foldA"],
          currentFolderId: "foldA",
          sortField: "relevance",
          sortDir: "desc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["child1"]);
  });

  it("W4. recursive mode at VIRTUAL_ROOT degrades to global root scope", async () => {
    const deps = makeDeps({
      files: [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
          parentId: "root",
        }),
        makeFile("foldB", "Folder B", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
          parentId: "root",
        }),
        makeFile("child1", "Song child.mp3", { parentId: "foldA" }),
        makeFile("child2", "Song child two.mp3", { parentId: "foldB" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 23,
        query: "song",
        limit: 10,
        userEmail: "default",
        context: {
          mode: "recursive",
          rootIds: ["foldA", "foldB"],
          currentFolderId: "__drplay_virtual_root__",
          sortField: "relevance",
          sortDir: "desc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    const ids = hitsOf(deps.posts).map((h) => h.id);
    expect(ids).toEqual(expect.arrayContaining(["child1", "child2"]));
  });

  it("W5. query passes the sort spec through to the engine", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Song.mp3")] });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 24,
        query: "song",
        limit: 10,
        userEmail: "default",
        context: {
          mode: "global",
          rootIds: ["root"],
          sortField: "name",
          sortDir: "asc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    expect(deps.querySpy).toHaveBeenCalledWith(
      expect.anything(),
      "song",
      10,
      expect.objectContaining({ mode: "global", rootIds: ["root"] }),
      { field: "name", dir: "asc" },
    );
  });

  it("W6. membership cache: same owner+roots reuses the BFS (no recompute), invalidate drops it", async () => {
    // computeRootMembership runs a wildcard search over the index — spying on
    // deps.query is not enough; instead count buildParentToChildren
    // invocations through the index identity: simplest observable is that the
    // second query posts identical hits without a rebuild (index reuse) and
    // that an invalidate (which resets the cache) does not crash the next
    // scoped query. Direct BFS-count proof lives in the engine tests; here we
    // pin the CONTRACT: cached path returns identical results.
    const deps = makeDeps({
      files: [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
        }),
        makeFile("child1", "Song child.mp3", { parentId: "foldA" }),
      ],
    });
    const post = (requestId: number): Promise<void> =>
      handleSearchWorkerMessage(
        {
          type: "query",
          requestId,
          query: "song",
          limit: 10,
          userEmail: "default",
          context: { ...defaultContext, rootIds: ["foldA"] },
        },
        deps,
      );
    await post(30);
    const first = hitsOf(deps.posts);
    await post(31);
    expect(hitsOf(deps.posts)).toEqual(first);
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);

    // invalidate -> membership cache reset -> next query still correct.
    await handleSearchWorkerMessage({ type: "invalidate" }, deps);
    await post(32);
    expect(deps.buildSpy).toHaveBeenCalledTimes(2);
    expect(hitsOf(deps.posts)).toEqual(first);
  });

  it("W7. frame WITHOUT context fails closed: answers [] for its requestId, no rebuild, no query", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 40,
        query: "anh",
        limit: 10,
        userEmail: "default",
      } as unknown as SearchWorkerRequest,
      deps,
    );
    // Fail-closed answer (B2.1): the caller gets an empty result set for its
    // own requestId, and nothing unscoped ever runs.
    expect(deps.posts).toEqual([{ type: "results", requestId: 40, hits: [] }]);
    expect(deps.buildSpy).not.toHaveBeenCalled();
    expect(deps.querySpy).not.toHaveBeenCalled();
  });

  it("W7b. invalid rootIds (non-string / empty string / not an array) fail closed", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    const badContexts: unknown[] = [
      { ...defaultContext, rootIds: "root" },
      { ...defaultContext, rootIds: ["root", 42] },
      { ...defaultContext, rootIds: [""] },
      { ...defaultContext, sortDir: "sideways" },
    ];
    for (const [i, bad] of badContexts.entries()) {
      await handleSearchWorkerMessage(
        {
          type: "query",
          requestId: 50 + i,
          query: "anh",
          limit: 10,
          userEmail: "default",
          context: bad,
        } as unknown as SearchWorkerRequest,
        deps,
      );
    }
    expect(deps.posts).toEqual(
      badContexts.map((_, i) => ({
        type: "results",
        requestId: 50 + i,
        hits: [],
      })),
    );
    expect(deps.buildSpy).not.toHaveBeenCalled();
    expect(deps.querySpy).not.toHaveBeenCalled();
  });

  it("W8. malformed context fails CLOSED for its requestId (no rebuild, no query, no crash)", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 41,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: {
          mode: "bogus" as "global",
          rootIds: ["root"],
          sortField: "relevance",
          sortDir: "desc",
        },
      } as unknown as SearchWorkerRequest,
      deps,
    );
    expect(deps.posts).toEqual([{ type: "results", requestId: 41, hits: [] }]);
    expect(deps.buildSpy).not.toHaveBeenCalled();
    expect(deps.querySpy).not.toHaveBeenCalled();
  });
});
