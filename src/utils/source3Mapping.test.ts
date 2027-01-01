import { describe, expect, it } from "vitest";
import type {
  Source3EpisodeRow,
  Source3ServerRow,
  Source3ShowRow,
} from "../db/types";
import { classifyMediaKind } from "./mediaKind";
import { source3CoverUrl } from "./source3Covers";
import {
  formatSource3ServerFolderTitle,
  source3EpisodeDisplays,
  source3EpisodeToDriveItem,
  source3ServerToDriveItem,
  source3ShowToDriveItem,
} from "./source3Mapping";
import {
  SOURCE3_ROOT_ID,
  source3EpisodeId,
  source3ServerFolderId,
  source3ShowFolderId,
} from "./source3Root";

const ACCOUNT = "me@example.com";
const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";
const EPISODE_ID_2 = "ve3_111111111111111111111111";

function showRow(overrides: Partial<Source3ShowRow> = {}): Source3ShowRow {
  return {
    accountId: ACCOUNT,
    slug: SHOW_ID,
    title: "Dragon Ball",
    updatedAt: 1,
    ...overrides,
  };
}

function serverRow(
  overrides: Partial<Source3ServerRow> = {},
): Source3ServerRow {
  return {
    accountId: ACCOUNT,
    showSlug: SHOW_ID,
    serverKey: "kk:vietsub",
    label: "KK - Vietsub",
    kind: "hls",
    episodeCount: 167,
    updatedAt: 1,
    ...overrides,
  };
}

function episodeRow(
  overrides: Partial<Source3EpisodeRow> = {},
): Source3EpisodeRow {
  return {
    accountId: ACCOUNT,
    showSlug: SHOW_ID,
    serverKey: "kk:vietsub",
    epKey: "1",
    label: "Tập 1",
    choices: [
      {
        id: EPISODE_ID,
        serverKey: "kk:vietsub",
        serverLabel: "KK - Vietsub",
        kind: "hls",
        playable: true,
      },
    ],
    updatedAt: 1,
    ...overrides,
  };
}

describe("source3Mapping", () => {
  it("maps show/server/episode rows into DriveItems and Tracks", () => {
    const show = source3ShowToDriveItem(
      showRow({ coverPath: "C:\\data\\source3-covers\\show.webp" }),
    );
    expect(show).toMatchObject({
      id: source3ShowFolderId(SHOW_ID),
      title: "Dragon Ball",
      isFolder: true,
      sourceKind: "source3",
      parentId: SOURCE3_ROOT_ID,
      coverUrl: source3CoverUrl("C:\\data\\source3-covers\\show.webp"),
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });

    const server = source3ServerToDriveItem(serverRow());
    expect(server).toMatchObject({
      id: source3ServerFolderId(SHOW_ID, "kk:vietsub"),
      title: "KK - Vietsub (167 tập)",
      isFolder: true,
      sourceKind: "source3",
      parentId: source3ShowFolderId(SHOW_ID),
    });
    expect(formatSource3ServerFolderTitle("VM - Vietsub #1", 12)).toBe(
      "VM - Vietsub #1 (12 tập)",
    );

    const displays = source3EpisodeDisplays([episodeRow()]);
    expect(displays).toHaveLength(1);
    const display = displays[0];
    if (display === undefined) throw new Error("missing display");
    const item = source3EpisodeToDriveItem(
      display,
      source3ServerFolderId(SHOW_ID, "kk:vietsub"),
      "KK - Vietsub",
    );
    expect(item).toMatchObject({
      id: source3EpisodeId(SHOW_ID, EPISODE_ID),
      title: "Tập 1",
      isFolder: false,
      mimeType: "video/mp4",
      sourceKind: "source3",
      parentId: source3ServerFolderId(SHOW_ID, "kk:vietsub"),
    });
    expect(item.trackInfo).toMatchObject({
      id: source3EpisodeId(SHOW_ID, EPISODE_ID),
      title: "Tập 1",
      source: "source3",
      mimeType: "video/mp4",
      originalName: "Tập 1.mp4",
      source3: {
        showId: SHOW_ID,
        episodeId: EPISODE_ID,
        epKey: "1",
        serverKey: "kk:vietsub",
        serverLabel: "KK - Vietsub",
      },
    });
    expect(classifyMediaKind(item.trackInfo?.originalName ?? "")).toBe("video");
  });

  it("filters non-playable/non-canonical choices and marks unopenable rows", () => {
    const displays = source3EpisodeDisplays([
      episodeRow({
        epKey: "2",
        label: "Tập 2",
        choices: [
          {
            id: "ve3_legacy",
            serverKey: "kk:vietsub",
            serverLabel: "KK - Vietsub",
            kind: "hls",
            playable: true,
          },
          {
            id: EPISODE_ID_2,
            serverKey: "kk:vietsub",
            serverLabel: "KK - Vietsub",
            kind: "hls",
            playable: false,
          },
        ],
      }),
      episodeRow({
        epKey: "3",
        label: "Tập 3",
        unopenable: true,
        choices: [
          {
            id: EPISODE_ID_2,
            serverKey: "kk:vietsub",
            serverLabel: "KK - Vietsub",
            kind: "hls",
            playable: true,
          },
        ],
      }),
    ]);
    expect(displays.map((display) => display.epKey)).toEqual(["3"]);
    const display = displays[0];
    if (display === undefined) throw new Error("missing display");
    expect(display.unopenable).toBe(true);
    const item = source3EpisodeToDriveItem(
      display,
      source3ServerFolderId(SHOW_ID, "kk:vietsub"),
      "KK - Vietsub",
    );
    expect(item.trackInfo?.sourceUnavailable).toBe(true);
    expect(item.trackInfo?.source3?.episodeId).toBe(EPISODE_ID_2);
  });

  it("carries the real show title for Rophim history metadata when listing", () => {
    const displays = source3EpisodeDisplays([episodeRow()]);
    const display = displays[0];
    if (display === undefined) throw new Error("missing display");
    const withTitle = source3EpisodeToDriveItem(
      display,
      source3ServerFolderId(SHOW_ID, "kk:vietsub"),
      "KK - Vietsub",
      "  Dragon Ball  ",
    );
    expect(withTitle.trackInfo?.showTitle).toBe("Dragon Ball");
    const withoutTitle = source3EpisodeToDriveItem(
      display,
      source3ServerFolderId(SHOW_ID, "kk:vietsub"),
      "KK - Vietsub",
      "   ",
    );
    expect(withoutTitle.trackInfo?.showTitle).toBeUndefined();
  });
});
