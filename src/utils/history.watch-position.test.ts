// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { db } from "../db/db";
import { recordPlay, recordWatchPosition, getRecentlyPlayedWithDates } from "./history";
import * as errorLog from "./errorLog";
import { TRACK, TRACK2, setUser, clearAll } from "./testUtils";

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
