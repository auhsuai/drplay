import { describe, it, expect } from "vitest";
import { mergeSearchHits, type MergeSearchOptions } from "./mergeSearchHits";
import type { SearchSortSpec } from "./hitSort";
import type { SearchHit } from "./searchEngine";

// Contract tests for the hybrid-search merge step (S4). Local hits come from
// MiniSearch (real score/title/artist), remote hits from Drive (score 0,
// artist null, title = filename minus extension). The merge never invents an
// order of its own: it feeds the shared sorter in ./hitSort, so these cases
// pin the consequences of that shared ordering, not a second comparator.

const RELEVANCE: SearchSortSpec = { field: "relevance", dir: "desc" };
const NAME_ASC: SearchSortSpec = { field: "name", dir: "asc" };
const NAME_DESC: SearchSortSpec = { field: "name", dir: "desc" };

function makeHit(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    score?: number;
    title?: string;
    artist?: string | null;
    size?: number;
    modifiedTime?: string;
  } = {},
): SearchHit {
  const isFolder = opts.isFolder === true;
  // Title/artist defaults model a real file: the local engine strips the
  // extension for the title and only fills artist when metadata exists.
  const hit: SearchHit = {
    id,
    score: opts.score ?? 0,
    name,
    isFolder,
    title: opts.title ?? (isFolder ? name : name.replace(/\.[^.]+$/, "")),
    artist: opts.artist ?? null,
    parentId: `parent-${id}`,
    mimeType: isFolder ? "application/vnd.google-apps.folder" : "audio/mpeg",
  };
  // exactOptionalPropertyTypes: only write optional fields when defined.
  if (opts.size !== undefined) hit.size = opts.size;
  if (opts.modifiedTime !== undefined) hit.modifiedTime = opts.modifiedTime;
  return hit;
}

function idsOf(hits: readonly SearchHit[]): string[] {
  return hits.map((hit) => hit.id);
}

function options(overrides: MergeSearchOptions): MergeSearchOptions {
  return overrides;
}

