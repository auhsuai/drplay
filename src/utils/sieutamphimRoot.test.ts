// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildStpRootFolder,
  isStpItem,
  isStpRoot,
  isStpSyntheticId,
  isStpTrack,
  parseStpEpisodeId,
  parseStpShowFolderId,
  STP_ROOT_ID,
  STP_ROOT_NAME,
  STP_ROOT_SOURCE,
  stpEpisodeId,
  stpShowFolderId,
} from "./sieutamphimRoot";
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
import type { RootFolder } from "./rootFolders";

const GOOGLE_ROOT: RootFolder = { id: "root-A", name: "Root A" };

beforeEach(() => {
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

describe("sieutamphim virtual root helpers", () => {
  it("builds the synthetic root with shared-gated source and read-only capabilities", () => {
    const root = buildStpRootFolder();
    expect(root).toEqual({
      id: STP_ROOT_ID,
      name: STP_ROOT_NAME,
      source: STP_ROOT_SOURCE,
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(STP_ROOT_ID).toBe("sieutamphim");
    expect(STP_ROOT_NAME).toBe("Video source 2");
    expect(isStpRoot(root)).toBe(true);
    expect(isStpRoot(GOOGLE_ROOT)).toBe(false);
  });

  it("round-trips show folder and episode synthetic ids and rejects junk", () => {
    const showId = stpShowFolderId("7-vien-ngoc-rong_2");
    expect(showId).toBe("stp-show:7-vien-ngoc-rong_2");
    expect(parseStpShowFolderId(showId)).toBe("7-vien-ngoc-rong_2");
    expect(parseStpShowFolderId("stp-show:bad/slug")).toBeNull();
    expect(parseStpShowFolderId("stp-show:")).toBeNull();
    expect(parseStpShowFolderId("stp:a:1")).toBeNull();

    for (const ep of ["1", "10", "full", "tap-1-6"]) {
      const id = stpEpisodeId("7-vien-ngoc-rong", ep);
      expect(id).toBe(`stp:7-vien-ngoc-rong:${ep}`);
      expect(parseStpEpisodeId(id)).toEqual({
        slug: "7-vien-ngoc-rong",
        ep,
      });
    }
    expect(parseStpEpisodeId("stp:slug")).toBeNull();
    expect(parseStpEpisodeId("stp::1")).toBeNull();
    expect(parseStpEpisodeId("stp:a:b:c")).toBeNull();
    expect(parseStpEpisodeId("stp:a:bad/ep")).toBeNull();
    expect(parseStpEpisodeId(showId)).toBeNull();
  });

  it("recognizes every synthetic stp id form and rejects foreign ids", () => {
    expect(isStpSyntheticId("sieutamphim")).toBe(true);
    expect(isStpSyntheticId("stp-show:slug")).toBe(true);
    expect(isStpSyntheticId("stp:slug:1")).toBe(true);
    expect(isStpSyntheticId("hhpanda-show:x")).toBe(false);
    expect(isStpSyntheticId("stp")).toBe(false);
    expect(isStpSyntheticId("stp-other")).toBe(false);
    expect(isStpSyntheticId("drive_123")).toBe(false);
    expect(isStpSyntheticId("")).toBe(false);
  });

  it("detects stp tracks and items", () => {
    expect(
      isStpTrack({ id: "stp:slug:1", source: "sieutamphim" }),
    ).toBe(true);
    expect(isStpTrack({ id: "x", stp: {} })).toBe(true);
    expect(isStpTrack({ id: "stp:slug:1" })).toBe(true);
    expect(isStpTrack({ id: "drive-1", source: "google" })).toBe(false);
    expect(isStpItem({ id: "stp-show:slug", sourceKind: "sieutamphim" })).toBe(
      true,
    );
    expect(isStpItem({ id: "x", trackInfo: { id: "x", source: "sieutamphim" } })).toBe(
      true,
    );
    expect(isStpItem({ id: "stp:slug:1" })).toBe(true);
    expect(isStpItem({ id: "drive-1", sourceKind: "google" })).toBe(false);
  });
});

describe("shared hidden gate for HHPanda + SieuTamPhim", () => {
  it("gates both root sources behind the one existing gate key", () => {
    expect(isRootAllowedByHhpandaGate({ source: "hhpanda" })).toBe(false);
    expect(isRootAllowedByHhpandaGate({ source: "sieutamphim" })).toBe(false);
    expect(isRootAllowedByHhpandaGate({ source: "google" })).toBe(true);
    expect(isRootAllowedByHhpandaGate({ source: "telegram" })).toBe(true);
    expect(isRootAllowedByHhpandaGate({})).toBe(true);

    setHhpandaGateEnabled(true);
    expect(isRootAllowedByHhpandaGate({ source: "hhpanda" })).toBe(true);
    expect(isRootAllowedByHhpandaGate({ source: "sieutamphim" })).toBe(true);
  });

  it("injects both roots only while the gate is on and strips both", () => {
    const stored: RootFolder[] = [
      GOOGLE_ROOT,
      { id: "hhpanda", name: "stale", source: "hhpanda" },
      { id: "sieutamphim", name: "stale stp", source: "sieutamphim" },
    ];
    expect(withHhpandaRoot(stored, false)).toEqual([GOOGLE_ROOT]);
    expect(stripHhpandaRoots(stored)).toEqual([GOOGLE_ROOT]);

    const once = withHhpandaRoot([GOOGLE_ROOT], true);
    expect(once.map((root) => root.id)).toEqual([
      "root-A",
      "hhpanda",
      "sieutamphim",
      "sports",
      "source3",
    ]);
    expect(once[2]).toMatchObject({
      name: STP_ROOT_NAME,
      source: "sieutamphim",
    });
    expect(withHhpandaRoot(once, true)).toEqual(once);
    expect(withHhpandaRoot([], true).map((root) => root.id)).toEqual([
      "hhpanda",
      "sieutamphim",
      "sports",
      "source3",
    ]);
  });

  it("drops both synthetic roots from fallback targets and history", () => {
    expect(
      hhpandaGateFallbackTarget([
        { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
        { id: "sieutamphim", name: "Siêu Tầm Phim", source: "sieutamphim" },
        GOOGLE_ROOT,
      ]),
    ).toEqual({
      folderId: "root-A",
      folderName: "Root A",
      appRootFolder: "root-A",
    });

    const history = [
      { id: "roots", name: "Roots" },
      { id: "hhpanda", name: "HHPanda" },
      { id: "hhpanda-show:x", name: "X" },
      { id: "sieutamphim", name: "Siêu Tầm Phim" },
      { id: "stp-show:x", name: "X stp" },
      { id: "stp:x:1", name: "Tập 1" },
      GOOGLE_ROOT,
    ];
    expect(sanitizeHhpandaHistory(history)).toEqual([
      { id: "roots", name: "Roots" },
      GOOGLE_ROOT,
    ]);
  });

  it("extends the shared synthetic guard predicates to sieutamphim", () => {
    expect(isHhpandaSyntheticId("sieutamphim")).toBe(true);
    expect(isHhpandaSyntheticId("stp-show:slug")).toBe(true);
    expect(isHhpandaSyntheticId("stp:slug:1")).toBe(true);
    expect(isHhpandaSyntheticId("drive_123")).toBe(false);

    expect(isHhpandaTrack({ id: "stp:slug:1" })).toBe(true);
    expect(isHhpandaTrack({ id: "x", source: "sieutamphim" })).toBe(true);
    expect(isHhpandaTrack({ id: "drive-1" })).toBe(false);

    expect(
      isHhpandaItem({ id: "stp-show:slug", sourceKind: "sieutamphim" }),
    ).toBe(true);
    expect(
      isHhpandaItem({ id: "x", trackInfo: { id: "x", source: "sieutamphim" } }),
    ).toBe(true);
    expect(isHhpandaItem({ id: "drive-1", sourceKind: "google" })).toBe(false);
  });
});
