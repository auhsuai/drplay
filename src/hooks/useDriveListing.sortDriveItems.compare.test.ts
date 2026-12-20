// @vitest-environment jsdom
import { COLLATOR, makeItem, noCache } from "./useDriveListingTestUtils";
import { describe, it, expect } from "vitest";
import type { DriveItem } from "../types";
import { sortDriveItems } from "./useDriveListing";



describe("sortDriveItems", () => {
  it("sorts by name using the cached metadata title when present, else the raw title", () => {
    const cache: Record<string, string> = { "id-b": "Alpha" };
    const items = [makeItem("id-a", "Zed.mp3"), makeItem("id-b", "Beta.mp3")];
    const sorted = sortDriveItems(items, "name", COLLATOR, (id) => cache[id]);
    expect(sorted.map((i) => i.id)).toEqual(["id-b", "id-a"]);
  });

  it("sorts by name desc", () => {
    const items = [makeItem("id-a", "Alpha.mp3"), makeItem("id-b", "Zed.mp3")];
    const sorted = sortDriveItems(items, "name desc", COLLATOR, noCache);
    expect(sorted.map((i) => i.id)).toEqual(["id-b", "id-a"]);
  });

  it("sorts by modifiedTime ascending, raw-title tie-break (not cachedTitle)", () => {
    const cache: Record<string, string> = {
      "id-new": "Aaa",
      "id-old": "Zzz",
    };
    const items = [
      makeItem("id-new", "Zed.mp3", {
        modifiedTime: "2025-01-01T00:00:00.000Z",
      }),
      makeItem("id-old", "Alpha.mp3", {
        modifiedTime: "2024-01-01T00:00:00.000Z",
      }),
    ];
    const sorted = sortDriveItems(
      items,
      "modifiedTime",
      COLLATOR,
      (id) => cache[id],
    );
    // oldest first; the equal-time tie-break would also use raw title
    expect(sorted.map((i) => i.id)).toEqual(["id-old", "id-new"]);
  });

  it("sorts by modifiedTime desc", () => {
    const items = [
      makeItem("id-old", "Alpha.mp3", {
        modifiedTime: "2024-01-01T00:00:00.000Z",
      }),
      makeItem("id-new", "Zed.mp3", {
        modifiedTime: "2025-01-01T00:00:00.000Z",
      }),
    ];
    const sorted = sortDriveItems(
      items,
      "modifiedTime desc",
      COLLATOR,
      noCache,
    );
    expect(sorted.map((i) => i.id)).toEqual(["id-new", "id-old"]);
  });

  it("sorts a mixed Drive + Telegram list by modifiedTime asc/desc", () => {
    const items: DriveItem[] = [
      makeItem("drive-old", "Drive Old.mp3", {
        modifiedTime: "2024-01-01T00:00:00.000Z",
      }),
      {
        ...makeItem("-1001:2", "Telegram New", {
          modifiedTime: "2025-01-01T00:00:00.000Z",
        }),
        sourceKind: "telegram",
      },
      {
        ...makeItem("-1001:1", "Telegram Mid", {
          modifiedTime: "2024-06-01T00:00:00.000Z",
        }),
        sourceKind: "telegram",
      },
    ];
    expect(
      sortDriveItems(items, "modifiedTime", COLLATOR, noCache).map((i) => i.id),
    ).toEqual(["drive-old", "-1001:1", "-1001:2"]);
    expect(
      sortDriveItems(items, "modifiedTime desc", COLLATOR, noCache).map(
        (i) => i.id,
      ),
    ).toEqual(["-1001:2", "-1001:1", "drive-old"]);
  });

  it("sorts by size ascending, raw-title tie-break (not cachedTitle)", () => {
    const cache: Record<string, string> = {
      "id-big": "Aaa",
      "id-small": "Zzz",
    };
    const items = [
      makeItem("id-big", "Alpha.mp3", { size: 1000 }),
      makeItem("id-small", "Zed.mp3", { size: 10 }),
    ];
    const sorted = sortDriveItems(items, "size", COLLATOR, (id) => cache[id]);
    expect(sorted.map((i) => i.id)).toEqual(["id-small", "id-big"]);

    // equal sizes -> raw title decides, cachedTitle must NOT leak in
    const tie = sortDriveItems(
      [
        makeItem("id-big", "Zed.mp3", { size: 10 }),
        makeItem("id-small", "Alpha.mp3", { size: 10 }),
      ],
      "size",
      COLLATOR,
      (id) => cache[id],
    );
    expect(tie.map((i) => i.id)).toEqual(["id-small", "id-big"]);
  });

  it("sorts by size desc", () => {
    const items = [
      makeItem("id-small", "Alpha.mp3", { size: 10 }),
      makeItem("id-big", "Zed.mp3", { size: 1000 }),
    ];
    const sorted = sortDriveItems(items, "size desc", COLLATOR, noCache);
    expect(sorted.map((i) => i.id)).toEqual(["id-big", "id-small"]);
  });

  it("falls back to name sort for unknown/default options (name_natural included)", () => {
    const items = [
      makeItem("id-10", "Track10.mp3"),
      makeItem("id-2", "Track2.mp3"),
      makeItem("id-a", "Alpha.mp3"),
    ];
    for (const option of ["name_natural", "bogus-option"]) {
      const sorted = sortDriveItems(items, option, COLLATOR, noCache);
      // numeric collator: Track2 before Track10; Alpha first overall
      expect(sorted.map((i) => i.id)).toEqual(["id-a", "id-2", "id-10"]);
    }
  });

  it("keeps folders before files regardless of sort option", () => {
    const items = [
      makeItem("id-file", "A.mp3"),
      makeItem("id-folder", "Z Folder", { isFolder: true }),
    ];
    const sorted = sortDriveItems(items, "name desc", COLLATOR, noCache);
    expect(sorted.map((i) => i.id)).toEqual(["id-folder", "id-file"]);
  });

  it("does not mutate the input array", () => {
    const items = [makeItem("id-b", "Zed.mp3"), makeItem("id-a", "Alpha.mp3")];
    const snapshot = [...items];
    sortDriveItems(items, "name", COLLATOR, noCache);
    expect(items).toEqual(snapshot);
  });

  describe("pin grouping (pinned folder > folder > pinned file > file)", () => {
    const pinnedSet = (...ids: string[]): ReadonlySet<string> => new Set(ids);

    it("orders pinned folder > folder > pinned file > file regardless of name order", () => {
      const items = [
        makeItem("file-a", "A-file.mp3"),
        makeItem("pinned-file-z", "Z-pinned-file.mp3"),
        makeItem("folder-z", "Z-folder", { isFolder: true }),
        makeItem("pinned-folder-z", "Z-pinned-folder", { isFolder: true }),
      ];
      const sorted = sortDriveItems(
        items,
        "name",
        COLLATOR,
        noCache,
        pinnedSet("pinned-folder-z", "pinned-file-z"),
      );
      expect(sorted.map((i) => i.id)).toEqual([
        "pinned-folder-z",
        "folder-z",
        "pinned-file-z",
        "file-a",
      ]);
    });

    it("never lets a pinned file rise above an unpinned folder", () => {
      const items = [
        makeItem("pinned-file", "A.mp3"),
        makeItem("folder", "Z folder", { isFolder: true }),
      ];
      const sorted = sortDriveItems(
        items,
        "name desc",
        COLLATOR,
        noCache,
        pinnedSet("pinned-file"),
      );
      expect(sorted.map((i) => i.id)).toEqual(["folder", "pinned-file"]);
    });

    it("applies every sortOption inside each pin group", () => {
      const items = [
        makeItem("file-alpha", "Alpha.mp3", {
          size: 10,
          modifiedTime: "2025-01-01T00:00:00.000Z",
        }),
        makeItem("file-zed", "Zed.mp3", {
          size: 1000,
          modifiedTime: "2024-01-01T00:00:00.000Z",
        }),
        makeItem("file-unpinned", "Middle.mp3", {
          size: 500,
          modifiedTime: "2024-06-01T00:00:00.000Z",
        }),
      ];
      const pinnedIds = pinnedSet("file-alpha", "file-zed");
      const cases: Array<{ option: string; expected: string[] }> = [
        {
          option: "name",
          expected: ["file-alpha", "file-zed", "file-unpinned"],
        },
        {
          option: "name desc",
          expected: ["file-zed", "file-alpha", "file-unpinned"],
        },
        {
          option: "modifiedTime",
          expected: ["file-zed", "file-alpha", "file-unpinned"],
        },
        {
          option: "modifiedTime desc",
          expected: ["file-alpha", "file-zed", "file-unpinned"],
        },
        {
          option: "size",
          expected: ["file-alpha", "file-zed", "file-unpinned"],
        },
        {
          option: "size desc",
          expected: ["file-zed", "file-alpha", "file-unpinned"],
        },
      ];
      for (const { option, expected } of cases) {
        const sorted = sortDriveItems(
          items,
          option,
          COLLATOR,
          noCache,
          pinnedIds,
        );
        expect(
          sorted.map((i) => i.id),
          option,
        ).toEqual(expected);
      }
    });

    it("keeps the existing cachedTitle and raw-title tie-break inside a pin group", () => {
      const cache: Record<string, string> = { p1: "Aaa", p2: "Zzz" };
      const items = [
        makeItem("p1", "Zed.mp3", {
          modifiedTime: "2024-01-01T00:00:00.000Z",
          size: 10,
        }),
        makeItem("p2", "Alpha.mp3", {
          modifiedTime: "2024-01-01T00:00:00.000Z",
          size: 10,
        }),
      ];
      const pinnedIds = pinnedSet("p1", "p2");
      const byName = sortDriveItems(
        items,
        "name",
        COLLATOR,
        (id) => cache[id],
        pinnedIds,
      );
      // name uses cachedTitle: p1 "Aaa" before p2 "Zzz".
      expect(byName.map((i) => i.id)).toEqual(["p1", "p2"]);
      const byTime = sortDriveItems(
        items,
        "modifiedTime",
        COLLATOR,
        (id) => cache[id],
        pinnedIds,
      );
      // Equal times fall back to the RAW title ("Alpha" p2 before "Zed" p1).
      expect(byTime.map((i) => i.id)).toEqual(["p2", "p1"]);
    });

    it("does not mutate the input array when pins are provided", () => {
      const items = [
        makeItem("file-a", "Alpha.mp3"),
        makeItem("file-z", "Zeta.mp3"),
      ];
      const snapshot = [...items];
      sortDriveItems(items, "name", COLLATOR, noCache, pinnedSet("file-z"));
      expect(items).toEqual(snapshot);
    });

    it("keeps the old ordering when no pinned ids are passed", () => {
      const items = [
        makeItem("file-a", "Alpha.mp3"),
        makeItem("folder-z", "Zeta", { isFolder: true }),
      ];
      const withoutPins = sortDriveItems(items, "name", COLLATOR, noCache);
      const withEmptySet = sortDriveItems(
        items,
        "name",
        COLLATOR,
        noCache,
        new Set<string>(),
      );
      expect(withEmptySet.map((i) => i.id)).toEqual(
        withoutPins.map((i) => i.id),
      );
      expect(withEmptySet.map((i) => i.id)).toEqual(["folder-z", "file-a"]);
    });

    it("returns an unpinned item to its normal sorted position", () => {
      const items = [
        makeItem("file-a", "Alpha.mp3"),
        makeItem("file-m", "Middle.mp3"),
        makeItem("file-z", "Zeta.mp3"),
      ];
      const whilePinned = sortDriveItems(
        items,
        "name",
        COLLATOR,
        noCache,
        pinnedSet("file-z"),
      );
      expect(whilePinned.map((i) => i.id)).toEqual([
        "file-z",
        "file-a",
        "file-m",
      ]);
      const afterUnpin = sortDriveItems(
        items,
        "name",
        COLLATOR,
        noCache,
        new Set<string>(),
      );
      expect(afterUnpin.map((i) => i.id)).toEqual([
        "file-a",
        "file-m",
        "file-z",
      ]);
    });
  });
});
