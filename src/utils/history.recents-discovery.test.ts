// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { db } from "../db/db";
import type { MetadataCacheRow } from "../db/db";
import type { PlayCountEntry, FolderVisitEntry } from "./history";
import { recordPlay, getRecentlyPlayed, getRecentlyPlayedWithDates, getHeavyRotation, getRandomDiscoveries, recordFolderVisit, getMostVisitedFolders } from "./history";
import { TRACK, TRACK2, setUser, metaPrefix, metaKey, clearAll } from "./testUtils";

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
});
