// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildHhpandaRootFolder,
  HHPANDA_ROOT_ID,
  HHPANDA_ROOT_NAME,
  hhpandaEpisodeId,
  hhpandaGateFallbackTarget,
  hhpandaShowFolderId,
  isHhpandaItem,
  isHhpandaRoot,
  isHhpandaSyntheticId,
  parseHhpandaEpisodeId,
  parseHhpandaShowFolderId,
  sanitizeHhpandaHistory,
  stripHhpandaRoots,
  withHhpandaRoot,
} from "./hhpandaRoot";
import { HHPANDA_ROOT_SOURCE } from "./hhpandaGate";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "./driveConstants";
import type { RootFolder } from "./rootFolders";

const GOOGLE_ROOT: RootFolder = { id: "root-A", name: "Root A" };

beforeEach(() => {
  localStorage.clear();
});

describe("hhpanda virtual root helpers", () => {
  it("builds the synthetic root with the shared source/id and read-only capabilities", () => {
    const root = buildHhpandaRootFolder();
    expect(root).toEqual({
      id: HHPANDA_ROOT_ID,
      name: HHPANDA_ROOT_NAME,
      source: HHPANDA_ROOT_SOURCE,
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(isHhpandaRoot(root)).toBe(true);
    expect(isHhpandaRoot(GOOGLE_ROOT)).toBe(false);
  });

  it("strips synthetic roots and appends the HHPanda root only while the gate is on", () => {
    const stored: RootFolder[] = [
      GOOGLE_ROOT,
      { id: "hhpanda", name: "stale", source: "hhpanda" },
    ];
    expect(withHhpandaRoot(stored, false)).toEqual([GOOGLE_ROOT]);
    expect(stripHhpandaRoots(stored)).toEqual([GOOGLE_ROOT]);

    const once = withHhpandaRoot(stored, true);
    expect(once.map((root) => root.id)).toEqual([
      "root-A",
      "hhpanda",
      "sieutamphim",
      "sports",
      "source3",
    ]);
    expect(HHPANDA_ROOT_NAME).toBe("HHPanda");
    expect(once[1]?.name).toBe("HHPanda");
    expect(once[2]?.name).toBe("SieuTamPhim");
    expect(once[4]?.name).toBe("Rophim");
    expect(withHhpandaRoot(once, true)).toEqual(once);
    expect(withHhpandaRoot([], true).map((root) => root.id)).toEqual([
      "hhpanda",
      "sieutamphim",
      "sports",
      "source3",
    ]);
  });

  it("round-trips show folder and episode synthetic ids safely with dashes/underscores", () => {
    const showId = hhpandaShowFolderId("tien-nghich_2");
    expect(showId).toBe("hhpanda-show:tien-nghich_2");
    expect(parseHhpandaShowFolderId(showId)).toBe("tien-nghich_2");
    expect(parseHhpandaShowFolderId("hhpanda-show:bad/slug")).toBeNull();
    expect(parseHhpandaShowFolderId("hhpanda-show:")).toBeNull();
    expect(parseHhpandaShowFolderId("hhpanda:tien-nghich:tap-1")).toBeNull();

    for (const ep of ["tap-173", "tap-1-6", "tap-148-5-huyet-lac"]) {
      const id = hhpandaEpisodeId("tien-nghich", ep);
      expect(id).toBe(`hhpanda:tien-nghich:${ep}`);
      expect(parseHhpandaEpisodeId(id)).toEqual({ slug: "tien-nghich", ep });
    }
    expect(parseHhpandaEpisodeId("hhpanda:tien-nghich")).toBeNull();
    expect(parseHhpandaEpisodeId("hhpanda::tap-1")).toBeNull();
    expect(parseHhpandaEpisodeId("hhpanda:a:b:c")).toBeNull();
    expect(parseHhpandaEpisodeId(showId)).toBeNull();
  });

  it("recognizes every synthetic id form and rejects foreign ids", () => {
    expect(isHhpandaSyntheticId("hhpanda")).toBe(true);
    expect(isHhpandaSyntheticId("hhpanda-show:tien-nghich")).toBe(true);
    expect(isHhpandaSyntheticId("hhpanda:tien-nghich:tap-1")).toBe(true);
    expect(isHhpandaSyntheticId("hhpanda-other")).toBe(true);
    expect(isHhpandaSyntheticId("telegram--1001")).toBe(false);
    expect(isHhpandaSyntheticId("drive_123")).toBe(false);
    expect(isHhpandaSyntheticId("")).toBe(false);
  });

  it("computes a safe fallback target when the gate turns off", () => {
    expect(
      hhpandaGateFallbackTarget([
        GOOGLE_ROOT,
        { id: "root-B", name: "Root B" },
      ]),
    ).toEqual({
      folderId: VIRTUAL_ROOT_ID,
      folderName: VIRTUAL_ROOT_NAME,
      appRootFolder: "root-A",
    });
    expect(hhpandaGateFallbackTarget([GOOGLE_ROOT])).toEqual({
      folderId: "root-A",
      folderName: "Root A",
      appRootFolder: "root-A",
    });
    expect(
      hhpandaGateFallbackTarget([
        { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
      ]),
    ).toEqual({
      folderId: ROOT_FOLDER_ID,
      folderName: MY_DRIVE_TAB,
      appRootFolder: null,
    });
  });

  it("sanitizes breadcrumbs and detects hhpanda items", () => {
    const history = [
      { id: VIRTUAL_ROOT_ID, name: "Roots" },
      { id: "hhpanda", name: "HHPanda" },
      { id: "hhpanda-show:tien-nghich", name: "Tiên Nghịch" },
      GOOGLE_ROOT,
    ];
    expect(sanitizeHhpandaHistory(history)).toEqual([
      { id: VIRTUAL_ROOT_ID, name: "Roots" },
      GOOGLE_ROOT,
    ]);
    expect(
      isHhpandaItem({ id: "hhpanda:tien-nghich:tap-1", sourceKind: "hhpanda" }),
    ).toBe(true);
    expect(isHhpandaItem({ id: "hhpanda", sourceKind: "hhpanda" })).toBe(true);
    expect(
      isHhpandaItem({ id: "x", trackInfo: { id: "x", source: "hhpanda" } }),
    ).toBe(true);
    expect(isHhpandaItem({ id: "x", sourceKind: "google" })).toBe(false);
  });
});
