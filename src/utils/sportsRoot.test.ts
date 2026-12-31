// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildSportsRootFolder,
  isSportsItem,
  isSportsRoot,
  isSportsSyntheticId,
  isSportsTrack,
  parseSportsMatchFolderId,
  parseSportsSourceId,
  SPORTS_CAPABILITIES,
  SPORTS_ROOT_ID,
  SPORTS_ROOT_NAME,
  SPORTS_ROOT_SOURCE,
  sportsMatchFolderId,
  sportsSourceId,
} from "./sportsRoot";
import {
  hhpandaGateFallbackTarget,
  isHhpandaItem,
  isHhpandaSyntheticId,
  isHhpandaTrack,
  sanitizeHhpandaHistory,
  stripHhpandaRoots,
  withHhpandaRoot,
} from "./hhpandaRoot";
import { isRootAllowedByHhpandaGate, setHhpandaGateEnabled } from "./hhpandaGate";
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

describe("sports virtual root helpers", () => {
  it("builds a read-only synthetic root with the shared gate source", () => {
    const root = buildSportsRootFolder();
    expect(root).toEqual({
      id: SPORTS_ROOT_ID,
      name: SPORTS_ROOT_NAME,
      source: SPORTS_ROOT_SOURCE,
      capabilities: { ...SPORTS_CAPABILITIES },
    });
    expect(root.source).toBe("sports");
    expect(root.capabilities).toEqual({
      canDownload: false,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
    expect(isSportsRoot(root)).toBe(true);
    expect(isSportsRoot(GOOGLE_ROOT)).toBe(false);
  });

  it("round-trips synthetic match and source ids safely", () => {
    expect(sportsMatchFolderId("0123456789abcdef")).toBe(
      "sports-match:0123456789abcdef",
    );
    expect(parseSportsMatchFolderId("sports-match:0123456789abcdef")).toBe(
      "0123456789abcdef",
    );
    expect(parseSportsMatchFolderId("sports-match:bad/id")).toBeNull();
    expect(parseSportsMatchFolderId("sports-match:")).toBeNull();
    expect(parseSportsMatchFolderId("sports")).toBeNull();

    const sourceId = sportsSourceId(
      "0123456789abcdef",
      "0123456789abcdef:footybite:ab12cd34",
    );
    expect(sourceId).toBe(
      "sports-src:0123456789abcdef:0123456789abcdef:footybite:ab12cd34",
    );
    expect(parseSportsSourceId(sourceId)).toEqual({
      matchId: "0123456789abcdef",
      sourceId: "0123456789abcdef:footybite:ab12cd34",
    });
    expect(parseSportsSourceId("sports-src:match-only")).toBeNull();
    expect(parseSportsSourceId("sports-src::src")).toBeNull();
    expect(parseSportsSourceId("sports-src:abc:")).toBeNull();
  });

  it("recognizes every sports synthetic id and rejects foreign ids", () => {
    expect(isSportsSyntheticId("sports")).toBe(true);
    expect(isSportsSyntheticId("sports-match:abc123")).toBe(true);
    expect(isSportsSyntheticId("sports-src:abc123:abc123:footybite:ff")).toBe(
      true,
    );
    expect(isSportsSyntheticId("sports-other")).toBe(false);
    expect(isSportsSyntheticId("hhpanda")).toBe(false);
    expect(isSportsSyntheticId("telegram--1001")).toBe(false);
    expect(isSportsSyntheticId("drive_123")).toBe(false);
    expect(isSportsSyntheticId("")).toBe(false);
  });

  it("is included in the shared hhpanda synthetic/track/item guards", () => {
    expect(isHhpandaSyntheticId("sports")).toBe(true);
    expect(isHhpandaSyntheticId("sports-match:abc")).toBe(true);
    expect(isHhpandaSyntheticId("sports-src:abc:abc:footybite:ff")).toBe(true);
    expect(isHhpandaTrack({ id: "sports", source: "sports" })).toBe(true);
    expect(isHhpandaTrack({ id: "sports-match:abc" })).toBe(true);
    expect(isHhpandaItem({ id: "sports", sourceKind: "sports" })).toBe(true);
    expect(
      isHhpandaItem({ id: "x", trackInfo: { id: "sports-src:a:b", source: "sports" } }),
    ).toBe(true);
    expect(isSportsTrack({ id: "sports", source: "sports" })).toBe(true);
    expect(isSportsItem({ id: "sports-match:abc", sourceKind: "sports" })).toBe(
      true,
    );
  });

  it("strips and appends the sports root with the shared gate", () => {
    const stored: RootFolder[] = [
      GOOGLE_ROOT,
      { id: "sports", name: "stale", source: "sports" },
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
    expect(once[3]?.name).toBe(SPORTS_ROOT_NAME);
    expect(withHhpandaRoot(once, true)).toEqual(once);
    expect(withHhpandaRoot([], true).map((root) => root.id)).toEqual([
      "hhpanda",
      "sieutamphim",
      "sports",
      "source3",
    ]);
  });

  it("keeps the shared gate guard in sync for the sports root", () => {
    setHhpandaGateEnabled(false);
    expect(isRootAllowedByHhpandaGate({ source: "sports" })).toBe(false);
    expect(isRootAllowedByHhpandaGate({ source: "google" })).toBe(true);
    setHhpandaGateEnabled(true);
    expect(isRootAllowedByHhpandaGate({ source: "sports" })).toBe(true);
  });

  it("sanitizes sports synthetic history entries and computes fallback targets", () => {
    const history = [
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: "sports", name: SPORTS_ROOT_NAME },
      { id: "sports-match:abc", name: "A vs B" },
      GOOGLE_ROOT,
    ];
    expect(sanitizeHhpandaHistory(history)).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      GOOGLE_ROOT,
    ]);
    expect(
      hhpandaGateFallbackTarget([
        GOOGLE_ROOT,
        { id: "sports", name: SPORTS_ROOT_NAME, source: "sports" },
      ]),
    ).toEqual({
      folderId: "root-A",
      folderName: "Root A",
      appRootFolder: "root-A",
    });
    expect(
      hhpandaGateFallbackTarget([
        { id: "sports", name: SPORTS_ROOT_NAME, source: "sports" },
      ]),
    ).toEqual({
      folderId: ROOT_FOLDER_ID,
      folderName: MY_DRIVE_TAB,
      appRootFolder: null,
    });
  });
});
