import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import {
  clearStpEpisodes,
  getStpShow,
  getStpSyncState,
  listStpShowEpisodes,
  listStpShows,
  saveStpShow,
  saveStpShows,
  stpShowScope,
} from "./sieutamphimIndex";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

beforeEach(async () => {
  vi.clearAllMocks();
  await Dexie.delete(DB_NAME);
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
});

describe("sieutamphimIndex Dexie helpers", () => {
  it("saves shows for one account, deletes stale rows, and preserves coverPath", async () => {
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "show-a",
      title: "Old A",
      url: "/old-a",
      poster: "/old-poster",
      coverPath: "C:\\covers\\a.webp",
      updatedAt: 1,
    });
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "stale",
      title: "Stale",
      updatedAt: 1,
    });
    await db.stpShows.put({
      accountId: "other@example.com",
      slug: "other",
      title: "Other",
      updatedAt: 1,
    });

    await saveStpShows(ACCOUNT, [
      {
        slug: "show-a",
        title: "New A",
        url: "/xem-phim/show-a/",
        poster: "/posters/a.webp",
        lastmod: "2026-12-01",
      },
      { slug: "show-b", title: "Show B", url: "/xem-phim/show-b/" },
    ]);

    const rows = await listStpShows(ACCOUNT);
    expect(rows.map((row) => row.slug).sort()).toEqual(["show-a", "show-b"]);
    expect(rows.find((row) => row.slug === "show-a")).toMatchObject({
      title: "New A",
      url: "/xem-phim/show-a/",
      poster: "/posters/a.webp",
      lastmod: "2026-12-01",
      coverPath: "C:\\covers\\a.webp",
    });
    expect((await listStpShows("other@example.com")).map((r) => r.slug)).toEqual(
      ["other"],
    );
    const sync = await getStpSyncState(ACCOUNT, "shows");
    expect(sync?.scope).toBe("shows");
    expect(typeof sync?.lastSyncedAt).toBe("number");
  });

  it("saveStpShow upserts show, replaces episodes for that show, and keeps other shows", async () => {
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "show-a",
      title: "Old A",
      coverPath: "C:\\covers\\a.webp",
      updatedAt: 1,
    });
    await db.stpEpisodes.bulkPut([
      {
        accountId: ACCOUNT,
        showSlug: "show-a",
        ep: "old",
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        showSlug: "show-b",
        ep: "1",
        servers: ["kp"],
        hasHx: false,
        hasKp: true,
        updatedAt: 1,
      },
    ]);

    await saveStpShow(ACCOUNT, {
      slug: "show-a",
      title: "New A",
      url: "/xem-phim/show-a/",
      poster: "/posters/a.webp",
      episodes: [
        {
          ep: "1",
          label: "Tập 1",
          servers: ["hx", "kp"],
          hasHx: true,
          hasKp: true,
        },
        {
          ep: "2",
          servers: ["hx"],
          hasHx: true,
          hasKp: false,
        },
      ],
    });

    const show = await getStpShow(ACCOUNT, "show-a");
    expect(show).toMatchObject({
      title: "New A",
      url: "/xem-phim/show-a/",
      poster: "/posters/a.webp",
      coverPath: "C:\\covers\\a.webp",
    });
    const episodes = await listStpShowEpisodes(ACCOUNT, "show-a");
    expect(episodes.map((row) => row.ep).sort()).toEqual(["1", "2"]);
    expect(episodes.find((row) => row.ep === "1")).toMatchObject({
      label: "Tập 1",
      servers: ["hx", "kp"],
      hasHx: true,
      hasKp: true,
    });
    expect(
      (await listStpShowEpisodes(ACCOUNT, "show-b")).map((row) => row.ep),
    ).toEqual(["1"]);
    expect(await getStpSyncState(ACCOUNT, stpShowScope("show-a"))).not.toBeNull();
  });

  it("clearStpEpisodes removes only that account+show rows", async () => {
    await db.stpEpisodes.bulkPut([
      {
        accountId: ACCOUNT,
        showSlug: "show-a",
        ep: "1",
        servers: [],
        hasHx: false,
        hasKp: false,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        showSlug: "show-b",
        ep: "1",
        servers: [],
        hasHx: false,
        hasKp: false,
        updatedAt: 1,
      },
    ]);
    await clearStpEpisodes(ACCOUNT, "show-a");
    expect(await listStpShowEpisodes(ACCOUNT, "show-a")).toEqual([]);
    expect(await listStpShowEpisodes(ACCOUNT, "show-b")).toHaveLength(1);
  });
});