describe("mergeSearchHits", () => {
  describe("degenerate inputs", () => {
    it("returns the remote-only list with folders first and no local bookkeeping", () => {
      const remote = [
        makeHit("r-file", "b.mp3"),
        makeHit("r-folder", "Zed", { isFolder: true }),
        makeHit("r-file-2", "a.mp3"),
      ];

      const result = mergeSearchHits([], remote, RELEVANCE, 10);

      // Remote order is preserved inside each group; only the folder moves up.
      expect(idsOf(result.hits)).toEqual(["r-folder", "r-file", "r-file-2"]);
      expect(result.addedFromRemote).toBe(2 + 1);
      expect(result.totalMatches).toBe(3);
      expect(result.truncated).toBe(false);
    });

    it("with no remote hits is exactly sort + slice of the local list plus its stats", () => {
      const local = [makeHit("l-b", "bravo.mp3"), makeHit("l-a", "alpha.mp3")];

      const result = mergeSearchHits(local, [], NAME_ASC, 1, {
        localTotalMatches: 7,
        localTruncated: true,
      });

      expect(idsOf(result.hits)).toEqual(["l-a"]);
      expect(result.addedFromRemote).toBe(0);
      // The worker's pre-cap count wins over localHits.length (it saw more).
      expect(result.totalMatches).toBe(7);
      expect(result.truncated).toBe(true);
    });

    it("with both lists empty reports zero matches and no truncation", () => {
      const result = mergeSearchHits([], [], RELEVANCE, 10);

      expect(result.hits).toEqual([]);
      expect(result.addedFromRemote).toBe(0);
      expect(result.totalMatches).toBe(0);
      expect(result.truncated).toBe(false);
    });
  });

  describe("id dedupe", () => {
    it("keeps the LOCAL object untouched when remote reports the same id", () => {
      const localHit = makeHit("dup", "Song One.mp3", {
        score: 4.2,
        title: "Real Metadata Title",
        artist: "Real Artist",
      });
      const remoteHit = makeHit("dup", "song one.mp3", {
        score: 0,
        title: "Song One",
        artist: null,
      });
      const local = [localHit];
      const remote = [remoteHit];

      const result = mergeSearchHits(local, remote, RELEVANCE, 10);

      expect(result.hits).toHaveLength(1);
      // Identity, not just equality: the local object survives verbatim.
      expect(result.hits[0]).toBe(localHit);
      expect(result.hits[0]?.score).toBe(4.2);
      expect(result.hits[0]?.title).toBe("Real Metadata Title");
      expect(result.hits[0]?.artist).toBe("Real Artist");
      // A duplicate is not an addition, so it must not inflate the total.
      expect(result.addedFromRemote).toBe(0);
      expect(result.totalMatches).toBe(1);
    });

    it("collapses remote hits that repeat an id within the remote list itself", () => {
      const firstRemote = makeHit("same", "same.mp3", { size: 10 });
      const secondRemote = makeHit("same", "same.mp3", { size: 99 });

      const result = mergeSearchHits(
        [],
        [firstRemote, secondRemote],
        RELEVANCE,
        10,
      );

      expect(result.hits).toHaveLength(1);
      expect(result.hits[0]).toBe(firstRemote);
      expect(result.hits[0]?.size).toBe(10);
      expect(result.addedFromRemote).toBe(1);
      expect(result.totalMatches).toBe(1);
    });
  });

  describe("relevance ordering (stable partition)", () => {
    it("puts local folders before remote folders and local files before remote files", () => {
      const local = [
        makeHit("l-file-1", "local-one.mp3"),
        makeHit("l-folder-1", "Local Folder", { isFolder: true }),
        makeHit("l-file-2", "local-two.mp3"),
      ];
      const remote = [
        makeHit("r-file-1", "remote-one.mp3"),
        makeHit("r-folder-1", "Remote Folder", { isFolder: true }),
        makeHit("r-file-2", "remote-two.mp3"),
      ];

      const result = mergeSearchHits(local, remote, RELEVANCE, 10);

      expect(idsOf(result.hits)).toEqual([
        "l-folder-1",
        "r-folder-1",
        "l-file-1",
        "l-file-2",
        "r-file-1",
        "r-file-2",
      ]);
      expect(result.addedFromRemote).toBe(3);
      expect(result.totalMatches).toBe(6);
    });

    it("lifts a trailing remote folder above local files (folders first everywhere)", () => {
      const local = [
        makeHit("l-file-1", "local-one.mp3"),
        makeHit("l-file-2", "local-two.mp3"),
      ];
      const remote = [makeHit("r-folder", "Remote Folder", { isFolder: true })];

      const result = mergeSearchHits(local, remote, RELEVANCE, 10);

      expect(idsOf(result.hits)).toEqual(["r-folder", "l-file-1", "l-file-2"]);
    });

    it("ignores the direction for relevance, exactly like the shared sorter", () => {
      const local = [makeHit("l-file", "local.mp3")];
      const remote = [makeHit("r-folder", "Remote Folder", { isFolder: true })];

      const asc = mergeSearchHits(
        local,
        remote,
        {
          field: "relevance",
          dir: "asc",
        },
        10,
      );
      const desc = mergeSearchHits(local, remote, RELEVANCE, 10);

      expect(idsOf(asc.hits)).toEqual(["r-folder", "l-file"]);
      expect(idsOf(desc.hits)).toEqual(idsOf(asc.hits));
    });
  });

  describe("field ordering applies to the merged list, not per source", () => {
    it("sorts name ascending across both sources with the natural collator", () => {
      const local = [
        makeHit("l-2", "track 2.mp3"),
        makeHit("l-10", "track 10.mp3"),
      ];
      const remote = [
        makeHit("r-1", "track 1.mp3"),
        makeHit("r-3", "Track 3.mp3"),
      ];

      const result = mergeSearchHits(local, remote, NAME_ASC, 10);

      // compareNatural: numbers compare numerically, case-insensitively.
      expect(idsOf(result.hits)).toEqual(["r-1", "l-2", "r-3", "l-10"]);
    });

    it("sorts name descending across both sources with folders still first", () => {
      const local = [
        makeHit("l-a", "alpha.mp3"),
        makeHit("l-folder", "zzz", {
          isFolder: true,
        }),
      ];
      const remote = [makeHit("r-m", "mike.mp3")];

      const result = mergeSearchHits(local, remote, NAME_DESC, 10);

      // The folder leads despite its name sorting last; the mixed names then
      // run from mike down to alpha.
      expect(idsOf(result.hits)).toEqual(["l-folder", "r-m", "l-a"]);
    });

    it("keeps invalid size pinned to the bottom in both directions", () => {
      const local = [makeHit("l-no-size", "no-size.mp3")];
      const remote = [makeHit("r-small", "small.mp3", { size: 5 })];

      const asc = mergeSearchHits(
        local,
        remote,
        {
          field: "size",
          dir: "asc",
        },
        10,
      );
      const desc = mergeSearchHits(
        local,
        remote,
        {
          field: "size",
          dir: "desc",
        },
        10,
      );

      expect(idsOf(asc.hits)).toEqual(["r-small", "l-no-size"]);
      expect(idsOf(desc.hits)).toEqual(["r-small", "l-no-size"]);
    });
  });

  describe("cap and bookkeeping", () => {
    it("caps the merged list and reports the pre-cap total (3 local + 2 remote, limit 4)", () => {
      const local = [
        makeHit("l-1", "local-1.mp3"),
        makeHit("l-2", "local-2.mp3"),
        makeHit("l-3", "local-3.mp3"),
      ];
      const remote = [
        makeHit("r-1", "remote-1.mp3"),
        makeHit("r-2", "remote-2.mp3"),
      ];

      const result = mergeSearchHits(local, remote, RELEVANCE, 4);

      expect(idsOf(result.hits)).toEqual(["l-1", "l-2", "l-3", "r-1"]);
      expect(result.hits).toHaveLength(4);
      expect(result.addedFromRemote).toBe(2);
      expect(result.totalMatches).toBe(5);
      expect(result.truncated).toBe(true);
    });

    it("is not truncated when the merged list fits exactly", () => {
      const local = [makeHit("l-1", "local-1.mp3")];
      const remote = [makeHit("r-1", "remote-1.mp3")];

      const result = mergeSearchHits(local, remote, RELEVANCE, 2);

      expect(idsOf(result.hits)).toEqual(["l-1", "r-1"]);
      expect(result.totalMatches).toBe(2);
      expect(result.truncated).toBe(false);
    });

    it("treats limit 0 as an empty page that is still truncated", () => {
      const local = [makeHit("l-1", "local-1.mp3")];
      const remote = [makeHit("r-1", "remote-1.mp3")];

      const result = mergeSearchHits(local, remote, RELEVANCE, 0);

      expect(result.hits).toEqual([]);
      expect(result.addedFromRemote).toBe(1);
      expect(result.totalMatches).toBe(2);
      expect(result.truncated).toBe(true);
    });

    it("never lets a negative, NaN or infinite limit widen the page", () => {
      const local = [
        makeHit("l-1", "local-1.mp3"),
        makeHit("l-2", "local-2.mp3"),
      ];

      for (const limit of [-3, Number.NaN, Number.POSITIVE_INFINITY]) {
        const result = mergeSearchHits(local, [], RELEVANCE, limit);
        expect(result.hits).toEqual([]);
        // Matches exist but none are visible, so the list is truncated.
        expect(result.truncated).toBe(true);
        expect(result.totalMatches).toBe(2);
      }
    });

    it("truncates a fractional limit down to a whole row count", () => {
      const local = [
        makeHit("l-1", "local-1.mp3"),
        makeHit("l-2", "local-2.mp3"),
        makeHit("l-3", "local-3.mp3"),
      ];

      const result = mergeSearchHits(local, [], RELEVANCE, 2.9);

      expect(idsOf(result.hits)).toEqual(["l-1", "l-2"]);
      expect(result.truncated).toBe(true);
    });

    it("adds the remote additions on top of the worker's pre-cap local total", () => {
      // The worker capped its own list at 2 hits but counted 9 matches: the
      // total must reflect what the engine saw, not localHits.length.
      const local = [
        makeHit("l-1", "local-1.mp3"),
        makeHit("l-2", "local-2.mp3"),
      ];
      const remote = [
        makeHit("r-1", "remote-1.mp3"),
        makeHit("r-2", "remote-2.mp3"),
      ];

      const result = mergeSearchHits(
        local,
        remote,
        RELEVANCE,
        10,
        options({ localTotalMatches: 9, localTruncated: true }),
      );

      expect(result.hits).toHaveLength(4);
      expect(result.addedFromRemote).toBe(2);
      expect(result.totalMatches).toBe(11);
      // The local half was already capped upstream, so the page is partial even
      // though every merged hit fits.
      expect(result.truncated).toBe(true);
    });

    it("does not report truncation when the local total was not capped", () => {
      const local = [makeHit("l-1", "local-1.mp3")];
      const remote = [makeHit("r-1", "remote-1.mp3")];

      const result = mergeSearchHits(
        local,
        remote,
        RELEVANCE,
        10,
        options({ localTotalMatches: 5, localTruncated: false }),
      );

      expect(result.totalMatches).toBe(6);
      expect(result.truncated).toBe(false);
    });
  });

  describe("pin grouping (pinned folder > folder > pinned file > file)", () => {
    const pinnedSet = (...ids: string[]): ReadonlySet<string> => new Set(ids);

    it("orders the four pin groups and keeps the incoming relevance order inside each", () => {
      const local = [
        makeHit("file-1", "file-1.mp3"),
        makeHit("pinned-file-2", "pinned-file-2.mp3"),
        makeHit("folder-1", "Folder One", { isFolder: true }),
        makeHit("pinned-file-1", "pinned-file-1.mp3"),
      ];
      const remote = [
        makeHit("folder-2", "Folder Two", { isFolder: true }),
        makeHit("pinned-folder", "Pinned Folder", { isFolder: true }),
      ];

      const result = mergeSearchHits(
        local,
        remote,
        RELEVANCE,
        10,
        undefined,
        pinnedSet("pinned-folder", "pinned-file-1", "pinned-file-2"),
      );

      expect(idsOf(result.hits)).toEqual([
        "pinned-folder",
        "folder-1",
        "folder-2",
        "pinned-file-2",
        "pinned-file-1",
        "file-1",
      ]);
    });

    it("keeps the selected search field sort inside each pin group", () => {
      const local = [
        makeHit("pfile-z", "zulu.mp3"),
        makeHit("file-z", "mike.mp3"),
        makeHit("pfile-a", "alpha.mp3"),
      ];
      const remote = [
        makeHit("folder-z", "Zulu Folder", { isFolder: true }),
        makeHit("folder-a", "Alpha Folder", { isFolder: true }),
      ];

      const result = mergeSearchHits(
        local,
        remote,
        NAME_ASC,
        10,
        undefined,
        pinnedSet("pfile-z", "pfile-a"),
      );

      expect(idsOf(result.hits)).toEqual([
        "folder-a",
        "folder-z",
        "pfile-a",
        "pfile-z",
        "file-z",
      ]);
    });

    it("applies pin groups before the cap so a pinned hit outside the old top is kept", () => {
      const local = [
        makeHit("l-1", "one.mp3"),
        makeHit("l-2", "two.mp3"),
        makeHit("l-3", "three.mp3"),
        makeHit("l-pinned", "zzz-pinned.mp3"),
      ];

      const result = mergeSearchHits(
        local,
        [],
        RELEVANCE,
        2,
        undefined,
        pinnedSet("l-pinned"),
      );

      expect(idsOf(result.hits)).toEqual(["l-pinned", "l-1"]);
      expect(result.hits).toHaveLength(2);
      expect(result.totalMatches).toBe(4);
      expect(result.truncated).toBe(true);
    });

    it("keeps a pinned folder above folders and a pinned file above files with name desc", () => {
      const local = [
        makeHit("folder-b", "Bravo", { isFolder: true }),
        makeHit("pinned-folder-a", "Alpha", { isFolder: true }),
        makeHit("file-b", "Bravo.mp3"),
        makeHit("pinned-file-a", "Alpha.mp3"),
      ];

      const result = mergeSearchHits(
        local,
        [],
        NAME_DESC,
        10,
        undefined,
        pinnedSet("pinned-folder-a", "pinned-file-a"),
      );

      expect(idsOf(result.hits)).toEqual([
        "pinned-folder-a",
        "folder-b",
        "pinned-file-a",
        "file-b",
      ]);
    });

    it("keeps the old ordering with an empty pinned set", () => {
      const local = [
        makeHit("file-a", "alpha.mp3"),
        makeHit("folder-z", "Zulu", { isFolder: true }),
      ];
      const withoutPins = mergeSearchHits(local, [], NAME_ASC, 10);
      const withEmptySet = mergeSearchHits(
        local,
        [],
        NAME_ASC,
        10,
        undefined,
        new Set<string>(),
      );
      expect(idsOf(withEmptySet.hits)).toEqual(idsOf(withoutPins.hits));
      expect(idsOf(withEmptySet.hits)).toEqual(["folder-z", "file-a"]);
    });
  });

  describe("purity", () => {
    it("does not mutate or reorder the input lists, the sort spec or the hits", () => {
      const local = Object.freeze([
        makeHit("l-b", "bravo.mp3", { size: 2 }),
        makeHit("l-folder", "Folder", { isFolder: true }),
      ]);
      const remote = Object.freeze([
        makeHit("r-a", "alpha.mp3", { size: 1 }),
        makeHit("l-b", "bravo.mp3"),
      ]);
      const sort: SearchSortSpec = { field: "name", dir: "asc" };
      const localBefore = idsOf(local);
      const remoteBefore = idsOf(remote);

      const result = mergeSearchHits(local, remote, sort, 10);

      expect(idsOf(local)).toEqual(localBefore);
      expect(idsOf(remote)).toEqual(remoteBefore);
      expect(sort).toEqual({ field: "name", dir: "asc" });
      // Folders first, then the two distinct files by natural name order.
      expect(idsOf(result.hits)).toEqual(["l-folder", "r-a", "l-b"]);
      // The returned list is a fresh array, not one of the inputs.
      expect(result.hits).not.toBe(local);
      expect(result.hits).not.toBe(remote);
    });
  });
});

