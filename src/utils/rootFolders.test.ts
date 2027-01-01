import { describe, expect, it } from "vitest";
import {
  MAX_ROOT_FOLDERS,
  parseRootFolders,
  rootSource,
  rootSourceCategory,
  rootsSignature,
  type RootFolder,
} from "./rootFolders";

describe("parseRootFolders — valid input", () => {
  it("accepts a single root and normalizes id/name", () => {
    expect(parseRootFolders([{ id: " a ", name: " Music " }])).toEqual([
      { id: "a", name: "Music" },
    ]);
  });

  it("accepts two roots and preserves order (primary = index 0)", () => {
    const parsed = parseRootFolders([
      { id: "a", name: "First" },
      { id: "b", name: "Second" },
    ]);
    expect(parsed).toEqual([
      { id: "a", name: "First" },
      { id: "b", name: "Second" },
    ]);
    expect(parsed?.[0]?.id).toBe("a");
  });

  it("accepts exactly MAX_ROOT_FOLDERS roots, order preserved", () => {
    const input = Array.from({ length: MAX_ROOT_FOLDERS }, (_, i) => ({
      id: `id-${String(i)}`,
      name: `Root ${String(i)}`,
    }));
    expect(parseRootFolders(input)).toEqual(input);
  });

  it("pins the cap at 20: accepts 20 roots and rejects 21", () => {
    expect(MAX_ROOT_FOLDERS).toBe(20);
    const make = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `id-${String(i)}`,
        name: `Root ${String(i)}`,
      }));
    expect(parseRootFolders(make(20))).toEqual(make(20));
    expect(parseRootFolders(make(21))).toBeNull();
  });

  it("strips extra properties, keeping only {id, name}", () => {
    const parsed = parseRootFolders([{ id: "a", name: "A", size: 1 }]);
    expect(parsed).toEqual([{ id: "a", name: "A" }]);
    expect(Object.keys(parsed?.[0] ?? {})).toEqual(["id", "name"]);
  });

  it("preserves valid source, resourceKey and boolean capabilities", () => {
    const parsed = parseRootFolders([
      { id: "g1", name: "Google" },
      {
        id: "s1",
        name: "Shared",
        source: "shared",
        resourceKey: " rk-1 ",
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: true,
          canDelete: false,
        },
      },
      { id: "t1", name: "Telegram", source: "telegram" },
      { id: "g2", name: "Explicit Google", source: "google" },
    ]);
    expect(parsed).toEqual([
      { id: "g1", name: "Google" },
      {
        id: "s1",
        name: "Shared",
        source: "shared",
        resourceKey: "rk-1",
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: true,
          canDelete: false,
        },
      },
      { id: "t1", name: "Telegram", source: "telegram" },
      { id: "g2", name: "Explicit Google", source: "google" },
    ]);
  });

  it("drops invalid optional values safely instead of rejecting the root", () => {
    const parsed = parseRootFolders([
      {
        id: "bad",
        name: "Bad",
        source: "dropbox",
        resourceKey: "   ",
        capabilities: { canDownload: "yes", canEdit: true, extra: true },
      },
      {
        id: "not-object",
        name: "Caps",
        resourceKey: 42,
        capabilities: "not-an-object",
      },
    ]);
    expect(parsed).toEqual([
      { id: "bad", name: "Bad", capabilities: { canEdit: true } },
      { id: "not-object", name: "Caps" },
    ]);
  });

  it("does not mutate the input array or its objects", () => {
    const input = [{ id: " a ", name: " A " }];
    parseRootFolders(input);
    expect(input).toEqual([{ id: " a ", name: " A " }]);
  });

  it("preserves a trimmed telegramPeerId through a parse roundtrip", () => {
    const telegram = {
      id: "tg-1",
      name: "My alias",
      source: "telegram",
      telegramPeerId: " -1001234567890 ",
    };
    const parsed = parseRootFolders([telegram]);
    expect(parsed).toEqual([
      {
        id: "tg-1",
        name: "My alias",
        source: "telegram",
        telegramPeerId: "-1001234567890",
      },
    ]);
    // Serialization roundtrip (localStorage / remote JSON) stays stable.
    expect(parseRootFolders(JSON.parse(JSON.stringify(parsed)))).toEqual(
      parsed,
    );
  });

  it("preserves a boolean telegramForum marker and drops non-boolean values", () => {
    const parsed = parseRootFolders([
      {
        id: "tg-forum",
        name: "Forum",
        source: "telegram",
        telegramPeerId: "-1001",
        telegramForum: true,
      },
      {
        id: "tg-channel",
        name: "Channel",
        source: "telegram",
        telegramForum: false,
      },
      {
        id: "tg-bad",
        name: "Bad flag",
        source: "telegram",
        telegramForum: "yes",
      },
    ]);
    expect(parsed).toEqual([
      {
        id: "tg-forum",
        name: "Forum",
        source: "telegram",
        telegramPeerId: "-1001",
        telegramForum: true,
      },
      {
        id: "tg-channel",
        name: "Channel",
        source: "telegram",
        telegramForum: false,
      },
      { id: "tg-bad", name: "Bad flag", source: "telegram" },
    ]);
  });

  it("drops invalid telegramPeerId values without rejecting the root", () => {
    expect(
      parseRootFolders([
        { id: "a", name: "A", source: "telegram", telegramPeerId: "   " },
        { id: "b", name: "B", source: "telegram", telegramPeerId: 123 },
        { id: "c", name: "C", source: "telegram", telegramPeerId: null },
        { id: "d", name: "D", source: "telegram", telegramPeerId: ["x"] },
      ]),
    ).toEqual([
      { id: "a", name: "A", source: "telegram" },
      { id: "b", name: "B", source: "telegram" },
      { id: "c", name: "C", source: "telegram" },
      { id: "d", name: "D", source: "telegram" },
    ]);
  });
});

