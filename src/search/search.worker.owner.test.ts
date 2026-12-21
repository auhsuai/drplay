import { beforeEach, describe, expect, it } from "vitest";
import { handleSearchWorkerMessage, resetSearchWorkerState, searchWorkerState } from "./search.worker";
import type { DriveFile } from "../db/db";
import { defaultContext, makeFile, makeDeps, hitsOf } from "./search.worker.testUtils";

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
});
