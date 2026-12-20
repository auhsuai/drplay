// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { db } from "../db/db";
import type {
  RecentTrackRow,
  PlayCountRow,
  FolderVisitRow,
  MetadataCacheRow,
} from "../db/db";
import type { PlayCountEntry, FolderVisitEntry } from "./history";
import type { Track } from "../types";
import {
  recordPlay,
  recordWatchPosition,
  getRecentlyPlayed,
  getRecentlyPlayedWithDates,
  getHeavyRotation,
  getRandomDiscoveries,
  recordFolderVisit,
  getMostVisitedFolders,
  getWatchPositions,
} from "./history";
import * as errorLog from "./errorLog";
import { metadataRowPrefix } from "./metadata/cacheKeys";
import { getCurrentUserEmail } from "./storageKeys";
import {
  addFavorite,
  getFavorites,
  isFavorite,
  removeFavorite,
} from "./favorites";

const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "x",
};
const TRACK2: Track = {
  id: "t2",
  title: "Song Two",
  artist: "Artist B",
  streamUrl: "y",
};

function setUser(email: string | null) {
  if (email) localStorage.setItem("drplay_current_user_email", email);
  else localStorage.removeItem("drplay_current_user_email");
}

// Metadata rows are ACCOUNT-SCOPED (C11): the primary key is
// `metadata_<currentUserEmail>_<fileId>`. The discoveries fixtures run under
// whatever account the test set (beforeEach: none -> "default").
function metaPrefix(): string {
  return metadataRowPrefix(getCurrentUserEmail());
}
function metaKey(id: string): string {
  return `${metaPrefix()}${id}`;
}

async function clearAll() {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.metadataCache.clear();
}

