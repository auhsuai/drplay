import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildSearchIndex, queryIndexWithStats } from "./searchEngine";
import type { SearchHit } from "./searchEngine";
import {
  handleSearchWorkerMessage,
  isSearchWorkerRequest,
  isSearchWorkerResponse,
  resetSearchWorkerState,
  searchWorkerState,
  type SearchQueryContext,
  type SearchWorkerDeps,
  type SearchWorkerRequest,
  type SearchWorkerResponse,
} from "./search.worker";
import type { DriveFile, MetadataCacheRow, TelegramTrackRow } from "../db/db";
import type { CachedMetadata } from "../utils/metadata";

// Worker handler tests run in the vitest node environment: handleSearchWorkerMessage
// is pure-ish with injectable deps (db/build/query/post), so no real Worker and
// no fake-indexeddb are needed — mirrors proSync.worker.test.ts.
// Module-level rebuild state is reset per test via resetSearchWorkerState().

const ROOT_ID = "root";
const META_VERSION = 2;

// Every query frame must carry a scope (fail-closed wire, FIX 1/B2).
const defaultContext = {
  mode: "global" as const,
  rootIds: ["root"],
  sortField: "relevance" as const,
  sortDir: "desc" as const,
};

function makeFile(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    mimeType?: string;
    userEmail?: string;
    parentId?: string;
  } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: opts.mimeType ?? "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    userEmail: opts.userEmail ?? "default", // compound PK part (schema v10)
  };
}

function makeRealMeta(title: string, artist: string): CachedMetadata {
  return {
    title,
    artist,
    duration: 0,
    durationEstimated: true,
    pictureData: null,
    pictureDataFull: null,
    v: 5,
  };
}

function makeMetaRow(key: string, data: CachedMetadata): MetadataCacheRow {
  return { key, entry: { version: META_VERSION, data, ts: 0 } };
}

interface TestDeps extends SearchWorkerDeps {
  posts: SearchWorkerResponse[];
  buildSpy: ReturnType<typeof vi.fn>;
  querySpy: ReturnType<typeof vi.fn>;
}

function makeDeps(
  opts: {
    files?: DriveFile[];
    metaRows?: MetadataCacheRow[];
    telegramRows?: TelegramTrackRow[];
    buildImpl?: SearchWorkerDeps["build"];
    queryImpl?: SearchWorkerDeps["query"];
  } = {},
): TestDeps {
  const posts: SearchWorkerResponse[] = [];
  const buildSpy = vi.fn(
    opts.buildImpl ??
      ((
        files: DriveFile[],
        meta: ReadonlyMap<string, CachedMetadata>,
        telegramTracks?: readonly TelegramTrackRow[],
      ) => buildSearchIndex(files, meta, telegramTracks)),
  );
  const querySpy = vi.fn(opts.queryImpl ?? queryIndexWithStats);
  return {
    db: {
      files: { toArray: () => Promise.resolve(opts.files ?? []) },
      metadataCache: { toArray: () => Promise.resolve(opts.metaRows ?? []) },
      telegramTracks: {
        toArray: () => Promise.resolve(opts.telegramRows ?? []),
      },
    },
    build: buildSpy,
    query: querySpy,
    post: (r) => {
      posts.push(r);
    },
    posts,
    buildSpy,
    querySpy,
  };
}

function hitsOf(posts: SearchWorkerResponse[]): SearchHit[] {
  let last: SearchHit[] = [];
  for (const p of posts) {
    if (p.type === "results") last = p.hits;
  }
  return last;
}

function firstResult(posts: SearchWorkerResponse[]): SearchWorkerResponse {
  const r = posts[0];
  if (r === undefined) throw new Error("no response posted");
  return r;
}

