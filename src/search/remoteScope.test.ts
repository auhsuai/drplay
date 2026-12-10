import { describe, expect, it, vi } from "vitest";
import { filterHitsToRootScope } from "./remoteScope";
import type { SearchHit } from "./searchEngine";

// Contract tests for the remote-scope proof of hybrid search (S3).
//
// Drive search rows carry only `parents[0]` and no "which root do I belong to"
// flag, and the Drive API has no recursive descendant query (see the module
// header), so a remote hit is only allowed to reach the UI when its ancestor
// chain provably touches a configured root. Every lookup here is a fake — no
// network, no Dexie — which is exactly why the module takes its data sources
// as an injected `lookups` object.
//
// The outcome every case pins:
// - inScope     → the chain provably reaches a configured root
// - unresolved  → the chain could not be proven (fail closed, never shown)
// - outOfScope  → the chain was proven to end OUTSIDE every root

function makeHit(id: string, parentId: string): SearchHit {
  return {
    id,
    score: 0,
    name: `${id}.mp3`,
    isFolder: false,
    title: id,
    artist: null,
    parentId,
    mimeType: "audio/mpeg",
  };
}

function idsOf(hits: readonly SearchHit[]): string[] {
  return hits.map((hit) => hit.id);
}

// Missing keys resolve to `undefined` — same "not in the mirror" answer the
// real Dexie lookup gives for a folder the mirror has never seen.
function localLookup(rows: Record<string, string>) {
  return vi.fn((id: string): Promise<string | undefined> =>
    Promise.resolve(rows[id]),
  );
}

function driveLookup(rows: Record<string, string[]>) {
  return vi.fn((id: string): Promise<string[] | undefined> =>
    Promise.resolve(rows[id]),
  );
}

// A Drive lookup that must never run: any call fails the assertion below.
function unusedDrive() {
  return vi.fn((): Promise<string[] | undefined> => Promise.resolve(undefined));
}

