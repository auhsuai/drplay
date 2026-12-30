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
  telegramTopicScans: "[accountId+peerId+topicId], accountId",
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

class LegacyV22Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(22).stores(V22_STORES);
  }
}

const ACCOUNT = "me@example.com";
const SHOW_ID = "vs1_aaaaaaaaaaaaaaaaaaaaaaaa";
const EP_ID = "ve1_bbbbbbbbbbbbbbbbbbbbbbbb";
const STP_ID = "vs2_cccccccccccccccccccccccc";
const HOME_LOGO_ID = "sl_dddddddddddddddddddddd";
const AWAY_LOGO_ID = "sl_eeeeeeeeeeeeeeeeeeeeeeee";
const MATCH_ID = "abcdef0123456789";
const OLD_HH_TRACK_ID = "hhpanda:tien-nghich:tap-1";
const OLD_STP_TRACK_ID = "stp:conan:1";
const OLD_HH_SOURCE = {
  id: OLD_HH_TRACK_ID,
  title: "Episode 1",
  artist: "Vietsub",
  streamUrl: "",
  source: "hhpanda",
  originalName: "Episode 1.mp4",
  hhpanda: {
    slug: "tien-nghich",
    ep: "tap-1",
    sources: [{ sv: 1, postId: "59", href: "https://hhpanda.st/watch/x" }],
  },
};
const OLD_STP_SOURCE = {
  id: OLD_STP_TRACK_ID,
  title: "Episode 1",
  artist: "hx",
  streamUrl: "",
  source: "sieutamphim",
  originalName: "Episode 1.mp4",
  stp: {
    slug: "conan",
    ep: "1",
    poster: "/wp-content/themes/sieutamphim/assets/posters/conan.webp",
    servers: ["hx"],
    hasHx: true,
    hasKp: false,
  },
};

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