describe("rootSource", () => {
  it("treats a missing source as google and returns configured sources verbatim", () => {
    expect(rootSource({ id: "a", name: "A" })).toBe("google");
    expect(rootSource({ id: "a", name: "A", source: "google" })).toBe("google");
    expect(rootSource({ id: "a", name: "A", source: "shared" })).toBe("shared");
    expect(rootSource({ id: "a", name: "A", source: "telegram" })).toBe(
      "telegram",
    );
  });
});

describe("rootSourceCategory", () => {
  it.each([
    ["google", "google"],
    ["telegram", "telegram"],
    ["shared", "google"],
    ["hhpanda", "link"],
    ["sieutamphim", "link"],
    ["source3", "link"],
    ["sports", "sports"],
  ] as const)("maps %s to %s", (source, category) => {
    expect(rootSourceCategory(source)).toBe(category);
  });
});

describe("parseRootFolders — invalid input returns null", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "not-an-array"],
    ["a plain object", { id: "a", name: "A" }],
    ["an empty array", []],
  ])("rejects %s", (_label, value) => {
    expect(parseRootFolders(value)).toBeNull();
  });

  it("rejects more than MAX_ROOT_FOLDERS roots", () => {
    const input = Array.from({ length: MAX_ROOT_FOLDERS + 1 }, (_, i) => ({
      id: `id-${String(i)}`,
      name: `Root ${String(i)}`,
    }));
    expect(parseRootFolders(input)).toBeNull();
  });

  it.each([
    ["a null element", [null]],
    ["a string element", ["a"]],
    ["an element missing id", [{ name: "A" }]],
    ["an element missing name", [{ id: "a" }]],
    ["an empty id", [{ id: "", name: "A" }]],
    ["a whitespace-only id", [{ id: "   ", name: "A" }]],
    ["a non-string id", [{ id: 1, name: "A" }]],
    ["an empty name", [{ id: "a", name: "" }]],
    ["a whitespace-only name", [{ id: "a", name: "   " }]],
    ["a non-string name", [{ id: "a", name: 1 }]],
  ])("rejects %s", (_label, value) => {
    expect(parseRootFolders(value)).toBeNull();
  });

  it("rejects duplicate ids", () => {
    expect(
      parseRootFolders([
        { id: "a", name: "A" },
        { id: "a", name: "B" },
      ]),
    ).toBeNull();
  });

  it("rejects duplicate ids after trimming", () => {
    expect(
      parseRootFolders([
        { id: " a ", name: "A" },
        { id: "a", name: "B" },
      ]),
    ).toBeNull();
  });
});

describe("rootsSignature", () => {
  const roots = (ids: string[], names?: string[]): RootFolder[] =>
    ids.map((id, i) => ({ id, name: names?.[i] ?? id.toUpperCase() }));

  it("is stable for the same ids in the same order", () => {
    expect(rootsSignature(roots(["a", "b"]))).toBe(
      rootsSignature(roots(["a", "b"])),
    );
  });

  it("changes when the order changes", () => {
    expect(rootsSignature(roots(["a", "b"]))).not.toBe(
      rootsSignature(roots(["b", "a"])),
    );
  });

  it("changes when an id is added or removed", () => {
    expect(rootsSignature(roots(["a"]))).not.toBe(
      rootsSignature(roots(["a", "b"])),
    );
  });

  it("does not change when only a name changes", () => {
    expect(rootsSignature(roots(["a", "b"], ["One", "Two"]))).toBe(
      rootsSignature(roots(["a", "b"], ["Uno", "Dos"])),
    );
  });

  it("treats legacy missing source and explicit google as the same identity", () => {
    expect(rootsSignature([{ id: "a", name: "A" }])).toBe(
      rootsSignature([{ id: "a", name: "A", source: "google" }]),
    );
  });

  it("changes when source or resourceKey changes, but not when capabilities change", () => {
    const google: RootFolder = { id: "a", name: "A" };
    const shared: RootFolder = { id: "a", name: "A", source: "shared" };
    const sharedKey: RootFolder = {
      id: "a",
      name: "A",
      source: "shared",
      resourceKey: "rk-1",
    };
    const telegram: RootFolder = {
      id: "a",
      name: "A",
      source: "telegram",
      capabilities: { canDownload: true },
    };
    expect(rootsSignature([google])).not.toBe(rootsSignature([shared]));
    expect(rootsSignature([shared])).not.toBe(rootsSignature([sharedKey]));
    expect(rootsSignature([sharedKey])).toBe(
      rootsSignature([{ ...sharedKey, capabilities: { canEdit: true } }]),
    );
    expect(rootsSignature([shared])).not.toBe(rootsSignature([telegram]));
  });

  it("includes telegramPeerId in identity but not the alias name", () => {
    const base: RootFolder = {
      id: "tg-1",
      name: "Music",
      source: "telegram",
      telegramPeerId: "-1001",
    };
    expect(rootsSignature([{ ...base, name: "Renamed" }])).toBe(
      rootsSignature([base]),
    );
    expect(rootsSignature([{ ...base, telegramPeerId: "-1002" }])).not.toBe(
      rootsSignature([base]),
    );
    expect(
      rootsSignature([{ id: base.id, name: base.name, source: "telegram" }]),
    ).not.toBe(rootsSignature([base]));
  });
});
