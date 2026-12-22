import { beforeEach, describe, expect, it } from "vitest";
import {
  handleSearchWorkerMessage,
  isSearchWorkerRequest,
  resetSearchWorkerState,
  type SearchWorkerRequest,
} from "./search.worker";
import {
  makeFile,
  makeDeps,
  hitsOf,
  queryFrame,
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

  // ---- Recursive scope must name its folder (P0-2) -------------------------

  it("W9. recursive WITHOUT currentFolderId fails closed: [] for its requestId, no rebuild, no query", async () => {
    const deps = makeDeps({
      files: [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
        }),
        makeFile("child1", "Song child.mp3", { parentId: "foldA" }),
      ],
    });
    const badContexts: unknown[] = [
      // Missing entirely: the old wire accepted it (=> global results).
      {
        mode: "recursive",
        rootIds: ["foldA"],
        sortField: "relevance",
        sortDir: "desc",
      },
      // Empty string: same fail-closed treatment.
      {
        mode: "recursive",
        rootIds: ["foldA"],
        currentFolderId: "",
        sortField: "relevance",
        sortDir: "desc",
      },
    ];
    for (const [i, bad] of badContexts.entries()) {
      await handleSearchWorkerMessage(
        {
          type: "query",
          requestId: 80 + i,
          query: "song",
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
        requestId: 80 + i,
        hits: [],
      })),
    );
    expect(deps.buildSpy).not.toHaveBeenCalled();
    expect(deps.querySpy).not.toHaveBeenCalled();
  });

  it("W10. global mode WITHOUT currentFolderId still queries normally (no over-blocking)", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(queryFrame(82, "anh"), deps);
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["f1"]);
  });

  // ---- Folder-only scope (S1) ----------------------------------------------

  it("W11. folder mode WITHOUT a currentFolderId is rejected by the wire guard and fails closed", async () => {
    const deps = makeDeps({
      files: [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
        }),
        makeFile("child1", "Song child.mp3", { parentId: "foldA" }),
      ],
    });
    const badContexts: unknown[] = [
      // Missing entirely: a folder frame without its folder is a lost-context
      // bug, never a request for the global scope.
      {
        mode: "folder",
        rootIds: ["foldA"],
        sortField: "relevance",
        sortDir: "desc",
      },
      // Empty string: same fail-closed treatment as recursive mode.
      {
        mode: "folder",
        rootIds: ["foldA"],
        currentFolderId: "",
        sortField: "relevance",
        sortDir: "desc",
      },
    ];
    for (const [i, bad] of badContexts.entries()) {
      const frame = {
        type: "query",
        requestId: 90 + i,
        query: "song",
        limit: 10,
        userEmail: "default",
        context: bad,
      };
      expect(isSearchWorkerRequest(frame)).toBe(false);
      await handleSearchWorkerMessage(
        frame as unknown as SearchWorkerRequest,
        deps,
      );
    }
    expect(deps.posts).toEqual(
      badContexts.map((_, i) => ({
        type: "results",
        requestId: 90 + i,
        hits: [],
      })),
    );
    expect(deps.buildSpy).not.toHaveBeenCalled();
    expect(deps.querySpy).not.toHaveBeenCalled();
  });

  it("W12. folder mode queries only the DIRECT children of the current folder", async () => {
    const deps = makeDeps({
      files: [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
        }),
        makeFile("child1", "Song child.mp3", { parentId: "foldA" }),
        makeFile("sub", "Song sub folder", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
          parentId: "foldA",
        }),
        makeFile("deep1", "Song deep.mp3", { parentId: "sub" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 92,
        query: "song",
        limit: 10,
        userEmail: "default",
        context: {
          mode: "folder",
          rootIds: ["foldA"],
          currentFolderId: "foldA",
          sortField: "relevance",
          sortDir: "desc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    expect(
      hitsOf(deps.posts)
        .map((h) => h.id)
        .sort(),
    ).toEqual(["child1", "sub"]);
  });
});