async function seedLegacy(rows: {
  hhpanda?: boolean;
  stp?: boolean;
  sports?: boolean;
  tracks?: boolean;
}): Promise<void> {
  const legacy = new LegacyV22Database();
  await legacy.open();
  if (rows.hhpanda) {
    await legacy.table("hhpandaShows").put({
      accountId: ACCOUNT,
      slug: "tien-nghich",
      title: "Show A",
      url: "https://hhpanda.st/tien-nghich",
      postId: 17625,
      thumbnail: "https://hhpanda.st/wp-content/uploads/a.jpg",
      updatedAt: 1,
    });
    await legacy.table("hhpandaEpisodes").put({
      accountId: ACCOUNT,
      showSlug: "tien-nghich",
      ep: "tap-1",
      sv: 1,
      postId: "59",
      href: "https://hhpanda.st/watch/x",
      label: "Episode 1",
      isNew: true,
      updatedAt: 1,
    });
    await legacy.table("hhpandaSync").put({
      accountId: ACCOUNT,
      scope: "show:tien-nghich",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
  }
  if (rows.stp) {
    await legacy.table("stpShows").put({
      accountId: ACCOUNT,
      slug: "conan",
      title: "Show B",
      url: "/xem-phim/conan/",
      poster: "/wp-content/themes/sieutamphim/assets/posters/conan.webp",
      lastmod: "2026-12-01T00:00:00Z",
      updatedAt: 1,
    });
    await legacy.table("stpEpisodes").put({
      accountId: ACCOUNT,
      showSlug: "conan",
      ep: "1",
      label: "Episode 1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
      updatedAt: 1,
    });
    await legacy.table("stpSync").put({
      accountId: ACCOUNT,
      scope: "show:conan",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
  }
  if (rows.sports) {
    await legacy.table("sportsFixtures").put({
      accountId: ACCOUNT,
      id: MATCH_ID,
      kickoff: 1_800_000_000_000,
      leagueKey: "epl",
      leagueName: "Premier League",
      homeTeam: "Home",
      awayTeam: "Away",
      title: "Home vs Away",
      kickoffUtc: "2027-01-15T12:00:00Z",
      status: "live",
      homeTeamLogo: "https://a.espncdn.com/i/teamlogos/soccer/500/388.png",
      awayTeamLogo: "https://a.espncdn.com/i/teamlogos/soccer/500/337.png",
      footybiteUrl: "https://footybite.gd/a/b",
      sources: ["espn", "footybite"],
      updatedAt: 1,
    });
  }
  if (rows.tracks) {
    await legacy.table("recentTracksV2").put({
      userEmail: ACCOUNT,
      id: OLD_HH_TRACK_ID,
      track: OLD_HH_SOURCE,
      createdAt: 10,
      watchPosition: 120,
      watchDuration: 600,
    });
    await legacy.table("playCountsV2").put({
      userEmail: ACCOUNT,
      id: OLD_HH_TRACK_ID,
      track: OLD_HH_SOURCE,
      count: 3,
    });
    await legacy.table("favoritesV2").put({
      ...OLD_STP_SOURCE,
      userEmail: ACCOUNT,
      createdAt: 20,
      updatedAt: 20,
    });
    await legacy.table("playlists").put({
      id: "p1",
      userEmail: ACCOUNT,
      name: "Mix",
      createdAt: 1,
      updatedAt: 1,
      tracks: [OLD_HH_SOURCE],
    });
    await legacy.table("folderVisitsV2").put({
      userEmail: ACCOUNT,
      id: "hhpanda-show:tien-nghich",
      name: "Show A",
      count: 2,
      lastVisited: 30,
    });
    await legacy.table("pins").put({
      userEmail: ACCOUNT,
      id: "stp-show:conan",
      createdAt: 1,
      updatedAt: 1,
    });
    await legacy.table("kv").put({
      key: `drplay_last_session::${ACCOUNT}`,
      value: { v: 2, track: OLD_HH_SOURCE, time: 42, duration: 600 },
    });
    await legacy.table("kv").put({
      key: `drplay_queue::${ACCOUNT}`,
      value: { v: 2, tracks: [OLD_STP_SOURCE] },
    });
    localStorage.setItem(
      `drplay_last_session::${ACCOUNT}`,
      JSON.stringify({ v: 2, track: OLD_STP_SOURCE, time: 9, duration: 90 }),
    );
  }
  legacy.close();
}

function mockImportSuccess(): void {
  invokeMock.mockImplementation(
    (command: string, args: { records: Array<Record<string, unknown>> }) => {
      expect(command).toBe("source_migrate_legacy");
      return Promise.resolve(
        args.records.map((record) => {
          if (record.kind === "hhpanda_show") {
            return {
              id: SHOW_ID,
              coverPath: "C:\\data\\hhpanda-covers\\vs1_cover.jpg",
            };
          }
          if (record.kind === "hhpanda_episode") {
            return { id: SHOW_ID, sourceId: EP_ID };
          }
          if (record.kind === "stp_show") {
            return {
              id: STP_ID,
              coverPath: "C:\\data\\stp-covers\\vs2_cover.webp",
            };
          }
          return {
            id: MATCH_ID,
            homeLogoId: HOME_LOGO_ID,
            awayLogoId: AWAY_LOGO_ID,
            sources: ["sports-source-1", "sports-source-2"],
          };
        }),
      );
    },
  );
}

describe("schema v23 migration (source surface -> opaque IDs)", () => {
  it("imports legacy source data once and rewrites Dexie/session/queue to opaque IDs without losing user state", async () => {
    await seedLegacy({ hhpanda: true, stp: true, sports: true, tracks: true });
    mockImportSuccess();

    const upgraded = new DriveDatabase();
    await upgraded.open();

    // HHPanda cache rows.
    const hhShow = await upgraded.hhpandaShows.get([ACCOUNT, SHOW_ID]);
    expect(hhShow).toMatchObject({
      slug: SHOW_ID,
      title: "Show A",
      hasCover: true,
      coverPath: "C:\\data\\hhpanda-covers\\vs1_cover.jpg",
    });
    expect(hhShow).not.toHaveProperty("url");
    expect(hhShow).not.toHaveProperty("thumbnail");
    expect(await upgraded.hhpandaShows.get([ACCOUNT, "tien-nghich"])).toBeUndefined();
    const hhEp = await upgraded.hhpandaEpisodes.get([
      ACCOUNT,
      SHOW_ID,
      "tap-1",
      1,
    ]);
    expect(hhEp).toMatchObject({
      showSlug: SHOW_ID,
      sourceId: EP_ID,
      label: "Episode 1",
      isNew: true,
    });
    expect(hhEp).not.toHaveProperty("postId");
    expect(hhEp).not.toHaveProperty("href");
    expect(
      (await upgraded.hhpandaSync.get([ACCOUNT, `show:${SHOW_ID}`]))?.scope,
    ).toBe(`show:${SHOW_ID}`);

    // STP cache rows.
    const stpShow = await upgraded.stpShows.get([ACCOUNT, STP_ID]);
    expect(stpShow).toMatchObject({
      title: "Show B",
      hasCover: true,
      lastmod: "2026-12-01T00:00:00Z",
      coverPath: "C:\\data\\stp-covers\\vs2_cover.webp",
    });
    expect(stpShow).not.toHaveProperty("url");
    expect(stpShow).not.toHaveProperty("poster");
    const stpEp = await upgraded.stpEpisodes.get([ACCOUNT, STP_ID, "1"]);
    expect(stpEp).toMatchObject({ ep: "1", hasHx: true, hasKp: false });
    expect(stpEp).not.toHaveProperty("unopenable");
    expect(
      (await upgraded.stpSync.get([ACCOUNT, `show:${STP_ID}`]))?.scope,
    ).toBe(`show:${STP_ID}`);

    // Sports fixture row.
    const sports = await upgraded.sportsFixtures.get([ACCOUNT, MATCH_ID]);
    expect(sports).toMatchObject({
      homeTeamLogoId: HOME_LOGO_ID,
      awayTeamLogoId: AWAY_LOGO_ID,
      sources: ["sports-source-1", "sports-source-2"],
    });
    expect(sports).not.toHaveProperty("footybiteUrl");
    expect(sports).not.toHaveProperty("homeTeamLogo");
    expect(sports).not.toHaveProperty("awayTeamLogo");

    // History: progress and timestamps preserved, ID and metadata rewritten.
    const recent = await upgraded.recentTracks.get([
      ACCOUNT,
      `hhpanda:${SHOW_ID}:tap-1`,
    ]);
    expect(recent).toMatchObject({
      id: `hhpanda:${SHOW_ID}:tap-1`,
      createdAt: 10,
      watchPosition: 120,
      watchDuration: 600,
    });
    expect(recent?.track.hhpanda).toMatchObject({
      slug: SHOW_ID,
      ep: "tap-1",
      sources: [{ sv: 1, id: EP_ID }],
    });
    expect(recent?.track.hhpanda?.sources[0]).not.toHaveProperty("postId");
    expect(recent?.track.hhpanda?.sources[0]).not.toHaveProperty("href");
    expect(await upgraded.recentTracks.get([ACCOUNT, OLD_HH_TRACK_ID])).toBeUndefined();

    const count = await upgraded.playCounts.get([
      ACCOUNT,
      `hhpanda:${SHOW_ID}:tap-1`,
    ]);
    expect(count?.count).toBe(3);

    // Favorites preserved, poster stripped, ID opaque.
    const favorite = await upgraded.favorites.get([
      ACCOUNT,
      `stp:${STP_ID}:1`,
    ]);
    expect(favorite).toMatchObject({
      id: `stp:${STP_ID}:1`,
      title: "Episode 1",
      createdAt: 20,
      updatedAt: 20,
    });
    expect(favorite?.stp).toMatchObject({ slug: STP_ID, ep: "1" });
    expect(favorite?.stp).not.toHaveProperty("poster");
    expect(await upgraded.favorites.get([ACCOUNT, OLD_STP_TRACK_ID])).toBeUndefined();

    // Playlist track, folder visit and pin IDs follow the same mapping.
    const playlist = await upgraded.playlists.get("p1");
    expect(playlist?.tracks[0]?.id).toBe(`hhpanda:${SHOW_ID}:tap-1`);
    expect(
      await upgraded.folderVisits.get([
        ACCOUNT,
        `hhpanda-show:${SHOW_ID}`,
      ]),
    ).toMatchObject({ count: 2, lastVisited: 30 });
    expect(
      await upgraded.pins.get([ACCOUNT, `stp-show:${STP_ID}`]),
    ).toBeDefined();

    // Player session + queue in kv and the localStorage session snapshot.
    const session = await upgraded.kv.get(
      `drplay_last_session::${ACCOUNT}`,
    );
    expect(session?.value).toMatchObject({ time: 42, duration: 600 });
    expect(
      (session?.value as { track?: { id?: string } }).track?.id,
    ).toBe(`hhpanda:${SHOW_ID}:tap-1`);
    const queue = await upgraded.kv.get(`drplay_queue::${ACCOUNT}`);
    expect(
      (queue?.value as { tracks?: Array<{ id?: string }> }).tracks?.[0]?.id,
    ).toBe(`stp:${STP_ID}:1`);
    const localSession = JSON.parse(
      localStorage.getItem(`drplay_last_session::${ACCOUNT}`) ?? "{}",
    ) as { track?: { id?: string }; time?: number };
    expect(localSession.track?.id).toBe(`stp:${STP_ID}:1`);
    expect(localSession.time).toBe(9);

    // No legacy URL/domain/href/slug survives in the rewritten rows.
    const dumped = JSON.stringify({
      hhShow,
      hhEp,
      stpShow,
      stpEp,
      sports,
      recent,
      count,
      favorite,
      playlist,
    });
    expect(dumped).not.toContain("hhpanda.st");
    expect(dumped).not.toContain("espncdn");
    expect(dumped).not.toContain("footybite");
    expect(dumped).not.toContain("tien-nghich");
    expect(dumped).not.toContain("conan");
    expect(dumped).not.toContain("postId");
    expect(dumped).not.toContain("href");
    upgraded.close();
  });

  it("keeps display rows and marks them unavailable when the Rust import is unavailable", async () => {
    await seedLegacy({ hhpanda: true, stp: true, sports: true, tracks: true });
    invokeMock.mockRejectedValue(new Error("tauri unavailable"));

    const upgraded = new DriveDatabase();
    await upgraded.open();

    const hhShow = await upgraded.hhpandaShows
      .where("accountId")
      .equals(ACCOUNT)
      .first();
    expect(hhShow).toMatchObject({ title: "Show A", unopenable: true });
    expect(hhShow?.slug).toMatch(/^vs1_[0-9a-f]{16}$/);
    expect(hhShow).not.toHaveProperty("url");
    expect(hhShow).not.toHaveProperty("thumbnail");
    expect(await upgraded.hhpandaShows.count()).toBe(1);

    const hhEp = await upgraded.hhpandaEpisodes
      .where("accountId")
      .equals(ACCOUNT)
      .first();
    expect(hhEp).toMatchObject({
      ep: "tap-1",
      label: "Episode 1",
      isNew: true,
      unopenable: true,
    });
    expect(hhEp?.sourceId).toMatch(/^ve1_/);
    expect(hhEp).not.toHaveProperty("postId");
    expect(hhEp).not.toHaveProperty("href");

    const stpShow = await upgraded.stpShows
      .where("accountId")
      .equals(ACCOUNT)
      .first();
    expect(stpShow).toMatchObject({ title: "Show B", unopenable: true });
    expect(stpShow).not.toHaveProperty("poster");

    const sports = await upgraded.sportsFixtures.get([ACCOUNT, MATCH_ID]);
    expect(sports).toMatchObject({
      title: "Home vs Away",
      sources: ["sports-source"],
    });
    expect(sports).not.toHaveProperty("footybiteUrl");
    expect(sports).not.toHaveProperty("homeTeamLogoId");

    const recentRows = await upgraded.recentTracks
      .where("userEmail")
      .equals(ACCOUNT)
      .toArray();
    expect(recentRows).toHaveLength(1);
    const recent = recentRows[0];
    expect(recent?.watchPosition).toBe(120);
    expect(recent?.track.id).toMatch(/^legacy:/);
    expect(recent?.track.sourceUnavailable).toBe(true);
    expect(recent?.track).not.toHaveProperty("hhpanda");

    const favorite = await upgraded.favorites
      .where("userEmail")
      .equals(ACCOUNT)
      .first();
    expect(favorite).toMatchObject({
      title: "Episode 1",
      sourceUnavailable: true,
      createdAt: 20,
    });
    expect(favorite?.id).toMatch(/^legacy:/);
    expect(favorite).not.toHaveProperty("stp");
    upgraded.close();
  });
});