describe("mergeSearchHits source-aware identity", () => {
  it("keeps a local Telegram hit and a remote Drive hit that share the raw id", () => {
    const local: SearchHit = {
      ...makeHit("-1001:7", "tg-song.mp3", {
        title: "Telegram Song",
        artist: "TG Artist",
      }),
      sourceKind: "telegram",
      source: "telegram",
      peerId: "-1001",
      messageId: 7,
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    };
    const remote = makeHit("-1001:7", "drive-song.mp3", {
      title: "Drive Song",
    });

    const result = mergeSearchHits([local], [remote], RELEVANCE, 10);

    expect(result.hits).toHaveLength(2);
    expect(result.hits.some((h) => h.sourceKind === "telegram")).toBe(true);
    expect(result.hits.some((h) => h.sourceKind === undefined)).toBe(true);
    expect(result.addedFromRemote).toBe(1);
  });

  it("still dedupes two hits from the same Telegram source and local wins", () => {
    const local: SearchHit = {
      ...makeHit("-1001:9", "tg.mp3", { title: "Local TG" }),
      sourceKind: "telegram",
      source: "telegram",
    };
    const duplicate: SearchHit = {
      ...makeHit("-1001:9", "tg.mp3", { title: "Duplicate TG" }),
      sourceKind: "telegram",
      source: "telegram",
    };
    const result = mergeSearchHits([local], [duplicate], RELEVANCE, 10);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.title).toBe("Local TG");
  });
});
