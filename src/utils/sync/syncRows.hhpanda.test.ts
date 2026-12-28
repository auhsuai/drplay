// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import type { Track } from "../../types";
import { parseSyncedTrack } from "./syncDocs";
import { collectCollectionsDoc, collectWatchDoc } from "./syncRows";
import { EMAIL, NOW_ISO, clearAll } from "./syncRows.testUtils";

vi.mock("../errorLog", () => ({ captureError: vi.fn() }));

const HHPANDA_TRACK: Track = {
  id: "hhpanda:tien-nghich:tap-1",
  title: "Tập 1",
  artist: "Vietsub",
  streamUrl: "",
  source: "hhpanda",
  originalName: "Tập 1.mp4",
  hhpanda: {
    slug: "tien-nghich",
    ep: "tap-1",
    sources: [{ sv: 1, postId: "59", href: "https://hhpanda.st/a" }],
  },
};

beforeEach(async () => {
  await clearAll();
  vi.clearAllMocks();
});

describe("HHPanda cloud-sync exclusion", () => {
  it("excludes HHPanda rows from watch and collections documents", async () => {
    await db.recentTracks.put({
      id: HHPANDA_TRACK.id,
      track: HHPANDA_TRACK,
      userEmail: EMAIL,
      createdAt: 100,
    });
    await db.playCounts.put({
      id: HHPANDA_TRACK.id,
      track: HHPANDA_TRACK,
      count: 2,
      userEmail: EMAIL,
    });
    await db.folderVisits.put({
      id: "hhpanda-show:tien-nghich",
      name: "Tiên Nghịch",
      count: 1,
      lastVisited: 100,
      userEmail: EMAIL,
    });
    await db.favorites.put({
      ...HHPANDA_TRACK,
      userEmail: EMAIL,
      createdAt: 100,
      updatedAt: 100,
    });
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: 100,
      updatedAt: 100,
      tracks: [HHPANDA_TRACK],
    });
    await db.pins.put({
      id: "hhpanda-show:tien-nghich",
      userEmail: EMAIL,
      createdAt: 100,
      updatedAt: 100,
    });

    const watch = await collectWatchDoc(EMAIL, NOW_ISO);
    expect(watch.recentTracks).toEqual([]);
    expect(watch.playCounts).toEqual([]);
    expect(watch.folderVisits).toEqual([]);

    const collections = await collectCollectionsDoc(EMAIL, NOW_ISO);
    expect(collections.favorites).toEqual([]);
    expect(collections.pins).toEqual([]);
    expect(collections.playlists[0]?.tracks).toEqual([]);
    expect(JSON.stringify({ watch, collections })).not.toContain("hhpanda");
  });

  it("parseSyncedTrack rejects hhpanda source and synthetic hhpanda ids", () => {
    expect(
      parseSyncedTrack({
        id: "hhpanda:tien-nghich:tap-1",
        title: "Tập 1",
        artist: "",
        streamUrl: "",
        source: "hhpanda",
      }),
    ).toBeNull();
    expect(
      parseSyncedTrack({
        id: "hhpanda-show:tien-nghich",
        title: "Tiên Nghịch",
        artist: "",
        streamUrl: "",
      }),
    ).toBeNull();
  });
});