describe("history (Dexie-backed)", () => {
  beforeEach(async () => {
    setUser(null);
    await clearAll();
  });
  afterEach(async () => {
    await clearAll();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("recordPlay adds to recent and increments play count", async () => {
    await recordPlay(TRACK);
    await recordPlay(TRACK);

    const recents = await getRecentlyPlayed();
    expect(recents).toHaveLength(1);
    expect(recents[0]?.id).toBe("t1");

    const heavy = await getHeavyRotation();
    expect(heavy).toHaveLength(1);
    expect(heavy[0]?.id).toBe("t1");
  });

  it("recordPlay dedupes recents (newest first)", async () => {
    await recordPlay(TRACK);
    await recordPlay(TRACK2);
    await recordPlay(TRACK);

    const recents = await getRecentlyPlayed();
    expect(recents.map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("recordPlay keeps newest first when Date.now() is frozen (strictly increasing createdAt)", async () => {
    const fixed = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixed);
    try {
      await recordPlay(TRACK);
      await recordPlay(TRACK2);

      const rows = await db.recentTracks
        .where("userEmail")
        .equals("default")
        .toArray();
      expect(rows).toHaveLength(2);
      const first = rows.find((r) => r.id === TRACK.id);
      const second = rows.find((r) => r.id === TRACK2.id);
      if (!first || !second) throw new Error("expected both recent rows");
      expect(second.createdAt).toBe(fixed + 1);
      expect(second.createdAt).toBeGreaterThan(first.createdAt);

      expect((await getRecentlyPlayed()).map((t) => t.id)).toEqual([
        "t2",
        "t1",
      ]);
      expect(
        (await getRecentlyPlayedWithDates()).map((e) => e.track.id),
      ).toEqual(["t2", "t1"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("getRecentlyPlayedWithDates keeps per-track createdAt, newest first, deduped", async () => {
    await recordPlay(TRACK); // t1, createdAt ~ now
    await recordPlay(TRACK2); // t2, newer
    await recordPlay(TRACK); // t1 again (dedup: t1 keeps the newest play)

    const entries = await getRecentlyPlayedWithDates();
    expect(entries.map((e) => e.track.id)).toEqual(["t1", "t2"]);
    expect(entries[0]?.createdAt).toBeGreaterThanOrEqual(
      entries[1]?.createdAt ?? 0,
    );
    expect(typeof entries[0]?.createdAt).toBe("number");
  });

  it("getRecentlyPlayedWithDates keeps the older play date after dedupe (t1 re-play updates its row)", async () => {
    await recordPlay(TRACK);
    await recordPlay(TRACK2);
    const first = await getRecentlyPlayedWithDates();
    const t2Date = first.find((e) => e.track.id === "t2")?.createdAt;

    await recordPlay(TRACK);
    const second = await getRecentlyPlayedWithDates();
    expect(second.map((e) => e.track.id)).toEqual(["t1", "t2"]);
    expect(second.find((e) => e.track.id === "t2")?.createdAt).toBe(t2Date);
  });

  it("getHeavyRotation sorts by count desc and caps at 10", async () => {
    await recordPlay(TRACK2); // count 1
    await recordPlay(TRACK); // count 1
    await recordPlay(TRACK); // t1 count 2

    const heavy = await getHeavyRotation();
    expect(heavy[0]?.id).toBe("t1");
    expect(heavy.length).toBeLessThanOrEqual(10);
  });

  it("getRandomDiscoveries reads metadataCache entries", async () => {
    await db.metadataCache.bulkPut([
      { key: metaKey("a"), entry: { version: 2, data: { v: 8 }, ts: 1 } },
      { key: metaKey("b"), entry: { version: 2, data: { v: 8 }, ts: 2 } },
      { key: metaKey("c"), entry: { version: 2, data: { v: 8 }, ts: 3 } },
    ]);

    const discoveries = await getRandomDiscoveries();
    expect(discoveries.length).toBeGreaterThan(0);
    const ids = discoveries.map((t) => t.id).sort();
    expect(ids).toEqual(["a", "b", "c"]);
  });

  it("getRandomDiscoveries is ACCOUNT-SCOPED (C11): only the current account's rows, ids without the email", async () => {
    setUser("a@x.com");
    await db.metadataCache.bulkPut([
      { key: metaKey("song-a"), entry: { version: 2, data: { v: 8 }, ts: 1 } },
      // An underscore in the local-part must not be mistaken for a separator.
      {
        key: "metadata_john_doe@x.com_f9",
        entry: { version: 2, data: { v: 8 }, ts: 2 },
      },
    ]);
    setUser("b@x.com");
    await db.metadataCache.bulkPut([
      { key: metaKey("song-b"), entry: { version: 2, data: { v: 8 }, ts: 3 } },
    ]);

    // Back to A: B's row must not appear, and A's ids are bare Drive ids.
    setUser("a@x.com");
    const forA = await getRandomDiscoveries();
    expect(forA.map((t) => t.id)).toEqual(["song-a"]);
    expect(forA[0]?.id).not.toContain("@");

    // And B only ever sees its own row.
    setUser("b@x.com");
    expect((await getRandomDiscoveries()).map((t) => t.id)).toEqual(["song-b"]);

    // The underscore-email account parses its own key correctly.
    setUser("john_doe@x.com");
    expect((await getRandomDiscoveries()).map((t) => t.id)).toEqual(["f9"]);
  });

  it("getRandomDiscoveries returns [] when only v:9 placeholders exist", async () => {
    await db.metadataCache.bulkPut([
      { key: metaKey("a"), entry: { version: 2, data: { v: 9 }, ts: 1 } },
      { key: metaKey("b"), entry: { version: 2, data: { v: 9 }, ts: 2 } },
    ]);

    const discoveries = await getRandomDiscoveries();
    expect(discoveries).toEqual([]);
  });

  it("getRandomDiscoveries keeps only v:8 real entries when mixed with v:9 placeholders", async () => {
    await db.metadataCache.bulkPut([
      { key: metaKey("a"), entry: { version: 2, data: { v: 8 }, ts: 1 } },
      { key: metaKey("ph"), entry: { version: 2, data: { v: 9 }, ts: 2 } },
      { key: metaKey("b"), entry: { version: 2, data: { v: 8 }, ts: 3 } },
    ]);

    const discoveries = await getRandomDiscoveries();
    const ids = discoveries.map((t) => t.id).sort();
    expect(ids).toEqual(["a", "b"]);
  });

  it("getRandomDiscoveries skips entries without data.v without crashing", async () => {
    await db.metadataCache.bulkPut([
      { key: metaKey("old"), entry: { version: 2, data: {}, ts: 1 } },
      { key: metaKey("undef"), entry: { version: 2, ts: 2 } },
      { key: metaKey("a"), entry: { version: 2, data: { v: 8 }, ts: 3 } },
    ]);

    const discoveries = await getRandomDiscoveries();
    const ids = discoveries.map((t) => t.id).sort();
    expect(ids).toEqual(["a"]);
  });

  it("B07-1 regression: corrupt cache envelopes are skipped without wiping the valid discoveries", async () => {
    await db.metadataCache.bulkPut([
      { key: metaKey("null_entry"), entry: null },
      { key: metaKey("null_data"), entry: { version: 2, data: null, ts: 2 } },
      {
        key: metaKey("nonnum_v"),
        entry: { version: 2, data: { v: "8" }, ts: 3 },
      },
      {
        key: metaKey("stale_version"),
        entry: { version: 1, data: { v: 8 }, ts: 4 },
      },
      { key: metaKey("scalar_entry"), entry: "garbage" },
      { key: metaKey("real_a"), entry: { version: 2, data: { v: 8 }, ts: 6 } },
      { key: metaKey("real_b"), entry: { version: 2, data: { v: 8 }, ts: 7 } },
    ]);

    const discoveries = await getRandomDiscoveries();
    const ids = discoveries.map((t) => t.id).sort();
    expect(ids).toEqual(["real_a", "real_b"]);
  });

  it("getRandomDiscoveries caps at limit with unique entries when table has more valid rows", async () => {
    const rows: MetadataCacheRow[] = [];
    for (let i = 0; i < 20; i++) {
      rows.push({
        key: metaKey(String(i)),
        entry: { version: 2, data: { v: 8 }, ts: i },
      });
    }
    await db.metadataCache.bulkPut(rows);

    const discoveries = await getRandomDiscoveries();
    expect(discoveries.length).toBeLessThanOrEqual(12);
    expect(discoveries.length).toBe(12);
    const ids = discoveries.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(rows.some((r) => r.key === metaKey(id))).toBe(true);
    }
  });

  it("getRandomDiscoveries picks only real entries in a placeholder-heavy table", async () => {
    const rows: MetadataCacheRow[] = [];
    for (let i = 0; i < 15; i++) {
      rows.push({
        key: metaKey(`real_${String(i)}`),
        entry: { version: 2, data: { v: 8 }, ts: i },
      });
    }
    for (let i = 0; i < 40; i++) {
      rows.push({
        key: metaKey(`ph_${String(i)}`),
        entry: { version: 2, data: { v: 9 }, ts: 1000 + i },
      });
    }
    await db.metadataCache.bulkPut(rows);

    const discoveries = await getRandomDiscoveries();
    expect(discoveries.length).toBeLessThanOrEqual(12);
    const validIds = new Set(
      rows
        .filter((r) => (r.entry as { data?: { v?: number } }).data?.v === 8)
        .map((r) => r.key.slice(metaPrefix().length)),
    );
    const ids = discoveries.map((t) => t.id);
    for (const id of ids) {
      expect(validIds.has(id)).toBe(true);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("getRandomDiscoveries does not materialize the whole metadataCache table (no toArray full scan)", async () => {
    for (let i = 0; i < 5; i++) {
      await db.metadataCache.put({
        key: metaKey(String(i)),
        entry: { version: 2, data: { v: 8 }, ts: i },
      });
    }
    const toArraySpy = vi.spyOn(db.metadataCache, "toArray");
    await getRandomDiscoveries();
    expect(toArraySpy).not.toHaveBeenCalled();
  });

  it("recordFolderVisit tracks counts and name", async () => {
    await recordFolderVisit("f1", "Folder One");
    await recordFolderVisit("f1", "Folder One");
    await recordFolderVisit("f2", "Folder Two");

    const visits = await getMostVisitedFolders();
    expect(visits).toHaveLength(2);
    expect(visits[0]?.id).toBe("f1");
    expect(visits[0]?.count).toBe(2);
    expect(visits[0]?.name).toBe("Folder One");
  });

  it("getMostVisitedFolders ignores root and caps at 4", async () => {
    await recordFolderVisit("root", "Root");
    for (let i = 0; i < 6; i++) {
      await recordFolderVisit(`f${String(i)}`, `Folder ${String(i)}`);
    }
    const visits = await getMostVisitedFolders();
    expect(
      visits.find((v: FolderVisitEntry) => v.id === "root"),
    ).toBeUndefined();
    expect(visits.length).toBeLessThanOrEqual(4);
  });

  it("isolates data per userEmail", async () => {
    setUser("a@x.com");
    await recordPlay(TRACK);
    setUser("b@x.com");
    await recordPlay(TRACK2);

    setUser("a@x.com");
    const aRecents = await getRecentlyPlayed();
    expect(aRecents.map((t) => t.id)).toEqual(["t1"]);
    const aHeavy = await getHeavyRotation();
    expect(aHeavy.map((t) => t.id)).toEqual(["t1"]);
  });

  it("respects PlayCountEntry/FolderVisitEntry shapes", async () => {
    await recordPlay(TRACK);
    const counts: PlayCountEntry[] = await db.playCounts
      .toArray()
      .then((rows) => rows.map((r) => ({ track: r.track, count: r.count })));
    expect(counts[0]?.count).toBe(1);

    await recordFolderVisit("f1", "X");
    const visits: FolderVisitEntry[] = await db.folderVisits
      .toArray()
      .then((rows) =>
        rows.map((r) => ({
          id: r.id,
          name: r.name,
          count: r.count,
          lastVisited: r.lastVisited,
        })),
      );
    expect(visits[0]?.id).toBe("f1");
  });

  it("#9 regression: recordPlay prunes recentTracks to RECENT_CAP (1000) on write", async () => {
    const seeds: RecentTrackRow[] = [];
    for (let i = 0; i < 1004; i++) {
      seeds.push({
        id: `seed_${String(i)}`,
        track: {
          id: `seed_${String(i)}`,
          title: `Seed ${String(i)}`,
          artist: "A",
          streamUrl: "x",
        },
        userEmail: "default",
        createdAt: 1_000_000 + i * 1000,
      });
    }
    await db.recentTracks.bulkPut(seeds);

    await recordPlay(TRACK);

    const count = await db.recentTracks.count();
    expect(count).toBeLessThanOrEqual(1000);
    expect(count).toBe(1000);

    const newest = await db.recentTracks.get(["default", TRACK.id]);
    expect(newest).toBeDefined();
    const oldest = await db.recentTracks.get(["default", "seed_0"]);
    expect(oldest).toBeUndefined();
  });

  it("#9 variant: small number of plays never loses data", async () => {
    for (let i = 0; i < 10; i++) {
      await recordPlay({
        id: `t_${String(i)}`,
        title: `Track ${String(i)}`,
        artist: "A",
        streamUrl: "x",
      });
    }
    const count = await db.recentTracks.count();
    expect(count).toBe(10);
    const recents = await getRecentlyPlayed();
    expect(recents).toHaveLength(10);
  });

  it("#9 variant: recordPlay on empty table works and keeps the entry", async () => {
    await recordPlay(TRACK);
    expect(await db.recentTracks.count()).toBe(1);
    const recents = await getRecentlyPlayed();
    expect(recents.map((t) => t.id)).toEqual(["t1"]);
  });

  it("#9 variant: prune keeps the newest entry and evicts only the oldest past cap", async () => {
    const seeds: RecentTrackRow[] = [];
    for (let i = 0; i < 1004; i++) {
      seeds.push({
        id: `seed_${String(i)}`,
        track: {
          id: `seed_${String(i)}`,
          title: `Seed ${String(i)}`,
          artist: "A",
          streamUrl: "x",
        },
        userEmail: "default",
        createdAt: 1_000_000 + i * 1000,
      });
    }
    await db.recentTracks.bulkPut(seeds);
    await recordPlay(TRACK);

    const recents = await getRecentlyPlayed();
    expect(recents[0]?.id).toBe("t1");
    const ids = new Set((await db.recentTracks.toArray()).map((r) => r.id));
    expect(ids.size).toBe(1000);
    expect(ids.has("t1")).toBe(true);
    for (let i = 5; i < 1004; i++)
      expect(ids.has(`seed_${String(i)}`)).toBe(true);
    for (let i = 0; i < 5; i++)
      expect(ids.has(`seed_${String(i)}`)).toBe(false);
  });

  it("#9 variant: prune is scoped per userEmail (no cross-user eviction)", async () => {
    setUser("a@x.com");
    const seeds: RecentTrackRow[] = [];
    for (let i = 0; i < 1004; i++) {
      seeds.push({
        id: `a_seed_${String(i)}`,
        track: {
          id: `a_seed_${String(i)}`,
          title: `Seed ${String(i)}`,
          artist: "A",
          streamUrl: "x",
        },
        userEmail: "a@x.com",
        createdAt: 1_000_000 + i * 1000,
      });
    }
    await db.recentTracks.bulkPut(seeds);
    await recordPlay({
      id: "a_new",
      title: "A New",
      artist: "A",
      streamUrl: "x",
    });

    setUser("b@x.com");
    for (let i = 0; i < 3; i++) {
      await recordPlay({
        id: `b_${String(i)}`,
        title: `B ${String(i)}`,
        artist: "B",
        streamUrl: "x",
      });
    }

    const aCount = await db.recentTracks
      .where("userEmail")
      .equals("a@x.com")
      .count();
    const bCount = await db.recentTracks
      .where("userEmail")
      .equals("b@x.com")
      .count();
    expect(aCount).toBe(1000);
    expect(bCount).toBe(3);
    expect(await db.recentTracks.get(["a@x.com", "a_new"])).toBeDefined();
    expect(await db.recentTracks.get(["b@x.com", "b_2"])).toBeDefined();
    expect(await db.recentTracks.get(["a@x.com", "a_seed_0"])).toBeUndefined();
  });

  it("#playCounts cap: recordPlay prunes playCounts to PLAY_COUNT_CAP (1000) on write", async () => {
    const seeds: PlayCountRow[] = [];
    for (let i = 0; i < 1004; i++) {
      seeds.push({
        id: `pseed_${String(i)}`,
        track: {
          id: `pseed_${String(i)}`,
          title: `Seed ${String(i)}`,
          artist: "A",
          streamUrl: "x",
        },
        count: i + 1,
        userEmail: "default",
      });
    }
    await db.playCounts.bulkPut(seeds);
    await db.playCounts.put({
      id: "t1",
      track: TRACK,
      count: 50,
      userEmail: "default",
    });

    await recordPlay(TRACK);

    expect(await db.playCounts.count()).toBe(1000);
    const updated = await db.playCounts.get(["default", "t1"]);
    expect(updated).toBeDefined();
    expect(updated?.count).toBe(51);
    for (let i = 0; i < 5; i++)
      expect(
        await db.playCounts.get(["default", `pseed_${String(i)}`]),
      ).toBeUndefined();
    for (let i = 5; i < 1004; i++)
      expect(
        await db.playCounts.get(["default", `pseed_${String(i)}`]),
      ).toBeDefined();
  });

  it("#playCounts cap variant: getHeavyRotation returns top 10 by count from the index", async () => {
    const seeds: PlayCountRow[] = [];
    for (let i = 0; i < 20; i++) {
      seeds.push({
        id: `p_${String(i)}`,
        track: {
          id: `p_${String(i)}`,
          title: `P ${String(i)}`,
          artist: "A",
          streamUrl: "x",
        },
        count: i + 1,
        userEmail: "default",
      });
    }
    await db.playCounts.bulkPut(seeds);

    const heavy = await getHeavyRotation();
    expect(heavy.map((t) => t.id)).toEqual([
      "p_19",
      "p_18",
      "p_17",
      "p_16",
      "p_15",
      "p_14",
      "p_13",
      "p_12",
      "p_11",
      "p_10",
    ]);
  });

  it("#playCounts cap variant: prune is scoped per userEmail (no cross-user eviction)", async () => {
    setUser("a@x.com");
    const seeds: PlayCountRow[] = [];
    for (let i = 0; i < 1004; i++) {
      seeds.push({
        id: `a_p_${String(i)}`,
        track: {
          id: `a_p_${String(i)}`,
          title: `Seed ${String(i)}`,
          artist: "A",
          streamUrl: "x",
        },
        count: i + 1,
        userEmail: "a@x.com",
      });
    }
    await db.playCounts.bulkPut(seeds);
    await db.playCounts.put({
      id: "a_t",
      track: { id: "a_t", title: "A T", artist: "A", streamUrl: "x" },
      count: 50,
      userEmail: "a@x.com",
    });
    await recordPlay({
      id: "a_t",
      title: "A T",
      artist: "A",
      streamUrl: "x",
    });

    setUser("b@x.com");
    await recordPlay({
      id: "b_1",
      title: "B 1",
      artist: "B",
      streamUrl: "x",
    });

    const aCount = await db.playCounts
      .where("userEmail")
      .equals("a@x.com")
      .count();
    const bCount = await db.playCounts
      .where("userEmail")
      .equals("b@x.com")
      .count();
    expect(aCount).toBe(1000);
    expect(bCount).toBe(1);
    expect(await db.playCounts.get(["a@x.com", "a_t"])).toBeDefined();
    expect(await db.playCounts.get(["a@x.com", "a_p_5"])).toBeDefined();
    expect(await db.playCounts.get(["a@x.com", "a_p_0"])).toBeUndefined();
    expect(await db.playCounts.get(["b@x.com", "b_1"])).toBeDefined();
  });

  it("#playCounts cap variant: small number of plays never loses data", async () => {
    for (let i = 0; i < 10; i++) {
      await recordPlay({
        id: `t_${String(i)}`,
        title: `Track ${String(i)}`,
        artist: "A",
        streamUrl: "x",
      });
    }
    expect(await db.playCounts.count()).toBe(10);
    const heavy = await getHeavyRotation();
    expect(heavy).toHaveLength(10);
  });

  it("#folderVisits cap: recordFolderVisit prunes folderVisits to FOLDER_VISIT_CAP (1000) on write", async () => {
    const seeds: FolderVisitRow[] = [];
    for (let i = 0; i < 1004; i++) {
      seeds.push({
        id: `fseed_${String(i)}`,
        name: `Seed ${String(i)}`,
        count: i + 1,
        lastVisited: 1_000_000 + i,
        userEmail: "default",
      });
    }
    await db.folderVisits.bulkPut(seeds);
    await db.folderVisits.put({
      id: "f_new",
      name: "New",
      count: 2000,
      lastVisited: Date.now(),
      userEmail: "default",
    });

    await recordFolderVisit("f_new", "New");

    expect(await db.folderVisits.count()).toBe(1000);
    const updated = await db.folderVisits.get(["default", "f_new"]);
    expect(updated).toBeDefined();
    expect(updated?.count).toBe(2001);
    for (let i = 0; i < 5; i++)
      expect(
        await db.folderVisits.get(["default", `fseed_${String(i)}`]),
      ).toBeUndefined();
    for (let i = 5; i < 1004; i++)
      expect(
        await db.folderVisits.get(["default", `fseed_${String(i)}`]),
      ).toBeDefined();
    const top = await getMostVisitedFolders();
    expect(top[0]?.id).toBe("f_new");
  });

  it("recordPlay runs inside a single rw transaction over recentTracks+playCounts+errorLogs", async () => {
    const txSpy = vi.spyOn(db, "transaction");
    await recordPlay(TRACK);
    expect(txSpy).toHaveBeenCalledWith(
      "rw",
      [db.recentTracks, db.playCounts, db.errorLogs],
      expect.any(Function),
    );
  });

  it("recordPlay transaction guard: consecutive plays of same track increment count to 2 (no lost update)", async () => {
    await recordPlay(TRACK);
    await recordPlay(TRACK);
    const row = await db.playCounts.get(["default", TRACK.id]);
    expect(row?.count).toBe(2);
  });

  function tableWhereFailsOnce<T extends object>(table: T): T {
    return new Proxy(table, {
      get(target, prop) {
        if (prop === "where") {
          return () => {
            throw new Error("simulated-prune-query-failure");
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  }

  it("P0 prune-fail regression: recordPlay survives a failing recentTracks prune query and persists the error to errorLogs", async () => {
    await db.errorLogs.clear();
    const real = db.recentTracks;
    db.recentTracks = tableWhereFailsOnce(real);
    try {
      await recordPlay(TRACK);
    } finally {
      db.recentTracks = real;
    }

    expect(await db.recentTracks.get(["default", TRACK.id])).toBeDefined();
    expect((await db.playCounts.get(["default", TRACK.id]))?.count).toBe(1);
    const logs = await db.errorLogs.toArray();
    expect(
      logs.some((l) => l.message.includes("recentTracks-prune-failed")),
    ).toBe(true);
  });

  it("P0 prune-fail regression: recordFolderVisit survives a failing folderVisits prune query and persists the error to errorLogs", async () => {
    await db.errorLogs.clear();
    const real = db.folderVisits;
    db.folderVisits = tableWhereFailsOnce(real);
    try {
      await recordFolderVisit("f1", "Folder One");
    } finally {
      db.folderVisits = real;
    }

    expect(await db.folderVisits.get(["default", "f1"])).toBeDefined();
    const logs = await db.errorLogs.toArray();
    expect(
      logs.some((l) => l.message.includes("folderVisits-prune-failed")),
    ).toBe(true);
  });

  it("recordFolderVisit transaction: 3 visits to same folder => count = 3", async () => {
    await recordFolderVisit("f9", "Folder Nine");
    await recordFolderVisit("f9", "Folder Nine");
    await recordFolderVisit("f9", "Folder Nine");
    const row = await db.folderVisits.get(["default", "f9"]);
    expect(row?.count).toBe(3);
  });

  it("recordPlay failure calls captureError with classified error message", async () => {
    const captureSpy = vi
      .spyOn(errorLog, "captureError")
      .mockResolvedValue(undefined);
    const txSpy = vi
      .spyOn(db, "transaction")
      .mockRejectedValueOnce(new Error("boom"));
    await recordPlay(TRACK);
    expect(txSpy).toHaveBeenCalled();
    expect(captureSpy).toHaveBeenCalledTimes(1);
    const firstCall = captureSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    const call = firstCall[0] as { message: string };
    expect(call.message).toContain("recordPlay-failed");
    expect(call.message).toContain("Error: boom");
  });
});

// #PK-collision regression: tables are keyed by RAW id (track.id / folderId)
// while data is per-user. Two users playing/favoriting/visiting the SAME id
// must keep independent rows. On the current schema (PK = id, userEmail is
// only an index) the second user's put() overwrites the first user's row
// because IndexedDB put() is keyed by primary key.
describe("PK collision cross-user (regression)", () => {
  beforeEach(async () => {
    await db.recentTracks.clear();
    await db.playCounts.clear();
    await db.folderVisits.clear();
    await db.favorites.clear();
  });

  it("recentTracks: user B playing the same track does not erase user A history", async () => {
    setUser("a@x.com");
    await recordPlay(TRACK); // A plays t1
    setUser("b@x.com");
    await recordPlay(TRACK); // B plays the SAME track t1

    setUser("a@x.com");
    const aRecents = await getRecentlyPlayed();
    expect(aRecents.map((t) => t.id)).toEqual(["t1"]);

    const aRows = await db.recentTracks
      .where("userEmail")
      .equals("a@x.com")
      .toArray();
    const bRows = await db.recentTracks
      .where("userEmail")
      .equals("b@x.com")
      .toArray();
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(1);
    expect(await db.recentTracks.count()).toBe(2);
  });

  it("playCounts: play counts of the same track stay independent per user (no merging)", async () => {
    setUser("a@x.com");
    for (let i = 0; i < 3; i++) await recordPlay(TRACK); // A plays t1 3 times
    setUser("b@x.com");
    for (let i = 0; i < 2; i++) await recordPlay(TRACK); // B plays t1 2 times

    const aRow = await db.playCounts
      .where("userEmail")
      .equals("a@x.com")
      .and((r) => r.id === "t1")
      .first();
    const bRow = await db.playCounts
      .where("userEmail")
      .equals("b@x.com")
      .and((r) => r.id === "t1")
      .first();
    expect(aRow?.count).toBe(3);
    expect(bRow?.count).toBe(2);
    expect(await db.playCounts.count()).toBe(2);

    setUser("a@x.com");
    const aHeavy = await getHeavyRotation();
    expect(aHeavy.map((t) => t.id)).toEqual(["t1"]);
    setUser("b@x.com");
    const bHeavy = await getHeavyRotation();
    expect(bHeavy.map((t) => t.id)).toEqual(["t1"]);
  });

  it("favorites: two users can favorite the same track independently (2 rows)", async () => {
    setUser("a@x.com");
    await addFavorite(TRACK);
    setUser("b@x.com");
    await addFavorite(TRACK);

    expect(await db.favorites.count()).toBe(2);
    const aRows = await db.favorites
      .where("userEmail")
      .equals("a@x.com")
      .toArray();
    const bRows = await db.favorites
      .where("userEmail")
      .equals("b@x.com")
      .toArray();
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(1);

    setUser("a@x.com");
    expect(await isFavorite("t1")).toBe(true);
    expect((await getFavorites()).map((t) => t.id)).toEqual(["t1"]);
    setUser("b@x.com");
    expect(await isFavorite("t1")).toBe(true);
    expect((await getFavorites()).map((t) => t.id)).toEqual(["t1"]);
  });

  it("favorites: user B removing their favorite must not delete user A favorite", async () => {
    setUser("a@x.com");
    await addFavorite(TRACK);
    setUser("b@x.com");
    await addFavorite(TRACK);

    setUser("b@x.com");
    await removeFavorite("t1");

    expect(await db.favorites.count()).toBe(1);
    setUser("a@x.com");
    expect(await isFavorite("t1")).toBe(true);
    expect((await getFavorites()).map((t) => t.id)).toEqual(["t1"]);
    setUser("b@x.com");
    expect(await isFavorite("t1")).toBe(false);
  });

  it("folderVisits: visit counts of the same folder stay independent per user", async () => {
    setUser("a@x.com");
    for (let i = 0; i < 3; i++) await recordFolderVisit("f1", "Folder One");
    setUser("b@x.com");
    for (let i = 0; i < 2; i++) await recordFolderVisit("f1", "Folder One");

    const aRow = await db.folderVisits
      .where("userEmail")
      .equals("a@x.com")
      .and((r) => r.id === "f1")
      .first();
    const bRow = await db.folderVisits
      .where("userEmail")
      .equals("b@x.com")
      .and((r) => r.id === "f1")
      .first();
    expect(aRow?.count).toBe(3);
    expect(bRow?.count).toBe(2);
    expect(await db.folderVisits.count()).toBe(2);

    setUser("a@x.com");
    expect(
      (await getMostVisitedFolders()).find(
        (v: FolderVisitEntry) => v.id === "f1",
      )?.count,
    ).toBe(3);
    setUser("b@x.com");
    expect(
      (await getMostVisitedFolders()).find(
        (v: FolderVisitEntry) => v.id === "f1",
      )?.count,
    ).toBe(2);
  });

  it("variant: 3 users playing the same track keep 3 independent play-count rows", async () => {
    for (const user of ["a@x.com", "b@x.com", "c@x.com"]) {
      setUser(user);
      await recordPlay(TRACK);
    }
    setUser("a@x.com");
    await recordPlay(TRACK); // bump A's count to 2

    expect(await db.playCounts.count()).toBe(3);
    expect(
      (await db.playCounts.where("userEmail").equals("a@x.com").first())?.count,
    ).toBe(2);
    expect(
      (await db.playCounts.where("userEmail").equals("b@x.com").first())?.count,
    ).toBe(1);
    expect(
      (await db.playCounts.where("userEmail").equals("c@x.com").first())?.count,
    ).toBe(1);
    expect(
      (await db.recentTracks.where("userEmail").equals("a@x.com").toArray())
        .length,
    ).toBe(1);
  });

  it("variant: the same user playing 2 different tracks keeps both rows", async () => {
    setUser("a@x.com");
    await recordPlay(TRACK);
    await recordPlay(TRACK2);

    const rows = await db.recentTracks
      .where("userEmail")
      .equals("a@x.com")
      .toArray();
    expect(rows.map((r) => r.id).sort()).toEqual(["t1", "t2"]);
    expect(await db.recentTracks.count()).toBe(2);
    expect((await getRecentlyPlayed()).map((t) => t.id)).toEqual(["t2", "t1"]);
  });
});

describe("history watch position (Recent Files resume bar)", () => {
  beforeEach(async () => {
    setUser(null);
    await clearAll();
  });
  afterEach(async () => {
    await clearAll();
    vi.restoreAllMocks();
  });

  it("recordWatchPosition writes the playhead and duration for the row", async () => {
    await recordPlay(TRACK);
    await recordWatchPosition(TRACK.id, 95, 300);

    const row = await db.recentTracks.get(["default", TRACK.id]);
    expect(row?.watchPosition).toBe(95);
    expect(row?.watchDuration).toBe(300);
  });

  it("OVERWRITES: 600s then 420s records 420s (never accumulated, never max)", async () => {
    await recordPlay(TRACK);
    await recordWatchPosition(TRACK.id, 600, 1200);
    await recordWatchPosition(TRACK.id, 420, 1200);

    const row = await db.recentTracks.get(["default", TRACK.id]);
    expect(row?.watchPosition).toBe(420);
    expect(row?.watchDuration).toBe(1200);
  });

  it("is a silent no-op when the row does not exist (never throws)", async () => {
    const captureSpy = vi.spyOn(errorLog, "captureError");
    await expect(
      recordWatchPosition("missing-track", 10, 300),
    ).resolves.toBeUndefined();
    expect(await db.recentTracks.count()).toBe(0);
    expect(captureSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid numbers without writing or throwing", async () => {
    await recordPlay(TRACK);
    await recordWatchPosition(TRACK.id, Number.NaN, 300);
    await recordWatchPosition(TRACK.id, -1, 300);
    await recordWatchPosition(TRACK.id, 10, 0);
    await recordWatchPosition(TRACK.id, 10, Number.POSITIVE_INFINITY);

    const row = await db.recentTracks.get(["default", TRACK.id]);
    expect(row?.watchPosition).toBeUndefined();
    expect(row?.watchDuration).toBeUndefined();
  });

  it("recordPlay CARRIES FORWARD the watch fields across its delete+put", async () => {
    await recordPlay(TRACK);
    await recordWatchPosition(TRACK.id, 123, 456);

    // A replay re-inserts the row (delete + put) — the position must survive.
    await recordPlay(TRACK);

    const row = await db.recentTracks.get(["default", TRACK.id]);
    expect(row?.watchPosition).toBe(123);
    expect(row?.watchDuration).toBe(456);
  });

  it("getRecentlyPlayedWithDates maps the watch fields to each entry", async () => {
    await recordPlay(TRACK);
    await recordPlay(TRACK2);
    await recordWatchPosition(TRACK.id, 250, 1000);

    const entries = await getRecentlyPlayedWithDates();
    const t1 = entries.find((e) => e.track.id === TRACK.id);
    const t2 = entries.find((e) => e.track.id === TRACK2.id);
    expect(t1?.watchPosition).toBe(250);
    expect(t1?.watchDuration).toBe(1000);
    // A track with no recorded position simply carries none.
    expect(t2?.watchPosition).toBeUndefined();
    expect(t2?.watchDuration).toBeUndefined();
  });

  // Sync LWW clock: `watchUpdatedAt` is the ONLY stamp the watch-history merge
  // compares (createdAt is the play time, not the position time). Without it a
  // position written minutes ago looks as fresh as the play itself.
  it("recordWatchPosition stamps watchUpdatedAt with a finite epoch ms", async () => {
    await recordPlay(TRACK);
    const before = Date.now();

    await recordWatchPosition(TRACK.id, 95, 300);

    const row = await db.recentTracks.get(["default", TRACK.id]);
    expect(Number.isFinite(row?.watchUpdatedAt)).toBe(true);
    expect(row?.watchUpdatedAt).toBeGreaterThanOrEqual(before);
    expect(row?.watchUpdatedAt).toBeLessThanOrEqual(Date.now());
  });

  it("recordPlay carries watchUpdatedAt forward across its delete+put", async () => {
    await recordPlay(TRACK);
    await recordWatchPosition(TRACK.id, 123, 456);
    const stamp = (await db.recentTracks.get(["default", TRACK.id]))
      ?.watchUpdatedAt;

    // The row is deleted and re-put on replay; a wiped stamp would make the
    // carried-forward position look newer than it is in the sync merge.
    await recordPlay(TRACK);

    const row = await db.recentTracks.get(["default", TRACK.id]);
    expect(row?.watchUpdatedAt).toBe(stamp);
  });

  it("recordWatchPosition is scoped to the current user email", async () => {
    setUser("a@x.com");
    await recordPlay(TRACK);
    setUser("b@x.com");
    await recordPlay(TRACK);

    await recordWatchPosition(TRACK.id, 30, 300);

    expect(
      (await db.recentTracks.get(["a@x.com", TRACK.id]))?.watchPosition,
    ).toBeUndefined();
    expect(
      (await db.recentTracks.get(["b@x.com", TRACK.id]))?.watchPosition,
    ).toBe(30);
  });
});

describe("history getWatchPositions (bulk read for library views)", () => {
  beforeEach(async () => {
    setUser(null);
    await clearAll();
  });
  afterEach(async () => {
    await clearAll();
    vi.restoreAllMocks();
  });

  it("returns the position+duration of every seeded row in one bulk read", async () => {
    await recordPlay(TRACK);
    await recordPlay(TRACK2);
    await recordWatchPosition(TRACK.id, 30, 120);
    await recordWatchPosition(TRACK2.id, 60, 120);

    const positions = await getWatchPositions([TRACK.id, TRACK2.id]);

    expect(positions.get(TRACK.id)).toEqual({
      watchPosition: 30,
      watchDuration: 120,
    });
    expect(positions.get(TRACK2.id)).toEqual({
      watchPosition: 60,
      watchDuration: 120,
    });
  });

  it("never leaks another user's row", async () => {
    setUser("a@x.com");
    await recordPlay(TRACK);
    await recordWatchPosition(TRACK.id, 30, 120);
    setUser("b@x.com");

    expect((await getWatchPositions([TRACK.id])).size).toBe(0);
  });

  it("omits ids with no row", async () => {
    await recordPlay(TRACK);
    await recordWatchPosition(TRACK.id, 30, 120);

    const positions = await getWatchPositions([TRACK.id, "missing-id"]);

    expect(positions.has("missing-id")).toBe(false);
    expect(positions.get(TRACK.id)).toEqual({
      watchPosition: 30,
      watchDuration: 120,
    });
  });

  it("omits a row that carries a position but no duration", async () => {
    const row: RecentTrackRow = {
      id: TRACK.id,
      track: TRACK,
      userEmail: "default",
      createdAt: Date.now(),
      watchPosition: 42,
    };
    await db.recentTracks.put(row);

    expect((await getWatchPositions([TRACK.id])).size).toBe(0);
  });

  it("empty input (and all-empty ids) yields an empty map without touching IDB", async () => {
    const bulkGetSpy = vi.spyOn(db.recentTracks, "bulkGet");

    expect((await getWatchPositions([])).size).toBe(0);
    expect((await getWatchPositions(["", ""])).size).toBe(0);
    expect(bulkGetSpy).not.toHaveBeenCalled();
  });

  it("logs and returns an empty map when the bulk read rejects (never throws)", async () => {
    const captureSpy = vi.spyOn(errorLog, "captureError");
    vi.spyOn(db.recentTracks, "bulkGet").mockRejectedValueOnce(
      new Error("idb-down"),
    );

    const positions = await getWatchPositions([TRACK.id]);

    expect(positions.size).toBe(0);
    expect(captureSpy).toHaveBeenCalledTimes(1);
    const firstCall = captureSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    const call = firstCall[0] as {
      level: string;
      source: string;
      message: string;
    };
    expect(call.level).toBe("error");
    expect(call.source).toBe("history");
    expect(call.message).toContain("getWatchPositions-failed");
  });
});

describe("history mixed sources + stable identity", () => {
  beforeEach(async () => {
    setUser(null);
    await clearAll();
  });
  afterEach(async () => {
    await clearAll();
  });

  const telegramTrack = (id = "same"): Track => ({
    id,
    title: "Telegram Song",
    artist: "TG Artist",
    streamUrl: "",
    source: "telegram",
    originalName: "tg.flac",
  });
  const driveTrack = (id = "same"): Track => ({
    id,
    title: "Drive Song",
    artist: "Drive Artist",
    streamUrl: "x",
    source: "google",
  });

  it("records and lists Drive + Telegram tracks separately even when raw ids collide", async () => {
    await recordPlay(driveTrack());
    await recordPlay(telegramTrack());
    await recordPlay(telegramTrack());

    const recents = await getRecentlyPlayedWithDates();
    expect(recents.map((e) => [e.track.id, e.track.source])).toEqual([
      ["same", "telegram"],
      ["same", "google"],
    ]);
    const counts = await db.playCounts
      .where("userEmail")
      .equals("default")
      .toArray();
    expect(
      counts
        .map((r) => [r.id, r.count, r.track.source] as const)
        .sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual([
      ["same", 1, "google"],
      ["telegram:same", 2, "telegram"],
    ]);

    const heavy = await getHeavyRotation();
    expect(heavy.map((t) => [t.id, t.source])).toEqual([
      ["same", "telegram"],
      ["same", "google"],
    ]);
  });

  it("updates the watch position of only the matching source when ids collide", async () => {
    const drive = driveTrack();
    const tg = telegramTrack();
    await recordPlay(drive);
    await recordPlay(tg);

    await recordWatchPosition("same", 10, 100, "google");
    await recordWatchPosition("same", 55, 200, "telegram");

    expect(await db.recentTracks.get(["default", "same"])).toMatchObject({
      watchPosition: 10,
      watchDuration: 100,
    });
    expect(
      await db.recentTracks.get(["default", "telegram:same"]),
    ).toMatchObject({
      watchPosition: 55,
      watchDuration: 200,
    });
    // The raw-id read used by legacy callers still resolves the Telegram row
    // when no Drive row owns that raw key.
    await db.playCounts.clear();
    await db.recentTracks.clear();
    await recordPlay(telegramTrack("-1001:9"));
    await recordWatchPosition("-1001:9", 42, 180);
    const positions = await getWatchPositions(["-1001:9"]);
    expect(positions.get("-1001:9")).toEqual({
      watchPosition: 42,
      watchDuration: 180,
    });
  });

  it("shared tracks use the raw Drive identity key and legacy shared: rows stay readable", async () => {
    const shared: Track = {
      ...driveTrack("shared-same"),
      source: "shared",
      title: "Shared Song",
    };
    await recordPlay(shared);
    await recordPlay(driveTrack("shared-same"));
    expect(await db.recentTracks.count()).toBe(1);
    expect(await db.recentTracks.get(["default", "shared-same"])).toBeDefined();

    await recordWatchPosition("shared-same", 40, 120, "shared");
    expect(await db.recentTracks.get(["default", "shared-same"])).toMatchObject(
      { watchPosition: 40, watchDuration: 120 },
    );

    // A row written before the shared->raw migration must remain readable and
    // writable by a shared-source caller.
    await db.recentTracks.put({
      id: "shared:legacy-shared",
      userEmail: "default",
      createdAt: Date.now(),
      track: { ...shared, id: "legacy-shared" },
      watchPosition: 10,
      watchDuration: 100,
    });
    expect(
      (await getWatchPositions(["legacy-shared"])).get("legacy-shared"),
    ).toEqual({ watchPosition: 10, watchDuration: 100 });
    await recordWatchPosition("legacy-shared", 55, 200, "shared");
    expect(
      await db.recentTracks.get(["default", "shared:legacy-shared"]),
    ).toMatchObject({ watchPosition: 55, watchDuration: 200 });
  });

  it("keeps old tracks without source on the legacy google identity", async () => {
    const legacy: Track = {
      id: "old-1",
      title: "Old Song",
      artist: "",
      streamUrl: "x",
    };
    await recordPlay(legacy);
    await recordPlay({ ...legacy, source: "google", title: "Google Song" });
    expect(await db.recentTracks.count()).toBe(1);
    const recents = await getRecentlyPlayed();
    expect(recents).toHaveLength(1);
    expect(recents[0]?.id).toBe("old-1");
  });
});
