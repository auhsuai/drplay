// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { db } from "../db/db";
import type { RecentTrackRow } from "../db/db";
import { recordPlay, recordWatchPosition, getWatchPositions } from "./history";
import * as errorLog from "./errorLog";
import { TRACK, TRACK2, setUser, clearAll } from "./testUtils";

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
