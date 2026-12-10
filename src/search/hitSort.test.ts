import { describe, it, expect, vi } from "vitest";
import {
  isFiniteDateString,
  sortByFields,
  validSize,
  type SearchSortSpec,
  type SortableHitFields,
} from "./hitSort";

// Characterization + contract tests for the shared hit sorter (B3). The
// ordering rules are exactly the ones the search engine had inline; these
// cases pin them so the engine (worker results) and the upcoming main-thread
// Drive results can never drift apart.

interface TestHit extends SortableHitFields {
  id: string;
}

function makeHit(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    size?: number;
    modifiedTime?: string;
  } = {},
): TestHit {
  // exactOptionalPropertyTypes: only write optional fields when defined.
  const hit: TestHit = { id, name, isFolder: opts.isFolder ?? false };
  if (opts.size !== undefined) hit.size = opts.size;
  if (opts.modifiedTime !== undefined) hit.modifiedTime = opts.modifiedTime;
  return hit;
}

function idsOf(items: readonly TestHit[]): string[] {
  return items.map((item) => item.id);
}

function sortedIds(items: readonly TestHit[], sort: SearchSortSpec): string[] {
  return idsOf(sortByFields(items, (item) => item, sort));
}

describe("sortByFields", () => {
  describe("relevance", () => {
    it("partitions folders first and keeps the incoming order inside each group", () => {
      const items = [
        makeHit("file-a", "a.mp3"),
        makeHit("folder-1", "One", { isFolder: true }),
        makeHit("file-b", "b.mp3"),
        makeHit("folder-2", "Two", { isFolder: true }),
        makeHit("file-c", "c.mp3"),
      ];
      expect(sortedIds(items, { field: "relevance", dir: "desc" })).toEqual([
        "folder-1",
        "folder-2",
        "file-a",
        "file-b",
        "file-c",
      ]);
      // `dir` is irrelevant: relevance is a partition, never a re-sort.
      expect(sortedIds(items, { field: "relevance", dir: "asc" })).toEqual([
        "folder-1",
        "folder-2",
        "file-a",
        "file-b",
        "file-c",
      ]);
    });

    it("does not mutate the input array", () => {
      const items = [
        makeHit("file-a", "a.mp3"),
        makeHit("folder-1", "One", { isFolder: true }),
      ];
      const before = idsOf(items);
      const out = sortByFields(items, (item) => item, {
        field: "relevance",
        dir: "desc",
      });
      expect(idsOf(items)).toEqual(before);
      expect(out).not.toBe(items);
      expect(idsOf(out)).toEqual(["folder-1", "file-a"]);
    });

    it("handles empty, all-files and all-folders inputs", () => {
      expect(sortedIds([], { field: "relevance", dir: "desc" })).toEqual([]);
      expect(
        sortedIds([makeHit("f1", "one.mp3"), makeHit("f2", "two.mp3")], {
          field: "relevance",
          dir: "desc",
        }),
      ).toEqual(["f1", "f2"]);
      expect(
        sortedIds(
          [
            makeHit("d1", "One", { isFolder: true }),
            makeHit("d2", "Two", { isFolder: true }),
          ],
          { field: "relevance", dir: "desc" },
        ),
      ).toEqual(["d1", "d2"]);
    });
  });

  describe("name", () => {
    it("uses natural order (Track 2 before Track 10) in both directions", () => {
      const items = [
        makeHit("t10", "Track 10.mp3"),
        makeHit("t2", "Track 2.mp3"),
        makeHit("t1", "Track 1.mp3"),
      ];
      expect(sortedIds(items, { field: "name", dir: "asc" })).toEqual([
        "t1",
        "t2",
        "t10",
      ]);
      expect(sortedIds(items, { field: "name", dir: "desc" })).toEqual([
        "t10",
        "t2",
        "t1",
      ]);
    });

    it("compares case/diacritic-insensitively (a base-sensitivity tie stays stable)", () => {
      const items = [
        makeHit("accented", "Đổi thay.mp3"),
        makeHit("plain", "Doi thay.mp3"),
      ];
      const asc = sortedIds(items, { field: "name", dir: "asc" });
      const desc = sortedIds(items, { field: "name", dir: "desc" });
      // Equal keys: the stable sort keeps the incoming order, so neither
      // direction flips the pair.
      expect(asc).toEqual(["accented", "plain"]);
      expect(desc).toEqual(asc);
    });

    it("does not mutate the input array", () => {
      const items = [makeHit("b", "b.mp3"), makeHit("a", "a.mp3")];
      const before = idsOf(items);
      const out = sortByFields(items, (item) => item, {
        field: "name",
        dir: "asc",
      });
      expect(idsOf(items)).toEqual(before);
      expect(out).not.toBe(items);
      expect(idsOf(out)).toEqual(["a", "b"]);
    });
  });

  describe("modifiedTime", () => {
    it("pins invalid/missing dates to the bottom in BOTH directions", () => {
      const items = [
        makeHit("newest", "newest.mp3", {
          modifiedTime: "2024-03-01T00:00:00.000Z",
        }),
        makeHit("bad-1", "bad-1.mp3", { modifiedTime: "not-a-date" }),
        makeHit("oldest", "oldest.mp3", {
          modifiedTime: "2023-06-01T00:00:00.000Z",
        }),
        makeHit("missing", "missing.mp3"),
        makeHit("bad-2", "bad-2.mp3", { modifiedTime: "" }),
        makeHit("middle", "middle.mp3", {
          modifiedTime: "2024-01-01T00:00:00.000Z",
        }),
      ];
      expect(sortedIds(items, { field: "modifiedTime", dir: "asc" })).toEqual([
        "oldest",
        "middle",
        "newest",
        "bad-1",
        "missing",
        "bad-2",
      ]);
      expect(sortedIds(items, { field: "modifiedTime", dir: "desc" })).toEqual([
        "newest",
        "middle",
        "oldest",
        "bad-1",
        "missing",
        "bad-2",
      ]);
    });

    it("two invalid dates compare equal (0): their relative order never flips", () => {
      const items = [
        makeHit("bad-a", "a.mp3", { modifiedTime: "nope" }),
        makeHit("bad-b", "b.mp3"),
        makeHit("bad-c", "c.mp3", { modifiedTime: "also-nope" }),
      ];
      expect(sortedIds(items, { field: "modifiedTime", dir: "asc" })).toEqual([
        "bad-a",
        "bad-b",
        "bad-c",
      ]);
      expect(sortedIds(items, { field: "modifiedTime", dir: "desc" })).toEqual([
        "bad-a",
        "bad-b",
        "bad-c",
      ]);
    });
  });

  describe("size", () => {
    it("treats 0 as valid and pins negative/NaN/±Infinity/missing to the bottom in BOTH directions", () => {
      const items = [
        makeHit("pos", "pos.mp3", { size: 100 }),
        makeHit("zero", "zero.mp3", { size: 0 }),
        makeHit("neg", "neg.mp3", { size: -5 }),
        makeHit("nan", "nan.mp3", { size: Number.NaN }),
        makeHit("inf", "inf.mp3", { size: Number.POSITIVE_INFINITY }),
        makeHit("missing", "missing.mp3"),
        makeHit("ninf", "ninf.mp3", { size: Number.NEGATIVE_INFINITY }),
      ];
      // Valid values order by direction; invalid rows pin last in their
      // incoming (stable) order.
      expect(sortedIds(items, { field: "size", dir: "asc" })).toEqual([
        "zero",
        "pos",
        "neg",
        "nan",
        "inf",
        "missing",
        "ninf",
      ]);
      expect(sortedIds(items, { field: "size", dir: "desc" })).toEqual([
        "pos",
        "zero",
        "neg",
        "nan",
        "inf",
        "missing",
        "ninf",
      ]);
    });

    it("two valid sizes compare by direction only", () => {
      const items = [
        makeHit("big", "big.mp3", { size: 900 }),
        makeHit("small", "small.mp3", { size: 10 }),
      ];
      expect(sortedIds(items, { field: "size", dir: "asc" })).toEqual([
        "small",
        "big",
      ]);
      expect(sortedIds(items, { field: "size", dir: "desc" })).toEqual([
        "big",
        "small",
      ]);
    });
  });

  it("keeps folders first for EVERY field and direction", () => {
    const items = [
      makeHit("folder-z", "zzz folder", {
        isFolder: true,
        size: 500,
        modifiedTime: "2024-05-01T00:00:00.000Z",
      }),
      makeHit("file-a", "aaa.mp3", {
        size: 1,
        modifiedTime: "2024-01-01T00:00:00.000Z",
      }),
      makeHit("folder-a", "aaa folder", {
        isFolder: true,
        size: 0,
        modifiedTime: "not-a-date",
      }),
      makeHit("file-z", "zzz.mp3"),
    ];
    const fields = ["name", "modifiedTime", "size"] as const;
    const dirs = ["asc", "desc"] as const;
    for (const field of fields) {
      for (const dir of dirs) {
        const ids = sortedIds(items, { field, dir });
        expect(ids.slice(0, 2).sort()).toEqual(["folder-a", "folder-z"]);
        expect(ids.slice(2).sort()).toEqual(["file-a", "file-z"]);
      }
    }
  });

  it("calls fieldsOf exactly ONCE per item, for every sort mode", () => {
    const items = Array.from({ length: 40 }, (_, i) =>
      makeHit(`hit-${String(i)}`, `Hit ${String(i)}.mp3`, { size: i % 7 }),
    );
    const specs: SearchSortSpec[] = [
      { field: "relevance", dir: "desc" },
      { field: "name", dir: "asc" },
      { field: "modifiedTime", dir: "desc" },
      { field: "size", dir: "desc" },
    ];
    for (const sort of specs) {
      const fieldsOf = vi.fn((item: TestHit): SortableHitFields => item);
      sortByFields(items, fieldsOf, sort);
      expect(fieldsOf).toHaveBeenCalledTimes(items.length);
    }
  });

  it("calls fieldsOf zero times for an empty input", () => {
    const fieldsOf = vi.fn((item: TestHit): SortableHitFields => item);
    expect(sortByFields([], fieldsOf, { field: "size", dir: "asc" })).toEqual(
      [],
    );
    expect(fieldsOf).not.toHaveBeenCalled();
  });

  describe("exported value predicates (moved out of the engine)", () => {
    it("isFiniteDateString accepts only parseable date strings", () => {
      expect(isFiniteDateString("2024-01-01T00:00:00.000Z")).toBe(true);
      expect(isFiniteDateString("")).toBe(false);
      expect(isFiniteDateString("not-a-date")).toBe(false);
      expect(isFiniteDateString(undefined)).toBe(false);
      expect(isFiniteDateString(0)).toBe(false);
      expect(isFiniteDateString(null)).toBe(false);
    });

    it("validSize accepts 0 and rejects negatives/NaN/±Infinity/non-numbers", () => {
      expect(validSize(0)).toBe(0);
      expect(validSize(1024)).toBe(1024);
      expect(validSize(-1)).toBeNull();
      expect(validSize(Number.NaN)).toBeNull();
      expect(validSize(Number.POSITIVE_INFINITY)).toBeNull();
      expect(validSize(Number.NEGATIVE_INFINITY)).toBeNull();
      expect(validSize(undefined)).toBeNull();
      expect(validSize("100")).toBeNull();
    });
  });
});
