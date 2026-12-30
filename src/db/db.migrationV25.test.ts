// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DB_NAME } from "./dbTestUtils";
import { DriveDatabase } from "./db";

const invokeMock = vi.hoisted(() => vi.fn());

const V22_STORES = {
  filesV2: "[userEmail+id], id, parentId, name, isFolder, [userEmail+parentId]",
  syncState: "key",
  errorLogs: "id, ts",
  kv: "key",
  playlists: "id, userEmail",
  recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
  playCountsV2: "[userEmail+id], [userEmail+count]",
  folderVisitsV2: "[userEmail+id], [userEmail+count]",
  favoritesV2: "[userEmail+id], createdAt",
  metadataCache: "key",
  skipSegments:
    "id, [userEmail+trackId], [userEmail+folderId], [userEmail+updatedAt]",
  chapters:
    "[userEmail+trackId+fileSize+modifiedTime], [userEmail+trackId], cachedAt",
  uploadSessions: "[userEmail+uploadId], userEmail, status, updatedAt",
  pins: "[userEmail+id], updatedAt",
  telegramTracks:
    "[accountId+peerId+messageId], [accountId+peerId], [accountId+peerId+topicId], accountId",
  telegramScans: "[accountId+peerId], accountId",
  telegramTopics:
    "[accountId+peerId+topicId], [accountId+peerId], accountId",
  telegramTopicScans:
    "[accountId+peerId+topicId], accountId",
  telegramManifests:
    "[accountId+peerId+messageId], [accountId+peerId], accountId",
  hhpandaShows: "[accountId+slug], accountId",
  hhpandaEpisodes:
    "[accountId+showSlug+ep+sv], [accountId+showSlug], accountId",
  hhpandaSync: "[accountId+scope], accountId",
  stpShows: "[accountId+slug], accountId",
  stpEpisodes: "[accountId+showSlug+ep], [accountId+showSlug], accountId",
  stpSync: "[accountId+scope], accountId",
  sportsFixtures: "[accountId+id], accountId, kickoff",
  sportsSync: "[accountId+scope], accountId",
};

class LegacyDatabase extends Dexie {
  constructor(version: 23 | 24) {
    super(DB_NAME);
    this.version(22).stores(V22_STORES);
    this.version(23).stores({});
    if (version === 24) this.version(24).stores({});
  }
}

const ACCOUNT = "me@example.com";
const FALLBACK = "vs2_0123456789abcdef";
const CANONICAL = "vs2_cccccccccccccccccccccccc";