describe("filterHitsToRootScope", () => {
  it("fails closed and counts every hit as unresolved when no roots are configured", async () => {
    const local = localLookup({ "folder-a": "root-a" });
    const drive = unusedDrive();

    const result = await filterHitsToRootScope(
      [makeHit("hit-1", "folder-a"), makeHit("hit-2", "folder-b")],
      {
        rootIds: [],
        lookups: { getLocalParent: local, fetchDriveParents: drive },
      },
    );

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(2);
    expect(result.outOfScope).toBe(0);
    // No root configured means no proof is even possible — do not spend lookups.
    expect(local).not.toHaveBeenCalled();
    expect(drive).not.toHaveBeenCalled();
  });

  it("fast-paths a hit whose parentId is itself a configured root", async () => {
    const local = localLookup({});
    const drive = unusedDrive();

    const result = await filterHitsToRootScope([makeHit("hit-1", "root-a")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(idsOf(result.inScope)).toEqual(["hit-1"]);
    expect(result.unresolved).toBe(0);
    expect(result.outOfScope).toBe(0);
    expect(local).not.toHaveBeenCalled();
    expect(drive).not.toHaveBeenCalled();
  });

  it("includes a hit whose OWN id is a configured root, without any lookup", async () => {
    // Local semantics (computeRootMembership seeds the roots into the visited
    // set) put the root folder itself in results: searching "mus" must find the
    // configured root folder "Music". Its parent chain is irrelevant.
    const local = localLookup({ "outside-folder": "somewhere-else" });
    const drive = unusedDrive();

    const result = await filterHitsToRootScope(
      [makeHit("root-a", "outside-folder")],
      {
        rootIds: ["root-a"],
        lookups: { getLocalParent: local, fetchDriveParents: drive },
      },
    );

    expect(idsOf(result.inScope)).toEqual(["root-a"]);
    expect(result.unresolved).toBe(0);
    expect(result.outOfScope).toBe(0);
    expect(local).not.toHaveBeenCalled();
    expect(drive).not.toHaveBeenCalled();
  });

  it("walks a deep all-local ancestor chain up to a root without touching Drive", async () => {
    // hit -> d4 -> d3 -> d2 -> d1 -> root-a ; root-a has NO mirror row (a
    // configured root never needs one).
    const local = localLookup({
      d4: "d3",
      d3: "d2",
      d2: "d1",
      d1: "root-a",
    });
    const drive = unusedDrive();

    const result = await filterHitsToRootScope([makeHit("hit-1", "d4")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(idsOf(result.inScope)).toEqual(["hit-1"]);
    expect(result.unresolved).toBe(0);
    expect(result.outOfScope).toBe(0);
    expect(local).toHaveBeenCalledTimes(4);
    // The mirror already proved the chain: a Drive round trip would be waste.
    expect(drive).not.toHaveBeenCalled();
  });

  it("falls back to Drive parents for a folder the mirror does not know, using parents[0]", async () => {
    // The mirror knows f2 -> f1 but nothing about f1; Drive answers f1.
    const local = localLookup({ f2: "f1" });
    // Drive allows several parents; the repo's canonical rule is parents[0].
    const drive = driveLookup({ f1: ["root-a", "other-parent"] });

    const result = await filterHitsToRootScope([makeHit("hit-1", "f2")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(idsOf(result.inScope)).toEqual(["hit-1"]);
    expect(result.unresolved).toBe(0);
    expect(result.outOfScope).toBe(0);
    expect(drive).toHaveBeenCalledTimes(1);
    expect(drive).toHaveBeenCalledWith("f1");
  });

  it("reuses the Drive parents cache across hits that share an ancestor", async () => {
    const local = localLookup({});
    const drive = driveLookup({ "folder-x": ["root-a"] });

    const result = await filterHitsToRootScope(
      [makeHit("hit-1", "folder-x"), makeHit("hit-2", "folder-x")],
      {
        rootIds: ["root-a"],
        lookups: { getLocalParent: local, fetchDriveParents: drive },
      },
    );

    expect(idsOf(result.inScope)).toEqual(["hit-1", "hit-2"]);
    expect(result.unresolved).toBe(0);
    // One Drive call for two hits: the second hit reads the cache.
    expect(drive).toHaveBeenCalledTimes(1);
  });

  it("keeps a caller-owned cache warm across separate calls", async () => {
    const local = localLookup({});
    const drive = driveLookup({ "folder-x": ["root-a"] });
    const cache = new Map<string, string[] | null>();

    const first = await filterHitsToRootScope([makeHit("hit-1", "folder-x")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
      driveParentsCache: cache,
    });
    const second = await filterHitsToRootScope([makeHit("hit-2", "folder-x")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
      driveParentsCache: cache,
    });

    expect(idsOf(first.inScope)).toEqual(["hit-1"]);
    expect(idsOf(second.inScope)).toEqual(["hit-2"]);
    // The cache outlives a single query: the second query reuses it.
    expect(drive).toHaveBeenCalledTimes(1);
    expect(cache.get("folder-x")).toEqual(["root-a"]);
  });

  it("remembers a failed Drive lookup as null and never retries it", async () => {
    const local = localLookup({});
    const drive = vi.fn((): Promise<string[] | undefined> =>
      Promise.reject(new Error("network down")),
    );
    const cache = new Map<string, string[] | null>();

    const result = await filterHitsToRootScope(
      [makeHit("hit-1", "folder-x"), makeHit("hit-2", "folder-x")],
      {
        rootIds: ["root-a"],
        lookups: { getLocalParent: local, fetchDriveParents: drive },
        driveParentsCache: cache,
      },
    );

    // A throw is modelled as `unresolved`, not as a failed batch.
    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(2);
    expect(result.outOfScope).toBe(0);
    expect(drive).toHaveBeenCalledTimes(1);
    expect(cache.get("folder-x")).toBeNull();
  });

  it("treats an undefined Drive answer as unresolved (not out of scope) and caches null", async () => {
    // The caller's contract: undefined = "could not look it up" (403, network,
    // malformed body). It is NOT proof that the folder has no parent, so it must
    // never be cached as an empty parent list nor counted as outOfScope.
    const local = localLookup({});
    const drive = vi.fn((): Promise<string[] | undefined> =>
      Promise.resolve(undefined),
    );
    const cache = new Map<string, string[] | null>();

    const result = await filterHitsToRootScope(
      [makeHit("hit-1", "folder-x"), makeHit("hit-2", "folder-x")],
      {
        rootIds: ["root-a"],
        lookups: { getLocalParent: local, fetchDriveParents: drive },
        driveParentsCache: cache,
      },
    );

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(2);
    expect(result.outOfScope).toBe(0);
    // Failure is remembered, but as "failed" — never as "no parent".
    expect(cache.get("folder-x")).toBeNull();
    // Second hit reuses the cached failure instead of re-asking Drive.
    expect(drive).toHaveBeenCalledTimes(1);
  });

  it("does not spend Drive budget on cache hits", async () => {
    const local = localLookup({});
    const drive = driveLookup({ "folder-x": ["root-a"] });

    const result = await filterHitsToRootScope(
      [makeHit("hit-1", "folder-x"), makeHit("hit-2", "folder-x")],
      {
        rootIds: ["root-a"],
        lookups: { getLocalParent: local, fetchDriveParents: drive },
        driveLookupBudget: 1,
      },
    );

    expect(idsOf(result.inScope)).toEqual(["hit-1", "hit-2"]);
    expect(drive).toHaveBeenCalledTimes(1);
  });

  it("never calls Drive when the budget is zero", async () => {
    const local = localLookup({});
    const drive = driveLookup({ "folder-x": ["root-a"] });

    const result = await filterHitsToRootScope([makeHit("hit-1", "folder-x")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
      driveLookupBudget: 0,
    });

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
    expect(drive).not.toHaveBeenCalled();
  });

  it("stops proving chains once the budget is exhausted mid-batch", async () => {
    const local = localLookup({});
    const drive = driveLookup({
      "folder-a": ["root-a"],
      "folder-b": ["root-a"],
    });

    const result = await filterHitsToRootScope(
      [makeHit("hit-1", "folder-a"), makeHit("hit-2", "folder-b")],
      {
        rootIds: ["root-a"],
        lookups: { getLocalParent: local, fetchDriveParents: drive },
        driveLookupBudget: 1,
      },
    );

    expect(idsOf(result.inScope)).toEqual(["hit-1"]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
    expect(drive).toHaveBeenCalledTimes(1);
  });

  it("counts a cycle as unresolved instead of looping forever", async () => {
    const local = localLookup({ A: "B", B: "A" });
    const drive = unusedDrive();

    const result = await filterHitsToRootScope([makeHit("hit-1", "A")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
    expect(local).toHaveBeenCalledTimes(2);
  });

  it("counts a self-parent row as unresolved", async () => {
    const local = localLookup({ loop: "loop" });
    const drive = unusedDrive();

    const result = await filterHitsToRootScope([makeHit("hit-1", "loop")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
  });

  it("counts an empty parentId as unresolved without any lookup", async () => {
    const local = localLookup({});
    const drive = unusedDrive();

    const result = await filterHitsToRootScope([makeHit("hit-1", "")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
    expect(local).not.toHaveBeenCalled();
  });

  it("counts a malformed (non-string) parentId as unresolved", async () => {
    const broken = {
      ...makeHit("hit-1", "x"),
      parentId: 42,
    } as unknown as SearchHit;
    const local = localLookup({});
    const drive = unusedDrive();

    const result = await filterHitsToRootScope([broken], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    // Untrusted wire data must not throw and must not be trusted.
    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
    expect(local).not.toHaveBeenCalled();
  });

  it("counts a branch proven to end outside every root as outOfScope", async () => {
    // Mirror proves f2 -> f1; Drive proves f1 has NO parent at all, so the
    // chain terminates outside every configured root. That is provably
    // out-of-scope — not "unresolved" (which would mean unproven).
    const local = localLookup({ f2: "f1" });
    const drive = driveLookup({ f1: [] });

    const result = await filterHitsToRootScope([makeHit("hit-1", "f2")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(0);
    expect(result.outOfScope).toBe(1);
    expect(drive).toHaveBeenCalledWith("f1");
  });

  it("counts an immediate Drive 'no parents' answer as outOfScope", async () => {
    const local = localLookup({});
    const drive = driveLookup({ "folder-z": [] });

    const result = await filterHitsToRootScope([makeHit("hit-1", "folder-z")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local, fetchDriveParents: drive },
    });

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(0);
    expect(result.outOfScope).toBe(1);
  });

  it("counts a hit with no usable lookup source as unresolved", async () => {
    const local = localLookup({});

    const result = await filterHitsToRootScope([makeHit("hit-1", "folder-x")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: local },
    });

    expect(result.inScope).toEqual([]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
  });

  it("treats a throwing mirror lookup as unresolved and keeps processing the batch", async () => {
    const local = vi.fn((id: string): Promise<string | undefined> => {
      if (id === "boom") return Promise.reject(new Error("dexie read failed"));
      return Promise.resolve(undefined);
    });

    const result = await filterHitsToRootScope(
      [makeHit("hit-1", "boom"), makeHit("hit-2", "root-a")],
      {
        rootIds: ["root-a"],
        lookups: { getLocalParent: local },
      },
    );

    expect(idsOf(result.inScope)).toEqual(["hit-2"]);
    expect(result.unresolved).toBe(1);
    expect(result.outOfScope).toBe(0);
  });

  it("preserves the input order of in-scope hits", async () => {
    const local = localLookup({ "folder-x": "root-a" });

    const result = await filterHitsToRootScope(
      [
        makeHit("hit-b", "root-a"),
        makeHit("hit-skip", ""),
        makeHit("hit-a", "folder-x"),
        makeHit("hit-c", "root-a"),
      ],
      { rootIds: ["root-a"], lookups: { getLocalParent: local } },
    );

    // Merge (S4) relies on this order: local relevance first, Drive order kept.
    expect(idsOf(result.inScope)).toEqual(["hit-b", "hit-a", "hit-c"]);
    expect(result.unresolved).toBe(1);
  });

  it("stops walking after maxDepth steps", async () => {
    const chain = localLookup({ c: "b", b: "a", a: "root-a" });

    const tooShallow = await filterHitsToRootScope([makeHit("hit-1", "c")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: chain },
      maxDepth: 2,
    });
    const deepEnough = await filterHitsToRootScope([makeHit("hit-1", "c")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: chain },
      maxDepth: 3,
    });

    expect(tooShallow.inScope).toEqual([]);
    expect(tooShallow.unresolved).toBe(1);
    expect(idsOf(deepEnough.inScope)).toEqual(["hit-1"]);
  });

  it("still accepts a direct child of a root when maxDepth is zero", async () => {
    const result = await filterHitsToRootScope([makeHit("hit-1", "root-a")], {
      rootIds: ["root-a"],
      lookups: { getLocalParent: localLookup({}) },
      maxDepth: 0,
    });

    expect(idsOf(result.inScope)).toEqual(["hit-1"]);
  });

  it("does not mutate the hits, the root list or the options object", async () => {
    const hits = Object.freeze([
      Object.freeze(makeHit("hit-1", "root-a")),
      Object.freeze(makeHit("hit-2", "")),
    ]);
    const rootIds = Object.freeze(["root-a"]);
    const lookups = Object.freeze({ getLocalParent: localLookup({}) });
    const options = Object.freeze({ rootIds, lookups });

    const result = await filterHitsToRootScope(hits, options);

    // Same references in, same references out — the array is rebuilt, not edited.
    expect(idsOf(result.inScope)).toEqual(["hit-1"]);
    expect(result.inScope[0]).toBe(hits[0]);
    expect(idsOf(hits)).toEqual(["hit-1", "hit-2"]);
  });
});
