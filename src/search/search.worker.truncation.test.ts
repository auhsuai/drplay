import { beforeEach, describe, expect, it } from "vitest";
import { handleSearchWorkerMessage, isSearchWorkerResponse, resetSearchWorkerState } from "./search.worker";
import { defaultContext, makeFile, makeDeps, firstResult } from "./search.worker.testUtils";

// Worker handler tests run in the vitest node environment: handleSearchWorkerMessage
// is pure-ish with injectable deps (db/build/query/post), so no real Worker and
// no fake-indexeddb are needed — mirrors proSync.worker.test.ts.
// Module-level rebuild state is reset per test via resetSearchWorkerState().

// Every query frame must carry a scope (fail-closed wire, FIX 1/B2).
// Drains the promise chain of one rebuild attempt (toArray -> build ->
// ensureFreshIndex .finally -> retry loop tick).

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
