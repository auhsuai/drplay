// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { db } from "../db/db";
import type { Track } from "../types";
import { recordPlay, recordWatchPosition, getRecentlyPlayed, getRecentlyPlayedWithDates, getHeavyRotation, getWatchPositions } from "./history";
import { setUser, clearAll } from "./testUtils";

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
