import { describe, it, expect } from "vitest";
import { type buildSearchIndex, queryIndex } from ".";
import { compareNatural } from "../../utils/naturalSortCollator";
import type { SearchHit } from ".";
import { FOLDER_MIME, makeFile, buildIndex } from "./index.testUtils";

// Pure module tests: no fake-indexeddb needed — buildSearchIndex/queryIndex
// operate entirely in memory over DriveFile objects.

// The account every fixture row belongs to (C11: metadata rows are keyed
// `metadata_<email>_<fileId>`), matching makeFile()'s userEmail.
// Every query needs a scope now (fail-closed engine) — there is no unscoped
// path left. These legacy cases all live under the shared "root" parent, so
// they ask with that global scope via `ask`, keeping their original intents.

describe("searchEngine", () => {
  describe("search sorting (B3)", () => {
    // Fixed relevance ranking via distinct name-token counts; docs share one
    // root so the root scope never interferes with sort assertions.
    const ROOT = "sort-root";

    function makeSortTree(): ReturnType<typeof buildSearchIndex> {
      return buildIndex([
        makeFile(ROOT, "Sort Root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        // files: same token "song" so they all match one query.
        makeFile("f1", "song.mp3", {
          parentId: ROOT,
          size: 300,
          modifiedTime: "2024-03-01T00:00:00.000Z",
        }),
        makeFile("f2", "song b.mp3", {
          parentId: ROOT,
          size: 100,
          modifiedTime: "2024-01-01T00:00:00.000Z",
        }),
        makeFile("f3", "song a.mp3", {
          parentId: ROOT,
          size: 200,
          modifiedTime: "2024-02-01T00:00:00.000Z",
        }),
        // folder matched by the same query via name.
        makeFile("fold", "song folder", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: ROOT,
        }),
        // invalid/missing date + missing size rows.
        makeFile("f-bad-date", "song bad date.mp3", {
          parentId: ROOT,
          size: 50,
          modifiedTime: "not-a-date",
        }),
        makeFile("f-no-size", "song no size.mp3", {
          parentId: ROOT,
          modifiedTime: "2023-06-01T00:00:00.000Z",
        }),
      ]);
    }

    const scope = { mode: "global" as const, rootIds: [ROOT] };

    it("S1. relevance default (no sort spec) keeps byScore order + folders first", () => {
      const index = makeSortTree();
      const hits = queryIndex(index, "song", 20, scope);
      // Folder group leads (B4), then byScore desc inside each group.
      expect(hits[0]?.isFolder).toBe(true);
      for (const group of [true, false]) {
        const scores = hits
          .filter((h) => h.isFolder === group)
          .map((h) => h.score);
        expect(scores).toEqual([...scores].sort((a, b) => b - a));
      }
      // Explicit relevance spec behaves identically.
      const explicit = queryIndex(index, "song", 20, scope, {
        field: "relevance",
        dir: "desc",
      });
      expect(explicit.map((h) => h.id)).toEqual(hits.map((h) => h.id));
      // And so does the no-spec default vs an explicit one in the other dir:
      // relevance ignores dir (score order is already the ranking).
      const explicitAsc = queryIndex(index, "song", 20, scope, {
        field: "relevance",
        dir: "asc",
      });
      expect(explicitAsc.map((h) => h.id)).toEqual(hits.map((h) => h.id));
    });

    it("S2. name asc/desc sorts by filename WITH extension, folders first both ways", () => {
      const index = makeSortTree();
      const asc = queryIndex(index, "song", 20, scope, {
        field: "name",
        dir: "asc",
      });
      const ascIds = asc.map((h) => h.id);
      // Extension matters: "song.mp3" vs "song a.mp3" — plain names would tie.
      expect(ascIds.indexOf("fold")).toBeLessThan(ascIds.indexOf("f1"));
      const fileNames = asc.filter((h) => !h.isFolder).map((h) => h.name);
      // Expected order comes from the SHARED natural collator (B5), the same
      // one the folder listing uses — not a bare localeCompare.
      expect(fileNames).toEqual([...fileNames].sort(compareNatural));
      const desc = queryIndex(index, "song", 20, scope, {
        field: "name",
        dir: "desc",
      });
      // Folders stay first even when desc.
      expect(desc[0]?.isFolder).toBe(true);
      const descNames = desc.filter((h) => !h.isFolder).map((h) => h.name);
      expect(descNames).toEqual(
        [...descNames].sort((a, b) => compareNatural(b, a)),
      );
    });

    it("S3. modifiedTime asc/desc: invalid/missing dates pin to the bottom in BOTH directions", () => {
      const index = makeSortTree();
      const asc = queryIndex(index, "song", 20, scope, {
        field: "modifiedTime",
        dir: "asc",
      });
      const ascFiles = asc.filter((h) => !h.isFolder).map((h) => h.id);
      expect(ascFiles[ascFiles.length - 1]).toBe("f-bad-date");
      // asc: oldest real date first.
      expect(ascFiles[0]).toBe("f-no-size"); // 2023-06-01
      const desc = queryIndex(index, "song", 20, scope, {
        field: "modifiedTime",
        dir: "desc",
      });
      const descFiles = desc.filter((h) => !h.isFolder).map((h) => h.id);
      // desc: newest real date first; invalid STILL pinned bottom.
      expect(descFiles[0]).toBe("f1"); // 2024-03-01
      expect(descFiles[descFiles.length - 1]).toBe("f-bad-date");
    });

    it("S4. size asc/desc: missing sizes pin to the bottom in BOTH directions", () => {
      const index = makeSortTree();
      const asc = queryIndex(index, "song", 20, scope, {
        field: "size",
        dir: "asc",
      });
      const ascFiles = asc.filter((h) => !h.isFolder);
      const sizedAsc = ascFiles
        .filter((h) => typeof h.size === "number")
        .map((h) => h.size as number);
      expect(sizedAsc).toEqual([...sizedAsc].sort((a, b) => a - b));
      expect(ascFiles[ascFiles.length - 1]?.size).toBeUndefined();
      const desc = queryIndex(index, "song", 20, scope, {
        field: "size",
        dir: "desc",
      });
      const descFiles = desc.filter((h) => !h.isFolder);
      const sizedDesc = descFiles
        .filter((h) => typeof h.size === "number")
        .map((h) => h.size as number);
      expect(sizedDesc).toEqual([...sizedDesc].sort((a, b) => b - a));
      // Missing size still last when desc (pin does not flip).
      expect(descFiles[descFiles.length - 1]?.size).toBeUndefined();
    });

    it("S5. sort applies to the FULL filtered set BEFORE the limit slice", () => {
      const index = makeSortTree();
      // limit 2 on name asc. Folders-first always wins the first slot
      // ("fold" = "song folder" sorts before files alphabetically too).
      // If the engine sliced by RELEVANCE before sorting, the name-asc top-2
      // would be [fold, f1] (byScore ranks f1 #1) — instead the true name
      // order [fold, f3] proves sort ran on the full set before the slice.
      const hits = queryIndex(index, "song", 2, scope, {
        field: "name",
        dir: "asc",
      });
      expect(hits.map((h) => h.id)).toEqual([
        "fold", // song folder (folder first)
        "f3", // song a.mp3
      ]);
    });

    it("S6. stable sort: equal keys keep byScore relative order", () => {
      // Two identical names, ONE root: the ROOT itself ("sort-root") also
      // matches "same size"? No — it matches "song" only. The tie query here
      // needs both files to match AND to be inside rootIds: both have
      // parentId=ROOT... which is not itself indexed in this small fixture,
      // so rootIds=[ROOT] resolves to an empty membership (fail closed).
      // Include the root doc so membership resolves.
      const index = buildIndex([
        makeFile(ROOT, "sort root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        makeFile("tie-b", "same size.mp3", { parentId: ROOT, size: 100 }),
        makeFile("tie-a", "same size.mp3", { parentId: ROOT, size: 100 }),
      ]);
      const hits = queryIndex(
        index,
        "same size",
        10,
        {
          mode: "global",
          rootIds: [ROOT],
        },
        {
          field: "size",
          dir: "asc",
        },
      );
      expect(hits.map((h) => h.id)).toEqual(["tie-b", "tie-a"]);
      const hitsName = queryIndex(
        index,
        "same size",
        10,
        {
          mode: "global",
          rootIds: [ROOT],
        },
        {
          field: "name",
          dir: "desc",
        },
      );
      // Equal names keep the same relative (byScore) order in both dirs.
      expect(hitsName.map((h) => h.id)).toEqual(["tie-b", "tie-a"]);
    });

    it("S7. relevance = folders-first STABLE partition (MiniSearch order kept within each group)", () => {
      const index = buildIndex([
        makeFile(ROOT, "Sort Root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        // Folder matched only by a long, low-scoring name.
        makeFile("fold-low", "alpha beta gamma delta folder", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: ROOT,
        }),
        makeFile("file-high", "alpha.mp3", { parentId: ROOT }),
        makeFile("file-mid", "alpha beta.mp3", { parentId: ROOT }),
      ]);
      const all = queryIndex(index, "alpha", 20, scope);
      // Raw MiniSearch order == byScore desc.
      const rawOrder = [...all]
        .sort((a, b) => b.score - a.score)
        .map((h) => h.id);
      const expected = [
        ...rawOrder.filter((id) => id === "fold-low"),
        ...rawOrder.filter((id) => id !== "fold-low"),
      ];
      expect(all.map((h) => h.id)).toEqual(expected);
      // The folder really is the LOWEST-scoring hit, so leading proves the
      // partition (not the score order).
      expect(rawOrder[0]).not.toBe("fold-low");
      // Explicit relevance spec === default ordering.
      const explicit = queryIndex(index, "alpha", 20, scope, {
        field: "relevance",
        dir: "asc",
      });
      expect(explicit.map((h) => h.id)).toEqual(all.map((h) => h.id));
      // Within each group the raw relevance order holds.
      for (const group of [true, false]) {
        const ids = all.filter((h) => h.isFolder === group).map((h) => h.id);
        expect(ids).toEqual(rawOrder.filter((id) => ids.includes(id)));
      }
    });

    it("S8. relevance partition is stable for equal scores and multi-folder sets", () => {
      const index = buildIndex([
        makeFile(ROOT, "Sort Root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        makeFile("fld-1", "song one", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: ROOT,
        }),
        makeFile("fld-2", "song two", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: ROOT,
        }),
        makeFile("file-1", "song one.mp3", { parentId: ROOT }),
        makeFile("file-2", "song two.mp3", { parentId: ROOT }),
      ]);
      const hits = queryIndex(index, "song", 20, scope);
      const groups = hits.map((h) => (h.isFolder ? "f" : "d"));
      // All folders, then all files — never interleaved.
      expect(groups).toEqual(["f", "f", "d", "d"]);
      const rawOrder = [...hits].sort((a, b) => b.score - a.score);
      const expected = [
        ...rawOrder.filter((h) => h.isFolder),
        ...rawOrder.filter((h) => !h.isFolder),
      ].map((h) => h.id);
      expect(hits.map((h) => h.id)).toEqual(expected);
      // Files keep byScore order inside their group.
      const fileScores = hits.filter((h) => !h.isFolder).map((h) => h.score);
      expect(fileScores).toEqual([...fileScores].sort((a, b) => b - a));
    });

    it("S9. name sort is NATURAL (numeric) and case/diacritic-insensitive", () => {
      const numeric = buildIndex([
        makeFile(ROOT, "Sort Root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        makeFile("t10", "Track 10.mp3", { parentId: ROOT }),
        makeFile("t2", "Track 2.mp3", { parentId: ROOT }),
        makeFile("t02", "track 02.mp3", { parentId: ROOT }),
        makeFile("fold", "Track folder", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: ROOT,
        }),
      ]);
      const byName = (
        index: ReturnType<typeof buildSearchIndex>,
        q: string,
        dir: "asc" | "desc",
      ): SearchHit[] => queryIndex(index, q, 20, scope, { field: "name", dir });

      // Folders first in BOTH directions.
      expect(byName(numeric, "track", "asc")[0]?.isFolder).toBe(true);
      expect(byName(numeric, "track", "desc")[0]?.isFolder).toBe(true);
      // Natural numeric order: "Track 2" before "Track 10" (a plain
      // localeCompare puts "Track 10" first because "1" < "2").
      const asc = byName(numeric, "track", "asc").map((h) => h.name);
      expect(asc.indexOf("Track 2.mp3")).toBeLessThan(
        asc.indexOf("Track 10.mp3"),
      );
      const desc = byName(numeric, "track", "desc").map((h) => h.name);
      expect(desc.indexOf("Track 10.mp3")).toBeLessThan(
        desc.indexOf("Track 2.mp3"),
      );
      // Case-insensitive: "track 02" ties with "Track 2" numerically.
      expect(asc.indexOf("track 02.mp3")).toBe(asc.indexOf("Track 2.mp3") + 1);

      // Diacritics compared base-sensitively: the two spellings tie, so the
      // pair stays adjacent and its relative order is stable in both dirs.
      const diacritics = buildIndex([
        makeFile(ROOT, "Sort Root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        makeFile("accented", "Đổi thay.mp3", { parentId: ROOT }),
        makeFile("plain", "Doi thay.mp3", { parentId: ROOT }),
      ]);
      const ascPair = byName(diacritics, "thay", "asc").map((h) => h.name);
      const descPair = byName(diacritics, "thay", "desc").map((h) => h.name);
      expect(ascPair).toHaveLength(2);
      expect(descPair).toHaveLength(2);
      // Base sensitivity means they compare equal -> the stable sort keeps
      // one consistent relative order instead of flipping on direction.
      expect(descPair).toEqual(ascPair);
      // Extension stays significant and the comparison is the SHARED collator
      // over the raw filename (same contract as the folder listing).
      const ext = buildIndex([
        makeFile(ROOT, "Sort Root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        makeFile("plain-ext", "song.mp3", { parentId: ROOT }),
        makeFile("suffixed", "song a.mp3", { parentId: ROOT }),
        makeFile("numbered", "song 2.mp3", { parentId: ROOT }),
      ]);
      const extAsc = byName(ext, "song", "asc").map((h) => h.name);
      expect(extAsc).toEqual(
        ["song.mp3", "song a.mp3", "song 2.mp3"].sort(compareNatural),
      );
      expect(extAsc).toEqual(
        byName(ext, "song", "desc")
          .map((h) => h.name)
          .reverse(),
      );
    });

    it("S10. size sort: NaN / ±Infinity / negative are INVALID -> bottom in BOTH directions", () => {
      const index = buildIndex([
        makeFile(ROOT, "Sort Root", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "grandroot",
        }),
        makeFile("zero", "size zero.mp3", { parentId: ROOT, size: 0 }),
        makeFile("pos", "size pos.mp3", { parentId: ROOT, size: 100 }),
        makeFile("missing", "size missing.mp3", { parentId: ROOT }),
        makeFile("nan", "size nan.mp3", { parentId: ROOT, size: NaN }),
        makeFile("inf", "size inf.mp3", {
          parentId: ROOT,
          size: Number.POSITIVE_INFINITY,
        }),
        makeFile("ninf", "size ninf.mp3", {
          parentId: ROOT,
          size: Number.NEGATIVE_INFINITY,
        }),
        makeFile("neg", "size neg.mp3", { parentId: ROOT, size: -5 }),
      ]);
      const ids = (dir: "asc" | "desc"): string[] =>
        queryIndex(index, "size", 20, scope, { field: "size", dir })
          .filter((h) => !h.isFolder)
          .map((h) => h.id);
      const valid = ["zero", "pos"];
      const invalid = ["missing", "nan", "inf", "ninf", "neg"];

      const asc = ids("asc");
      expect(asc.slice(0, 2)).toEqual(valid); // 0 then 100
      expect(asc.slice(2).sort()).toEqual([...invalid].sort());
      const desc = ids("desc");
      expect(desc.slice(0, 2)).toEqual(["pos", "zero"]);
      expect(desc.slice(2).sort()).toEqual([...invalid].sort());
      // Relative order among invalid rows is stable across both directions.
      expect(desc.slice(2)).toEqual(asc.slice(2));
      // Zero counts as VALID and sorts below any positive size.
      expect(asc[0]).toBe("zero");
    });
  });
});
