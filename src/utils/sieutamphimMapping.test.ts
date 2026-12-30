import { describe, expect, it } from "vitest";
import type { StpEpisodeRow, StpShowRow } from "../db/db";
import { classifyMediaKind } from "./mediaKind";
import { stpCoverUrl } from "./sieutamphimCovers";
import {
  groupStpEpisodeRows,
  stpEpisodeToDriveItem,
  stpShowToDriveItem,
} from "./sieutamphimMapping";
import { STP_ROOT_ID, stpShowFolderId } from "./sieutamphimRoot";

const ACCOUNT = "me@example.com";

function episodeRow(ep: string, overrides: Partial<StpEpisodeRow> = {}): StpEpisodeRow {
  return {
    accountId: ACCOUNT,
    showSlug: "show-a",
    ep,
    servers: ["hx", "kp"],
    hasHx: true,
    hasKp: true,
    updatedAt: 1,
    ...overrides,
  };
}

describe("sieutamphimMapping", () => {
  it("maps a cached show row into a read-only folder item under the stp root", () => {
    const row: StpShowRow = {
      accountId: ACCOUNT,
      slug: "show-a",
      title: "Show A",
      lastmod: "2026-12-01",
      updatedAt: 1,
    };
    expect(stpShowToDriveItem(row)).toMatchObject({
      id: stpShowFolderId("show-a"),
      title: "Show A",
      isFolder: true,
      sourceKind: "sieutamphim",
      parentId: STP_ROOT_ID,
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(stpShowToDriveItem(row)).not.toHaveProperty("coverUrl");
  });

  it("groups episode rows and sorts naturally ascending", () => {
    const rows = [
      episodeRow("10"),
      episodeRow("2", { servers: ["kp"], hasHx: false, hasKp: true }),
      episodeRow("1", { label: "Tập 1" }),
      episodeRow("full", { servers: ["hx"], hasHx: true, hasKp: false }),
    ];
    const grouped = groupStpEpisodeRows(rows);
    expect(grouped.map((entry) => entry.ep)).toEqual(["1", "2", "10", "full"]);
    expect(grouped[0]?.label).toBe("Tập 1");
    expect(grouped[1]).toMatchObject({
      servers: ["kp"],
      hasHx: false,
      hasKp: true,
    });
  });

  it("maps an episode to a video DriveItem with full stp track metadata", () => {
    const [display] = groupStpEpisodeRows([
      episodeRow("1", { label: "Tập 1" }),
    ]);
    if (display === undefined) throw new Error("missing display");
    const item = stpEpisodeToDriveItem(display, "stp-show:show-a", "Show A");
    expect(item).toMatchObject({
      id: "stp:show-a:1",
      title: "Tập 1",
      isFolder: false,
      mimeType: "video/mp4",
      sourceKind: "sieutamphim",
      parentId: "stp-show:show-a",
    });
    expect(item.trackInfo).toMatchObject({
      id: "stp:show-a:1",
      title: "Tập 1",
      source: "sieutamphim",
      mimeType: "video/mp4",
      originalName: "Tập 1.mp4",
      parentId: "stp-show:show-a",
      parentName: "Show A",
      stp: {
        slug: "show-a",
        ep: "1",
        label: "Tập 1",
        servers: ["hx", "kp"],
        hasHx: true,
        hasKp: true,
      },
    });
    expect(
      classifyMediaKind(item.trackInfo?.originalName ?? ""),
    ).toBe("video");
  });

  it("carries isNew from episode rows into display and track metadata", () => {
    const [plain, fresh] = groupStpEpisodeRows([
      episodeRow("2", { isNew: true }),
      episodeRow("1"),
    ]);
    if (fresh === undefined || plain === undefined) {
      throw new Error("missing display");
    }
    expect(fresh.isNew).toBe(true);
    expect(plain.isNew).toBe(false);
    expect(
      stpEpisodeToDriveItem(fresh, "stp-show:show-a", "Show A").trackInfo?.stp
        ?.isNew,
    ).toBe(true);
    expect(
      stpEpisodeToDriveItem(plain, "stp-show:show-a", "Show A").trackInfo?.stp
        ?.isNew,
    ).toBeUndefined();
  });

  it("attaches stpNewCount to the show folder only when positive", () => {
    const row: StpShowRow = {
      accountId: ACCOUNT,
      slug: "show-a",
      title: "Show A",
      updatedAt: 1,
    };
    expect(stpShowToDriveItem(row, 2).stpNewCount).toBe(2);
    expect(stpShowToDriveItem(row, 0).stpNewCount).toBeUndefined();
    expect(stpShowToDriveItem(row).stpNewCount).toBeUndefined();
  });

  it("defaults the title/label to Tập N when the row has no label", () => {
    const [display] = groupStpEpisodeRows([episodeRow("3")]);
    if (display === undefined) throw new Error("missing display");
    expect(display.title).toBe("Tập 3");
    expect(display.originalName).toBe("Tập 3.mp4");
    expect(display.label).toBeUndefined();
  });

  it("attaches the local cover URL when the show row has a coverPath", () => {
    const row: StpShowRow = {
      accountId: ACCOUNT,
      slug: "show-a",
      title: "Show A",
      coverPath: "C:\\data\\stp-covers\\show-a.webp",
      updatedAt: 1,
    };
    expect(stpShowToDriveItem(row).coverUrl).toBe(
      stpCoverUrl("C:\\data\\stp-covers\\show-a.webp"),
    );
    expect(stpShowToDriveItem(row).isFolder).toBe(true);
    expect(
      stpShowToDriveItem({ ...row, coverPath: "   " }).coverUrl,
    ).toBeUndefined();
  });

  it("marks fallback-id and unopenable episode rows as sourceUnavailable on the track", () => {
    const [fallback] = groupStpEpisodeRows([
      episodeRow("1", { showSlug: "vs2_0123456789abcdef" }),
    ]);
    if (fallback === undefined) throw new Error("missing fallback display");
    const fallbackItem = stpEpisodeToDriveItem(
      fallback,
      "stp-show:vs2_0123456789abcdef",
      "Show Fallback",
    );
    expect(fallbackItem.trackInfo?.sourceUnavailable).toBe(true);
    expect(fallbackItem.trackInfo?.stp?.ep).toBe("1");

    const canonical = "vs2_aaaaaaaaaaaaaaaaaaaaaaaa";
    const [unopenable] = groupStpEpisodeRows([
      episodeRow("2", { showSlug: canonical, unopenable: true }),
    ]);
    if (unopenable === undefined) throw new Error("missing unopenable display");
    expect(
      stpEpisodeToDriveItem(unopenable, `stp-show:${canonical}`, "Show A")
        .trackInfo?.sourceUnavailable,
    ).toBe(true);

    const [normal] = groupStpEpisodeRows([
      episodeRow("3", { showSlug: canonical }),
    ]);
    if (normal === undefined) throw new Error("missing normal display");
    expect(
      stpEpisodeToDriveItem(normal, `stp-show:${canonical}`, "Show A").trackInfo,
    ).not.toHaveProperty("sourceUnavailable");
  });
});