function makeTrack(slug: string, ep = "1") {
  return {
    id: `stp:${slug}:${ep}`,
    title: `Episode ${ep}`,
    artist: "hx",
    streamUrl: "",
    source: "sieutamphim",
    originalName: `Episode ${ep}.mp4`,
    stp: {
      slug,
      ep,
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
  };
}

async function seedFallbackData(version: 23 | 24): Promise<void> {
  const legacy = new LegacyDatabase(version);
  await legacy.open();
  await legacy.table("stpShows").bulkPut([
    {
      accountId: ACCOUNT,
      slug: FALLBACK,
      title: "Show Fallback",
      coverPath: "C:\\data\\stp-covers\\fallback.webp",
      updatedAt: 1,
    },
    {
      accountId: ACCOUNT,
      slug: CANONICAL,
      title: "Show Canonical",
      updatedAt: 1,
    },
  ]);
  await legacy.table("stpEpisodes").bulkPut([
    {
      accountId: ACCOUNT,
      showSlug: FALLBACK,
      ep: "1",
      label: "Tập 1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
      updatedAt: 1,
    },
    {
      accountId: ACCOUNT,
      showSlug: CANONICAL,
      ep: "1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
      updatedAt: 1,
    },
  ]);
  await legacy.table("syncState").put({
    key: `drplay_nav_state::${ACCOUNT}`,
    value: {
      id: `stp-show:${FALLBACK}`,
      name: "Show Fallback",
      history: [
        { id: "root-drive", name: "Drive" },
        { id: "sieutamphim", name: "Video source 2" },
        { id: `stp-show:${FALLBACK}`, name: "Show Fallback" },
        { id: `stp-show:${CANONICAL}`, name: "Show Canonical" },
      ],
      rootId: "sieutamphim",
    },
  });
  await legacy.table("folderVisitsV2").bulkPut([
    {
      userEmail: ACCOUNT,
      id: `stp-show:${FALLBACK}`,
      name: "Show Fallback",
      count: 2,
      lastVisited: 30,
    },
    {
      userEmail: ACCOUNT,
      id: `stp-show:${CANONICAL}`,
      name: "Show Canonical",
      count: 1,
      lastVisited: 20,
    },
  ]);
  await legacy.table("pins").bulkPut([
    {
      userEmail: ACCOUNT,
      id: `stp-show:${FALLBACK}`,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      userEmail: ACCOUNT,
      id: `stp-show:${CANONICAL}`,
      createdAt: 2,
      updatedAt: 2,
    },
  ]);
  const fallbackTrack = makeTrack(FALLBACK);
  const canonicalTrack = makeTrack(CANONICAL);
  await legacy.table("kv").bulkPut([
    {
      key: `drplay_queue::${ACCOUNT}`,
      value: { v: 2, tracks: [fallbackTrack, canonicalTrack] },
    },
    {
      key: `drplay_last_session::${ACCOUNT}`,
      value: {
        v: 2,
        track: fallbackTrack,
        time: 4,
        duration: 10,
      },
    },
  ]);
  await legacy.table("recentTracksV2").put({
    id: fallbackTrack.id,
    userEmail: ACCOUNT,
    createdAt: 10,
    track: fallbackTrack,
  });
  await legacy.table("playCountsV2").put({
    id: fallbackTrack.id,
    userEmail: ACCOUNT,
    count: 3,
    track: fallbackTrack,
  });
  await legacy.table("favoritesV2").put({
    ...fallbackTrack,
    userEmail: ACCOUNT,
    createdAt: 11,
  });
  await legacy.table("playlists").put({
    id: "pl-1",
    name: "Mix",
    createdAt: 1,
    userEmail: ACCOUNT,
    tracks: [fallbackTrack, canonicalTrack],
  });
  localStorage.setItem(
    `drplay_queue::${ACCOUNT}`,
    JSON.stringify({ v: 2, tracks: [fallbackTrack, canonicalTrack] }),
  );
  localStorage.setItem(
    `drplay_last_session::${ACCOUNT}`,
    JSON.stringify({
      v: 2,
      track: fallbackTrack,
      time: 5,
      duration: 10,
    }),
  );
  legacy.close();
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: invokeMock,
  };
  await Dexie.delete(DB_NAME);
});

afterEach(async () => {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
  localStorage.clear();
  await Dexie.delete(DB_NAME);
});

