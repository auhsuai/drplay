import { describe, expect, it } from "vitest";
import {
  groupSearchResults,
  paginateGroupedResults,
} from "./groupSearchResults";

type ResultItem = {
  id: string;
  name: string;
  isFolder: boolean;
  parentId?: string;
};

function folder(id: string, parentId?: string, name = id): ResultItem {
  return {
    id,
    name,
    isFolder: true,
    ...(parentId !== undefined ? { parentId } : {}),
  };
}

function file(id: string, parentId?: string, name = id): ResultItem {
  return {
    id,
    name,
    isFolder: false,
    ...(parentId !== undefined ? { parentId } : {}),
  };
}

function summarize(items: readonly ResultItem[]) {
  return groupSearchResults(items).map((entry) => ({
    id: entry.item.id,
    depth: entry.depth,
    hasParent: entry.hasParent,
    hasChildren: entry.hasChildren,
    isLastChild: entry.isLastChild,
  }));
}

describe("groupSearchResults", () => {
  it("returns an empty list for an empty input", () => {
    expect(groupSearchResults([])).toEqual([]);
    expect(paginateGroupedResults([], 50)).toEqual([]);
  });

  it("keeps top-level group rank unchanged and nests ranked children under their parent", () => {
    const input = [
      folder("other", "missing-root"),
      folder("p1"),
      file("f1"),
      folder("p1-b", "p1"),
      folder("p2"),
      folder("p1-a", "p1"),
    ];

    expect(summarize(input)).toEqual([
      {
        id: "other",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "p1",
        depth: 0,
        hasParent: false,
        hasChildren: true,
        isLastChild: false,
      },
      {
        id: "p1-b",
        depth: 1,
        hasParent: true,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "p1-a",
        depth: 1,
        hasParent: true,
        hasChildren: false,
        isLastChild: true,
      },
      {
        id: "f1",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "p2",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
    ]);
  });

  it("nests multiple levels depth-first without reordering siblings", () => {
    const input = [
      folder("root"),
      file("flat"),
      folder("child", "root"),
      folder("grandchild", "child"),
      folder("sibling", "root"),
    ];

    expect(summarize(input)).toEqual([
      {
        id: "root",
        depth: 0,
        hasParent: false,
        hasChildren: true,
        isLastChild: false,
      },
      {
        id: "child",
        depth: 1,
        hasParent: true,
        hasChildren: true,
        isLastChild: false,
      },
      {
        id: "grandchild",
        depth: 2,
        hasParent: true,
        hasChildren: false,
        isLastChild: true,
      },
      {
        id: "sibling",
        depth: 1,
        hasParent: true,
        hasChildren: false,
        isLastChild: true,
      },
      {
        id: "flat",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
    ]);
  });

  it("anchors a group at the parent's top-level ranking position even when the child ranks earlier", () => {
    const input = [folder("child", "p"), file("flat"), folder("p")];

    expect(summarize(input).map((entry) => [entry.id, entry.depth])).toEqual([
      ["flat", 0],
      ["p", 0],
      ["child", 1],
    ]);
  });

  it("shows orphan children top-level with no indent for missing, blank, self and cyclic parents", () => {
    const input = [
      folder("missing", "absent"),
      folder("blank", ""),
      folder("spaces", "   "),
      folder("self", "self"),
      folder("a", "b"),
      folder("b", "a"),
      folder("after-cycle", "a"),
      file("file-with-parent", "missing"),
    ];

    expect(summarize(input)).toEqual([
      {
        id: "missing",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "blank",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "spaces",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "self",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "a",
        depth: 0,
        hasParent: false,
        hasChildren: true,
        isLastChild: false,
      },
      {
        id: "after-cycle",
        depth: 1,
        hasParent: true,
        hasChildren: false,
        isLastChild: true,
      },
      {
        id: "b",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
      {
        id: "file-with-parent",
        depth: 0,
        hasParent: false,
        hasChildren: false,
        isLastChild: false,
      },
    ]);
  });

  it("never nests files or treats a file as a parent", () => {
    const input = [
      folder("p"),
      file("f", "p"),
      folder("child", "p"),
      folder("not-a-child", "f"),
    ];

    expect(summarize(input).map((entry) => [entry.id, entry.depth])).toEqual([
      ["p", 0],
      ["child", 1],
      ["f", 0],
      ["not-a-child", 0],
    ]);
  });

  it("matches parents by id, not by display name", () => {
    const input = [
      folder("pA", undefined, "Same"),
      folder("cB", "pB"),
      folder("pB", undefined, "Same"),
    ];

    expect(summarize(input).map((entry) => [entry.id, entry.depth])).toEqual([
      ["pA", 0],
      ["pB", 0],
      ["cB", 1],
    ]);
  });

  it("accepts a folder predicate for folder-only item shapes without isFolder", () => {
    const input = [
      { id: "parent", name: "Parent", parentId: "" },
      { id: "child", name: "Child", parentId: "parent" },
    ];
    const entries = groupSearchResults(input, () => true);

    expect(entries.map((entry) => [entry.item.id, entry.depth])).toEqual([
      ["parent", 0],
      ["child", 1],
    ]);
  });

  it("preserves the exact item set and references without mutating the input", () => {
    const parent = folder("p");
    const child = folder("c", "p");
    const flat = file("f");
    const input = [child, flat, parent];
    const snapshot = [...input];
    const entries = groupSearchResults(input);

    expect(input).toEqual(snapshot);
    expect(input).toHaveLength(entries.length);
    expect(new Set(entries.map((entry) => entry.item))).toEqual(new Set(input));
    expect(entries.find((entry) => entry.item.id === "p")?.item).toBe(parent);
    expect(entries.find((entry) => entry.item.id === "c")?.item).toBe(child);
    expect(groupSearchResults(input)).toEqual(entries);
  });
});

describe("paginateGroupedResults", () => {
  it("packs whole parent groups into pages without splitting parent from children", () => {
    const entries = groupSearchResults([
      folder("a"),
      folder("a1", "a"),
      folder("b"),
      folder("c"),
      folder("c1", "c"),
      folder("c2", "c"),
      folder("d"),
    ]);

    const pages = paginateGroupedResults(entries, 4).map((page) =>
      page.map((entry) => entry.item.id),
    );

    expect(pages).toEqual([
      ["a", "a1", "b"],
      ["c", "c1", "c2", "d"],
    ]);
  });

  it("keeps an oversized parent group together on its own page", () => {
    const entries = groupSearchResults([
      folder("big"),
      folder("big-1", "big"),
      folder("big-2", "big"),
      folder("big-3", "big"),
      folder("big-4", "big"),
      folder("next"),
    ]);

    const pages = paginateGroupedResults(entries, 4).map((page) =>
      page.map((entry) => entry.item.id),
    );

    expect(pages).toEqual([
      ["big", "big-1", "big-2", "big-3", "big-4"],
      ["next"],
    ]);
  });

  it("does not split a parent and child at the 50-row page boundary", () => {
    const items = [
      ...Array.from({ length: 49 }, (_, i) => file(`f${String(i)}`)),
      folder("parent"),
      folder("child", "parent"),
    ];
    const entries = groupSearchResults(items);

    const pages = paginateGroupedResults(entries, 50).map((page) =>
      page.map((entry) => entry.item.id),
    );

    expect(pages).toHaveLength(2);
    expect(pages[0]).toHaveLength(49);
    expect(pages[1]).toEqual(["parent", "child"]);
  });

  it("keeps the original fixed page size for flat top-level results", () => {
    const entries = groupSearchResults([
      file("f1"),
      file("f2"),
      file("f3"),
      folder("d1"),
      folder("d2"),
    ]);

    const pages = paginateGroupedResults(entries, 2).map((page) =>
      page.map((entry) => entry.item.id),
    );

    expect(pages).toEqual([["f1", "f2"], ["f3", "d1"], ["d2"]]);
  });
});
