import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { DB_NAME } from "../db/dbTestUtils";
import {
  getStpShow,
  saveStpShow,
  saveStpShows,
  updateStpShowCoverPath,
  upsertStpShowSummary,
} from "./sieutamphimIndex";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const ACCOUNT = "me@example.com";
const COVER = "C:\\data\\stp-covers\\show-a.webp";

beforeEach(async () => {
  vi.clearAllMocks();
  await Dexie.delete(DB_NAME);
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
});

describe("sieutamphimIndex coverPath persistence", () => {
  it("updates coverPath only on an existing row and never creates rows", async () => {
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "show-a",
      title: "Show A",
      poster: "/posters/a.webp",
      updatedAt: 1,
    });

    await updateStpShowCoverPath(ACCOUNT, "show-a", COVER);
    expect(await getStpShow(ACCOUNT, "show-a")).toMatchObject({
      slug: "show-a",
      title: "Show A",
      poster: "/posters/a.webp",
      coverPath: COVER,
    });

    await updateStpShowCoverPath(ACCOUNT, "missing", COVER);
    expect(await getStpShow(ACCOUNT, "missing")).toBeNull();
    expect(await db.stpShows.count()).toBe(1);

    // Blank paths are a no-op.
    await updateStpShowCoverPath(ACCOUNT, "show-a", "   ");
    expect((await getStpShow(ACCOUNT, "show-a"))?.coverPath).toBe(COVER);
  });

  it("upsertStpShowSummary inserts/updates a row with coverPath and no sync marker", async () => {
    await upsertStpShowSummary(ACCOUNT, {
      slug: "show-a",
      title: "Show A",
      url: "/xem-phim/show-a/",
      poster: "/posters/a.webp",
      coverPath: COVER,
    });
    expect(await getStpShow(ACCOUNT, "show-a")).toMatchObject({
      slug: "show-a",
      title: "Show A",
      url: "/xem-phim/show-a/",
      poster: "/posters/a.webp",
      coverPath: COVER,
    });
    expect(await db.stpSync.get([ACCOUNT, "show:show-a"])).toBeUndefined();

    // A later summary without a coverPath keeps the stored one.
    await upsertStpShowSummary(ACCOUNT, {
      slug: "show-a",
      title: "Show A Updated",
      url: "/xem-phim/show-a/",
    });
    expect(await getStpShow(ACCOUNT, "show-a")).toMatchObject({
      title: "Show A Updated",
      url: "/xem-phim/show-a/",
      poster: "/posters/a.webp",
      coverPath: COVER,
    });
  });

  it("saveStpShows and saveStpShow preserve coverPath through refreshes", async () => {
    await upsertStpShowSummary(ACCOUNT, {
      slug: "show-a",
      title: "Show A",
      url: "/xem-phim/show-a/",
      poster: "/posters/a.webp",
      coverPath: COVER,
    });

    await saveStpShows(ACCOUNT, [
      {
        slug: "show-a",
        title: "Show A refreshed",
        url: "/xem-phim/show-a/",
        poster: "/posters/a-v2.webp",
        lastmod: "2026-12-27T10:31:04Z",
      },
    ]);
    expect(await getStpShow(ACCOUNT, "show-a")).toMatchObject({
      title: "Show A refreshed",
      poster: "/posters/a-v2.webp",
      coverPath: COVER,
    });

    await saveStpShow(ACCOUNT, {
      slug: "show-a",
      title: "Show A detail",
      url: "/xem-phim/show-a/",
      poster: "/posters/a-v3.webp",
      episodes: [],
    });
    expect(await getStpShow(ACCOUNT, "show-a")).toMatchObject({
      title: "Show A detail",
      poster: "/posters/a-v3.webp",
      coverPath: COVER,
    });
  });
});