describe("schema v25 migration (repair legacy fallback IDs)", () => {
  it.each([23, 24] as const)(
    "marks fallback rows/references unavailable from v%i without deleting user data",
    async (version) => {
      await seedFallbackData(version);

      const upgraded = new DriveDatabase();
      await upgraded.open();

      expect(invokeMock).not.toHaveBeenCalled();

      expect(await upgraded.stpShows.get([ACCOUNT, FALLBACK])).toMatchObject({
        title: "Show Fallback",
        coverPath: "C:\\data\\stp-covers\\fallback.webp",
        unopenable: true,
      });
      expect(await upgraded.stpShows.get([ACCOUNT, CANONICAL])).not.toHaveProperty(
        "unopenable",
      );
      expect(
        await upgraded.stpEpisodes.get([ACCOUNT, FALLBACK, "1"]),
      ).toMatchObject({
        ep: "1",
        label: "Tập 1",
        unopenable: true,
      });
      expect(
        await upgraded.stpEpisodes.get([ACCOUNT, CANONICAL, "1"]),
      ).not.toHaveProperty("unopenable");

      const visitFallback = await upgraded.folderVisitsV2.get([
        ACCOUNT,
        `stp-show:${FALLBACK}`,
      ]);
      expect(visitFallback).toMatchObject({
        name: "Show Fallback",
        count: 2,
        lastVisited: 30,
        unopenable: true,
      });
      const pinFallback = await upgraded.pins.get([
        ACCOUNT,
        `stp-show:${FALLBACK}`,
      ]);
      expect(pinFallback).toMatchObject({
        createdAt: 1,
        updatedAt: 1,
        unopenable: true,
      });
      expect(
        await upgraded.folderVisitsV2.get([ACCOUNT, `stp-show:${CANONICAL}`]),
      ).not.toHaveProperty("unopenable");
      expect(
        await upgraded.pins.get([ACCOUNT, `stp-show:${CANONICAL}`]),
      ).not.toHaveProperty("unopenable");

      const nav = await upgraded.syncState.get(`drplay_nav_state::${ACCOUNT}`);
      const navValue = nav?.value as {
        id?: string;
        history?: Array<{ id: string; name: string }>;
        rootId?: string;
      };
      expect(JSON.stringify(navValue)).not.toContain(FALLBACK);
      expect(navValue.id).toBe(`stp-show:${CANONICAL}`);
      expect(navValue.history?.map((entry) => entry.id)).toEqual([
        "root-drive",
        "sieutamphim",
        `stp-show:${CANONICAL}`,
      ]);
      expect(navValue.rootId).toBe("sieutamphim");

      const queue = await upgraded.kv.get(`drplay_queue::${ACCOUNT}`);
      const queueValue = queue?.value as {
        v: number;
        tracks: Array<{
          id: string;
          sourceUnavailable?: boolean;
          stp?: { slug: string };
        }>;
      };
      expect(queueValue.v).toBe(2);
      expect(queueValue.tracks).toHaveLength(2);
      expect(queueValue.tracks[0]).toMatchObject({
        id: `stp:${FALLBACK}:1`,
        sourceUnavailable: true,
        stp: { slug: FALLBACK },
      });
      expect(queueValue.tracks[1]).not.toHaveProperty("sourceUnavailable");

      const session = await upgraded.kv.get(
        `drplay_last_session::${ACCOUNT}`,
      );
      const sessionValue = session?.value as {
        time: number;
        duration: number;
        track: { sourceUnavailable?: boolean; stp?: { slug: string } };
      };
      expect(sessionValue).toMatchObject({
        time: 4,
        duration: 10,
        track: { sourceUnavailable: true, stp: { slug: FALLBACK } },
      });

      const recent = await upgraded.recentTracksV2.get([
        ACCOUNT,
        `stp:${FALLBACK}:1`,
      ]);
      expect(recent?.track).toMatchObject({
        sourceUnavailable: true,
        stp: { slug: FALLBACK },
      });
      const playCount = await upgraded.playCountsV2.get([
        ACCOUNT,
        `stp:${FALLBACK}:1`,
      ]);
      expect(playCount).toMatchObject({
        count: 3,
        track: { sourceUnavailable: true },
      });
      const favorite = await upgraded.favoritesV2.get([
        ACCOUNT,
        `stp:${FALLBACK}:1`,
      ]);
      expect(favorite).toMatchObject({
        sourceUnavailable: true,
        stp: { slug: FALLBACK },
      });
      const playlist = await upgraded.playlists.get("pl-1");
      const playlistTracks = playlist?.tracks as Array<{
        sourceUnavailable?: boolean;
      }>;
      expect(playlistTracks).toHaveLength(2);
      expect(playlistTracks[0]?.sourceUnavailable).toBe(true);
      expect(playlistTracks[1]).not.toHaveProperty("sourceUnavailable");

      const localQueue = JSON.parse(
        localStorage.getItem(`drplay_queue::${ACCOUNT}`) ?? "{}",
      ) as { tracks?: Array<{ sourceUnavailable?: boolean; stp?: { slug: string } }> };
      expect(localQueue.tracks?.[0]).toMatchObject({
        sourceUnavailable: true,
        stp: { slug: FALLBACK },
      });
      expect(localQueue.tracks?.[1]).not.toHaveProperty("sourceUnavailable");
      const localSession = JSON.parse(
        localStorage.getItem(`drplay_last_session::${ACCOUNT}`) ?? "{}",
      ) as { time?: number; track?: { sourceUnavailable?: boolean } };
      expect(localSession).toMatchObject({
        time: 5,
        track: { sourceUnavailable: true },
      });

      upgraded.close();
    },
  );
});