describe("search.worker", () => {
  beforeEach(() => {
    resetSearchWorkerState();
  });

  it("1. init posts 'ready' without rebuilding", async () => {
    const deps = makeDeps();
    await handleSearchWorkerMessage({ type: "init" }, deps);
    expect(deps.posts).toEqual([{ type: "ready" }]);
    expect(deps.buildSpy).not.toHaveBeenCalled();
  });

  it("2. stale query rebuilds via deps.build and posts results with echoed requestId", async () => {
    const deps = makeDeps({
      files: [makeFile("f1", "Đổi thay.mp3"), makeFile("f2", "01 - abc.mp3")],
      metaRows: [
        makeMetaRow("metadata_default_f2", makeRealMeta("Nỗi buồn", "Ca sĩ X")),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 42,
        query: "doi",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);
    const r = firstResult(deps.posts);
    expect(r.type).toBe("results");
    if (r.type === "results") {
      expect(r.requestId).toBe(42);
      expect(r.hits.map((h) => h.id)).toContain("f1");
    }
    // Real metadata flows through the worker pipeline too (fixture mirrors
    // searchEngine.test.ts): query by the metadata title.
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 43,
        query: "noi buon",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    const r2 = deps.posts[1];
    if (r2?.type === "results") {
      expect(r2.hits.map((h) => h.id)).toContain("f2");
      expect(r2.hits.find((h) => h.id === "f2")?.title).toBe("Nỗi buồn");
    } else {
      throw new Error("expected results for metadata query");
    }
  });

  it("2b. rebuild decorates with the ACTIVE owner's metadata only (C11 account scoping)", async () => {
    // Same fileId, two accounts' cached rows: A's titles must never decorate
    // B's index (the worker DB read is whole-table, the scoping happens here).
    const deps = makeDeps({
      files: [makeFile("f1", "01 - abc.mp3", { userEmail: "a@x.com" })],
      metaRows: [
        makeMetaRow("metadata_b@x.com_f1", makeRealMeta("B Title", "B Artist")),
        makeMetaRow("metadata_a@x.com_f1", makeRealMeta("A Title", "A Artist")),
      ],
    });

    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 21,
        query: "title",
        limit: 10,
        userEmail: "a@x.com",
        context: defaultContext,
      },
      deps,
    );
    const hits = hitsOf(deps.posts);
    const f1 = hits.find((h) => h.id === "f1");
    // A's OWN row is applied (proves the scoped row is still read) ...
    expect(f1?.title).toBe("A Title");
    // ... and B's row is invisible: its artist term matches nothing.
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 22,
        query: "b artist",
        limit: 10,
        userEmail: "a@x.com",
        context: defaultContext,
      },
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).not.toContain("f1");
  });

  it("3. second query without invalidate does NOT rebuild (build spy count stays 1)", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 1,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 2,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);
    expect(deps.posts).toHaveLength(2);
  });

  it("4. invalidate marks stale: next query rebuilds again (build count = 2)", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 1,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    await handleSearchWorkerMessage({ type: "invalidate" }, deps);
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 2,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    expect(deps.buildSpy).toHaveBeenCalledTimes(2);
    // invalidate posts nothing: exactly two results responses land
    expect(deps.posts).toHaveLength(2);
    expect(deps.posts[1]?.type).toBe("results");
  });

  it("5. empty or whitespace-only query posts [] without rebuilding", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 5,
        query: "",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 6,
        query: "   ",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    expect(deps.buildSpy).not.toHaveBeenCalled();
    expect(deps.posts).toEqual([
      { type: "results", requestId: 5, hits: [] },
      { type: "results", requestId: 6, hits: [] },
    ]);
  });

  it("6. rebuild failure posts {type:'error', requestId} and does NOT throw", async () => {
    const deps = makeDeps({
      buildImpl: () => {
        throw new Error("index boom");
      },
    });
    await expect(
      handleSearchWorkerMessage(
        {
          type: "query",
          requestId: 7,
          query: "anh",
          limit: 10,
          userEmail: "default",
          context: defaultContext,
        },
        deps,
      ),
    ).resolves.toBeUndefined();
    expect(deps.posts[0]).toMatchObject({ type: "error", requestId: 7 });
    expect(deps.posts[0]).toHaveProperty(
      "message",
      expect.stringContaining("index boom"),
    );
    // After a failed rebuild the index stays stale: the next query retries
    // the rebuild instead of serving a broken index.
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 8,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    expect(deps.buildSpy).toHaveBeenCalledTimes(2);
  });

  it("7. query failure posts {type:'error', requestId} after a successful rebuild", async () => {
    const deps = makeDeps({
      files: [makeFile("f1", "Anh.mp3")],
      queryImpl: () => {
        throw new Error("query boom");
      },
    });
    await expect(
      handleSearchWorkerMessage(
        {
          type: "query",
          requestId: 9,
          query: "anh",
          limit: 10,
          userEmail: "default",
          context: defaultContext,
        },
        deps,
      ),
    ).resolves.toBeUndefined();
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);
    expect(deps.posts[0]).toMatchObject({ type: "error", requestId: 9 });
    expect(deps.posts[0]).toHaveProperty(
      "message",
      expect.stringContaining("query boom"),
    );
  });

  it("8. two concurrent queries while stale share ONE rebuild (serialized)", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await Promise.all([
      handleSearchWorkerMessage(
        {
          type: "query",
          requestId: 1,
          query: "anh",
          limit: 10,
          userEmail: "default",
          context: defaultContext,
        },
        deps,
      ),
      handleSearchWorkerMessage(
        {
          type: "query",
          requestId: 2,
          query: "anh",
          limit: 10,
          userEmail: "default",
          context: defaultContext,
        },
        deps,
      ),
    ]);
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);
    expect(deps.posts).toHaveLength(2);
    const resultIds = deps.posts
      .filter(
        (p): p is Extract<SearchWorkerResponse, { type: "results" }> =>
          p.type === "results",
      )
      .map((p) => p.requestId);
    expect(resultIds).toEqual(expect.arrayContaining([1, 2]));
    expect(hitsOf(deps.posts).map((h) => h.id)).toContain("f1");
  });

  it("9. non-object messages are ignored: no throw, no post", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    await expect(
      handleSearchWorkerMessage(null as unknown as SearchWorkerRequest, deps),
    ).resolves.toBeUndefined();
    await expect(
      handleSearchWorkerMessage(
        "hello" as unknown as SearchWorkerRequest,
        deps,
      ),
    ).resolves.toBeUndefined();
    expect(deps.posts).toHaveLength(0);
    expect(deps.buildSpy).not.toHaveBeenCalled();
  });

  it("10. invalidate arriving mid-rebuild is not swallowed (old snapshot never published)", async () => {
    const deps = makeDeps({ files: [makeFile("f1", "Anh.mp3")] });
    // Deferred DB read keeps the rebuild parked mid-await so the test can
    // deliver invalidate exactly inside the DB-read window (precedent:
    // metadata.concurrency.test.ts generation-guard test). The SECOND read
    // (the bounded retry) returns post-invalidate data, proving the published
    // index can only come from a snapshot taken AFTER the invalidate.
    let resolveFiles!: (v: DriveFile[]) => void;
    const filesGate = new Promise<DriveFile[]>((resolve) => {
      resolveFiles = resolve;
    });
    let readCount = 0;
    deps.db.files.toArray = () => {
      readCount += 1;
      return readCount === 1
        ? filesGate
        : Promise.resolve([makeFile("f2", "Anh.mp3")]);
    };

    // First query kicks off the rebuild; everything before the DB await runs
    // synchronously, so the rebuild is already in-flight after this call.
    const firstQuery = handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 10,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    await handleSearchWorkerMessage({ type: "invalidate" }, deps);
    resolveFiles([makeFile("f1", "Anh.mp3")]);
    await firstQuery;

    // The pre-invalidate snapshot (f1) must never be published: the request
    // retries and answers from data read AFTER the invalidate instead.
    const ids = hitsOf(deps.posts).map((h) => h.id);
    expect(ids).toEqual(["f2"]);
    expect(searchWorkerState.stale).toBe(false);
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);

    // The index is usable afterwards (no extra rebuild).
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 11,
        query: "anh",
        limit: 10,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    expect(deps.buildSpy).toHaveBeenCalledTimes(1);
    expect(deps.posts[deps.posts.length - 1]?.type).toBe("results");
  });

  it("11. rebuilds scoped to the query frame's userEmail (cross-account rows never indexed)", async () => {
    const deps = makeDeps({
      files: [
        makeFile("mine", "My Song.mp3", { userEmail: "me@x" }),
        makeFile("theirs", "Other Song.mp3", { userEmail: "other@x" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 11,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: defaultContext,
      },
      deps,
    );
    // The rebuild received ONLY the owner's rows...
    const buildArgs = deps.buildSpy.mock.calls[0];
    expect((buildArgs?.[0] as DriveFile[]).map((f) => f.id)).toEqual(["mine"]);
    // ...so the other account's file is unreachable through the index.
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["mine"]);
  });

  it("12. an owner change drops the stale index and rebuilds scoped to the new owner", async () => {
    const deps = makeDeps({
      files: [
        makeFile("mine", "My Song.mp3", { userEmail: "me@x" }),
        makeFile("theirs", "Other Song.mp3", { userEmail: "other@x" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 12,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: defaultContext,
      },
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["mine"]);

    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 13,
        query: "song",
        limit: 10,
        userEmail: "other@x",
        context: defaultContext,
      },
      deps,
    );
    // Owner switch forces a rebuild (call 2) with only the new owner's rows.
    expect(deps.buildSpy).toHaveBeenCalledTimes(2);
    const secondArgs = deps.buildSpy.mock.calls[1];
    expect((secondArgs?.[0] as DriveFile[]).map((f) => f.id)).toEqual([
      "theirs",
    ]);
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["theirs"]);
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

  // ---- Rebuild freshness / account boundary (P0-1) -------------------------

  function queryFrame(
    requestId: number,
    query: string,
    userEmail = "default",
    context: SearchQueryContext = defaultContext,
  ): SearchWorkerRequest {
    return { type: "query", requestId, query, limit: 10, userEmail, context };
  }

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

// ---- Truncation signalling (S-05) -----------------------------------------
// The result cap stays: a broad query answers at most `limit` hits. What is
// new is that the frame also says how many matches existed BEFORE the slice,
// so the UI can admit the list is truncated instead of presenting 500 hits as
// the whole result set.
describe("search.worker truncation signalling", () => {
  beforeEach(() => {
    resetSearchWorkerState();
  });

  it("S05-1. a capped query reports the pre-slice count and truncated=true", async () => {
    const LIMIT = 5;
    const DOCS = 12;
    const deps = makeDeps({
      files: Array.from({ length: DOCS }, (_, i) =>
        makeFile(`trunc-${String(i)}`, `trunc-track-${String(i)}.mp3`),
      ),
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 301,
        query: "trunc-track",
        limit: LIMIT,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    const r = firstResult(deps.posts);
    expect(r.type).toBe("results");
    if (r.type === "results") {
      expect(r.hits).toHaveLength(LIMIT);
      expect(r.totalMatches).toBe(DOCS);
      expect(r.truncated).toBe(true);
    }
  });

  it("S05-2. an uncapped query reports truncated=false and an equal count", async () => {
    const deps = makeDeps({
      files: Array.from({ length: 3 }, (_, i) =>
        makeFile(`small-${String(i)}`, `small-track-${String(i)}.mp3`),
      ),
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 302,
        query: "small-track",
        limit: 500,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    const r = firstResult(deps.posts);
    if (r.type !== "results") throw new Error("expected results");
    expect(r.hits).toHaveLength(3);
    expect(r.totalMatches).toBe(3);
    expect(r.truncated).toBe(false);
  });

  it("S05-3. the fail-closed empty answer omits the field (old-shape frame still accepted)", async () => {
    // An empty query never touches the index and answers the LEGACY shape:
    // no totalMatches/truncated. Old frames must stay valid.
    const deps = makeDeps();
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 303,
        query: "   ",
        limit: 500,
        userEmail: "default",
        context: defaultContext,
      },
      deps,
    );
    const r = firstResult(deps.posts);
    if (r.type !== "results") throw new Error("expected results");
    expect(r.hits).toEqual([]);
    expect(r.totalMatches).toBeUndefined();
    expect(r.truncated).toBeUndefined();
  });

  it("S05-4. the wire guard still accepts a frame carrying the extra fields", () => {
    const frame = {
      type: "results",
      requestId: 7,
      hits: [],
      totalMatches: 900,
      truncated: true,
    };
    expect(isSearchWorkerResponse(frame)).toBe(true);
  });

  it("S05-5. the wire guard still accepts an OLD frame without the fields", () => {
    expect(
      isSearchWorkerResponse({ type: "results", requestId: 8, hits: [] }),
    ).toBe(true);
  });

  it("S05-6. a malformed extra field does not invalidate the frame (guard ignores it)", () => {
    expect(
      isSearchWorkerResponse({
        type: "results",
        requestId: 9,
        hits: [],
        totalMatches: "lots",
        truncated: "yes",
      }),
    ).toBe(true);
  });
});

// ---- Unified multi-source search (own Drive + shared + Telegram) -----------
function makeTelegramRow(
  accountId: string,
  peerId: string,
  messageId: number,
  over: Partial<TelegramTrackRow> = {},
): TelegramTrackRow {
  return {
    accountId,
    peerId,
    messageId,
    title: `Telegram Song ${String(messageId)}`,
    performer: "TG Performer",
    durationSecs: 180,
    fileName: `tg-${String(messageId)}.mp3`,
    fileSize: 2048,
    indexedAt: 1,
    ...over,
  };
}

describe("search.worker unified Drive + shared + Telegram", () => {
  beforeEach(() => {
    resetSearchWorkerState();
  });

  it("M1. indexes mixed own Drive + shared + Telegram rows for the active account in one query", async () => {
    const deps = makeDeps({
      files: [
        makeFile("own-1", "Song own.mp3", {
          parentId: "root",
          userEmail: "me@x",
        }),
        makeFile("shared-1", "Song shared.mp3", {
          parentId: "shared-root",
          userEmail: "me@x",
        }),
      ],
      telegramRows: [
        makeTelegramRow("me@x", "-1001", 7, {
          title: "Song telegram",
          performer: "TG Artist",
          fileName: "song-tg.flac",
        }),
        makeTelegramRow("other@x", "-1001", 8, {
          title: "Song other account",
        }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 501,
        query: "song",
        limit: 20,
        userEmail: "me@x",
        context: {
          mode: "global",
          rootIds: ["root", "shared-root", "telegram--1001"],
          sortField: "name",
          sortDir: "asc",
        },
      },
      deps,
    );
    const hits = hitsOf(deps.posts);
    expect(hits.map((h) => h.id).sort()).toEqual(
      expect.arrayContaining(["own-1", "shared-1", "-1001:7"]),
    );
    expect(hits.map((h) => h.id)).not.toContain("-1001:8");
    const tg = hits.find((h) => h.id === "-1001:7");
    expect(tg).toMatchObject({
      title: "Song telegram",
      artist: "TG Artist",
      isFolder: false,
      parentId: "telegram--1001",
      sourceKind: "telegram",
      source: "telegram",
      peerId: "-1001",
      messageId: 7,
      durationSecs: 180,
      originalName: "song-tg.flac",
      size: 2048,
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
  });

  it("M2. Telegram-only account (no Drive rows/token) searches its own indexed tracks by title, performer and fileName", async () => {
    const deps = makeDeps({
      files: [],
      telegramRows: [
        makeTelegramRow("telegram:42", "-1001", 1, {
          title: "Alpha Telegram",
          performer: "Singer Name",
          fileName: "unique-file.flac",
        }),
        makeTelegramRow("telegram:42", "-1001", 2, {
          title: "Beta",
          performer: "Other",
          fileName: "beta.mp3",
        }),
      ],
    });
    const ctx: SearchQueryContext = {
      mode: "global",
      rootIds: ["telegram--1001"],
      sortField: "relevance",
      sortDir: "desc",
    };
    for (const [requestId, query, expectedId] of [
      [601, "alpha", "-1001:1"],
      [602, "singer", "-1001:1"],
      [603, "unique", "-1001:1"],
      [604, "beta", "-1001:2"],
    ] as const) {
      await handleSearchWorkerMessage(
        {
          type: "query",
          requestId,
          query,
          limit: 10,
          userEmail: "telegram:42",
          context: ctx,
        },
        deps,
      );
      const last = deps.posts[deps.posts.length - 1];
      if (last?.type !== "results") throw new Error("expected results");
      expect(last.hits.map((h) => h.id)).toEqual([expectedId]);
    }
  });

  it("M3. folder/recursive modes under a Telegram root include its direct tracks only", async () => {
    const deps = makeDeps({
      files: [],
      telegramRows: [
        makeTelegramRow("telegram:42", "-1001", 1, { title: "Song one" }),
        makeTelegramRow("telegram:42", "-1001", 2, { title: "Song two" }),
        makeTelegramRow("telegram:42", "-2002", 3, { title: "Song elsewhere" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 701,
        query: "song",
        limit: 10,
        userEmail: "telegram:42",
        context: {
          mode: "folder",
          rootIds: ["telegram--1001"],
          currentFolderId: "telegram--1001",
          sortField: "name",
          sortDir: "asc",
        },
      },
      deps,
    );
    let last = deps.posts[deps.posts.length - 1];
    if (last?.type !== "results") throw new Error("expected results");
    expect(last.hits.map((h) => h.id).sort()).toEqual(["-1001:1", "-1001:2"]);

    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 702,
        query: "song",
        limit: 10,
        userEmail: "telegram:42",
        context: {
          mode: "recursive",
          rootIds: ["telegram--1001"],
          currentFolderId: "telegram--1001",
          sortField: "name",
          sortDir: "asc",
        },
      },
      deps,
    );
    last = deps.posts[deps.posts.length - 1];
    if (last?.type !== "results") throw new Error("expected results");
    expect(last.hits.map((h) => h.id).sort()).toEqual(["-1001:1", "-1001:2"]);
  });

  it("M4. Drive resourceKey rides through the SearchHit for shared link-shared results", async () => {
    const deps = makeDeps({
      files: [
        {
          ...makeFile("shared-1", "Song shared.mp3", {
            parentId: "shared-root",
            userEmail: "me@x",
          }),
          resourceKey: "rk-shared",
        },
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 801,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: {
          mode: "global",
          rootIds: ["shared-root"],
          sortField: "relevance",
          sortDir: "desc",
        },
      },
      deps,
    );
    const hit = hitsOf(deps.posts).find((h) => h.id === "shared-1");
    expect(hit?.resourceKey).toBe("rk-shared");
    expect(hit?.sourceKind).toBeUndefined();
  });

  it("M6. Telegram track dates flow into hits and sort mixed-source results by modifiedTime", async () => {
    const deps = makeDeps({
      files: [
        {
          ...makeFile("drive-old", "Song drive.mp3", {
            userEmail: "me@x",
          }),
          modifiedTime: "2024-01-01T00:00:00.000Z",
        },
      ],
      telegramRows: [
        makeTelegramRow("me@x", "-1001", 7, {
          title: "Song telegram new",
          modifiedTime: "2025-06-01T00:00:00.000Z",
        }),
        makeTelegramRow("me@x", "-1001", 8, {
          title: "Song telegram mid",
          modifiedTime: "2024-06-01T00:00:00.000Z",
        }),
      ],
    });
    const ctxBase = {
      mode: "global" as const,
      rootIds: ["root", "telegram--1001"],
    };
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 911,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: {
          ...ctxBase,
          sortField: "modifiedTime",
          sortDir: "asc",
        },
      },
      deps,
    );
    let hits = hitsOf(deps.posts);
    expect(hits.map((h) => h.id)).toEqual(["drive-old", "-1001:8", "-1001:7"]);
    expect(hits.find((h) => h.id === "-1001:7")?.modifiedTime).toBe(
      "2025-06-01T00:00:00.000Z",
    );

    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 912,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: {
          ...ctxBase,
          sortField: "modifiedTime",
          sortDir: "desc",
        },
      },
      deps,
    );
    hits = hitsOf(deps.posts);
    expect(hits.map((h) => h.id)).toEqual(["-1001:7", "-1001:8", "drive-old"]);
  });

  it("M5. a Drive hit and a Telegram track sharing the raw id both index and come back", async () => {
    const deps = makeDeps({
      files: [
        makeFile("-1001:7", "Collision drive.mp3", { userEmail: "me@x" }),
      ],
      telegramRows: [
        makeTelegramRow("me@x", "-1001", 7, { title: "Collision telegram" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 901,
        query: "collision",
        limit: 10,
        userEmail: "me@x",
        context: {
          mode: "global",
          rootIds: ["root", "telegram--1001"],
          sortField: "name",
          sortDir: "asc",
        },
      },
      deps,
    );
    const hits = hitsOf(deps.posts);
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.id)).toEqual(["-1001:7", "-1001:7"]);
    expect(hits.some((h) => h.sourceKind === "telegram")).toBe(true);
    expect(hits.some((h) => h.sourceKind !== "telegram")).toBe(true);
  });
});
