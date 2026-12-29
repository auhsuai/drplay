// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { HhpandaEpisodeRow, HhpandaShowRow } from "../db/types";
import { classifyMediaKind } from "./mediaKind";
import {
  groupHhpandaEpisodeRows,
  hhpandaEpisodeToDriveItem,
  hhpandaShowToDriveItem,
  sortHhpandaEpisodeRows,
} from "./hhpandaMapping";

function episodeRow(
  ep: string,
  sv: 1 | 2,
  overrides: Partial<HhpandaEpisodeRow> = {},
): HhpandaEpisodeRow {
  return {
    accountId: "me@example.com",
    showSlug: "tien-nghich",
    ep,
    sv,
    postId: sv === 1 ? "59" : "60",
    href: `https://hhpanda.st/watch-tien-nghich/${ep}-sv${String(sv)}.html`,
    label: `Tập ${ep.replace("tap-", "")}`,
    updatedAt: 1,
    ...overrides,
  };
}

describe("hhpanda episode grouping and mapping", () => {
  it("merges sv1 and sv2 for the same ep into one item with audio availability", () => {
    const groups = groupHhpandaEpisodeRows([
      episodeRow("tap-173", 2, { label: "Tập 173" }),
      episodeRow("tap-173", 1, { label: "Tập 173" }),
      episodeRow("tap-174", 2, { label: "Tập 174" }),
    ]);
    expect(groups.map((group) => group.ep)).toEqual(["tap-173", "tap-174"]);
    const first = groups[0];
    expect(first).toMatchObject({
      id: "hhpanda:tien-nghich:tap-173",
      title: "Tập 173",
      originalName: "Tập 173.mp4",
      audioLabels: ["Vietsub", "Thuyết Minh"],
      hasVietsub: true,
      hasThuyetMinh: true,
    });
    expect(first?.sources).toEqual([
      {
        sv: 1,
        postId: "59",
        href: "https://hhpanda.st/watch-tien-nghich/tap-173-sv1.html",
      },
      {
        sv: 2,
        postId: "60",
        href: "https://hhpanda.st/watch-tien-nghich/tap-173-sv2.html",
      },
    ]);
    const second = groups[1];
    expect(second?.audioLabels).toEqual(["Thuyết Minh"]);
    expect(second?.hasVietsub).toBe(false);
    expect(second?.hasThuyetMinh).toBe(true);
  });

  it("derives a title/name when label is missing and supports non-numeric ep", () => {
    const groups = groupHhpandaEpisodeRows([
      episodeRow("tap-1-6", 1, { label: undefined }),
      episodeRow("tap-148-5-huyet-lac", 2, { label: undefined }),
    ]);
    expect(groups[0]?.title).toBe("Tập 1-6");
    expect(groups[0]?.originalName).toBe("Tập 1-6.mp4");
    expect(groups[1]?.title).toBe("Tập 148-5-huyet-lac");
  });

  it("sorts episodes naturally ascending by the leading episode number", () => {
    const rows = [
      episodeRow("tap-148-5-huyet-lac", 1),
      episodeRow("tap-10", 1),
      episodeRow("tap-2", 1),
      episodeRow("tap-1-6", 1),
      episodeRow("tap-1", 1),
      episodeRow("tap-173", 1),
    ];
    const sorted = groupHhpandaEpisodeRows(rows).map((item) => item.ep);
    expect(sorted).toEqual([
      "tap-1",
      "tap-1-6",
      "tap-2",
      "tap-10",
      "tap-148-5-huyet-lac",
      "tap-173",
    ]);
    expect(sortHhpandaEpisodeRows(rows).map((row) => row.ep)).toEqual([
      "tap-1",
      "tap-1-6",
      "tap-2",
      "tap-10",
      "tap-148-5-huyet-lac",
      "tap-173",
    ]);
  });

  it("maps an episode to a video DriveItem/Track carrying hhpanda metadata", () => {
    const [display] = groupHhpandaEpisodeRows([
      episodeRow("tap-173", 1),
      episodeRow("tap-173", 2),
    ]);
    if (!display) throw new Error("expected episode");
    const item = hhpandaEpisodeToDriveItem(
      display,
      "hhpanda-show:tien-nghich",
      "Tiên Nghịch",
    );
    expect(item).toMatchObject({
      id: "hhpanda:tien-nghich:tap-173",
      title: "Tập 173",
      isFolder: false,
      mimeType: "video/mp4",
      sourceKind: "hhpanda",
      parentId: "hhpanda-show:tien-nghich",
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(classifyMediaKind(item.trackInfo?.originalName ?? "")).toBe("video");
    expect(item.trackInfo).toMatchObject({
      id: "hhpanda:tien-nghich:tap-173",
      title: "Tập 173",
      artist: "Vietsub • Thuyết Minh",
      streamUrl: "",
      source: "hhpanda",
      mimeType: "video/mp4",
      originalName: "Tập 173.mp4",
      parentId: "hhpanda-show:tien-nghich",
      parentName: "Tiên Nghịch",
      hhpanda: {
        slug: "tien-nghich",
        ep: "tap-173",
        label: "Tập 173",
      },
    });
    expect(item.trackInfo?.hhpanda?.sources).toHaveLength(2);
  });

  it("flags a grouped episode as new when any of its (ep, sv) rows is new", () => {
    const groups = groupHhpandaEpisodeRows([
      episodeRow("tap-174", 1, { isNew: true }),
      episodeRow("tap-174", 2),
      episodeRow("tap-175", 1),
    ]);
    expect(groups[0]?.isNew).toBe(true);
    expect(groups[1]?.isNew).toBe(false);
    const item = hhpandaEpisodeToDriveItem(
      groups[0] ??
        (() => {
          throw new Error("expected group");
        })(),
      "hhpanda-show:tien-nghich",
      "Tiên Nghịch",
    );
    expect(item.trackInfo?.hhpanda?.isNew).toBe(true);
    const plain = hhpandaEpisodeToDriveItem(
      groups[1] ??
        (() => {
          throw new Error("expected group");
        })(),
      "hhpanda-show:tien-nghich",
      "Tiên Nghịch",
    );
    expect(plain.trackInfo?.hhpanda?.isNew).toBeUndefined();
  });

  it("maps a show row to a root folder item", () => {
    const row: HhpandaShowRow = {
      accountId: "me@example.com",
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      url: "https://hhpanda.st/tien-nghich",
      postId: 17625,
      modified: "2026-10-04T17:09:34",
      updatedAt: 1,
    };
    expect(hhpandaShowToDriveItem(row)).toEqual({
      id: "hhpanda-show:tien-nghich",
      title: "Tiên Nghịch",
      isFolder: true,
      sourceKind: "hhpanda",
      parentId: "hhpanda",
      modifiedTime: "2026-10-04T17:09:34",
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(hhpandaShowToDriveItem(row, 2)).toMatchObject({
      id: "hhpanda-show:tien-nghich",
      hhpandaNewCount: 2,
    });
    expect(hhpandaShowToDriveItem(row, 0).hhpandaNewCount).toBeUndefined();
    expect(hhpandaShowToDriveItem(row).coverUrl).toBeUndefined();
  });

  it("attaches the local cover URL only to show rows with coverPath", () => {
    const row: HhpandaShowRow = {
      accountId: "me@example.com",
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      url: "https://hhpanda.st/tien-nghich",
      thumbnail: "https://hhpanda.st/wp-content/uploads/x.jpg",
      coverPath: "C:\\data\\hhpanda-covers\\tien-nghich.jpg",
      updatedAt: 1,
    };
    const item = hhpandaShowToDriveItem(row);
    expect(item.coverUrl).toBe(
      `drplay://localhost/hhpanda-cover?path=${encodeURIComponent("C:\\data\\hhpanda-covers\\tien-nghich.jpg")}`,
    );
    expect(
      hhpandaShowToDriveItem({ ...row, coverPath: "   " }).coverUrl,
    ).toBeUndefined();
  });
});
