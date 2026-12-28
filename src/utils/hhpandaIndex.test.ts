// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/db";
import { DB_NAME } from "../db/dbTestUtils";
import type { HhpandaShowDetail, HhpandaShowSummary } from "./hhpandaApi";
import {
  HHPANDA_SHOWS_SCOPE,
  applyHhpandaShowUpdate,
  getHhpandaShow,
  getHhpandaSyncState,
  hhpandaShowScope,
  listHhpandaShowEpisodes,
  listHhpandaShows,
  saveHhpandaShow,
  saveHhpandaShows,
  updateHhpandaShowCoverPath,
  upsertHhpandaShowSummary,
} from "./hhpandaIndex";

const ACCOUNT_A = "me@example.com";
const ACCOUNT_B = "other@example.com";

function summary(
  slug: string,
  overrides: Partial<HhpandaShowSummary> = {},
): HhpandaShowSummary {
  return {
    slug,
    title: slug,
    url: `https://hhpanda.st/${slug}`,
    ...overrides,
  };
}

function detail(slug: string): HhpandaShowDetail {
  return {
    slug,
    title: `Title ${slug}`,
    url: `https://hhpanda.st/${slug}`,
    postId: "59",
    episodes: [
      {
        postId: "59",
        ep: "tap-1",
        sv: 1,
        href: "https://hhpanda.st/watch-x/tap-1-sv1.html",
        label: "Tập 1",
      },
      {
        postId: "60",
        ep: "tap-1",
        sv: 2,
        href: "https://hhpanda.st/watch-x/tap-1-sv2.html",
        label: "Tập 1",
      },
    ],
  };
}

beforeEach(async () => {
  localStorage.clear();
  await db.hhpandaShows.clear();
  await db.hhpandaEpisodes.clear();
  await db.hhpandaSync.clear();
});

afterEach(async () => {
  await db.hhpandaShows.clear();
  await db.hhpandaEpisodes.clear();
  await db.hhpandaSync.clear();
  await Dexie.delete(DB_NAME).catch(() => undefined);
});

describe("hhpandaIndex (Dexie v20 cache)", () => {
  it("saves and lists shows scoped per account, prunes removed shows and records sync", async () => {
    await saveHhpandaShows(ACCOUNT_A, [
      summary("a", { title: "A", postId: 1, modified: "2026-01-01T00:00:00" }),
      summary("b", { title: "B" }),
    ]);
    await saveHhpandaShows(ACCOUNT_B, [summary("b", { title: "B other" })]);

    const listA = await listHhpandaShows(ACCOUNT_A);
    expect(listA.map((row) => row.slug).sort()).toEqual(["a", "b"]);
    expect(listA.find((row) => row.slug === "a")).toMatchObject({
      title: "A",
      postId: 1,
      modified: "2026-01-01T00:00:00",
    });
    const listB = await listHhpandaShows(ACCOUNT_B);
    expect(listB).toHaveLength(1);
    expect(listB[0]?.title).toBe("B other");

    const sync = await getHhpandaSyncState(ACCOUNT_A, HHPANDA_SHOWS_SCOPE);
    expect(sync?.lastSyncedAt).toBeGreaterThan(0);

    await saveHhpandaShows(ACCOUNT_A, [summary("c", { title: "C" })]);
    const pruned = await listHhpandaShows(ACCOUNT_A);
    expect(pruned.map((row) => row.slug)).toEqual(["c"]);
    expect((await listHhpandaShows(ACCOUNT_B)).map((row) => row.slug)).toEqual([
      "b",
    ]);
  });

  it("saves show detail episodes and replaces them on refetch", async () => {
    await saveHhpandaShows(ACCOUNT_A, [
      summary("x", { title: "List Title", modified: "2026-02-02T00:00:00" }),
    ]);
    await saveHhpandaShow(ACCOUNT_A, detail("x"));

    let rows = await listHhpandaShowEpisodes(ACCOUNT_A, "x");
    expect(rows.map((row) => `${row.ep}:${String(row.sv)}`).sort()).toEqual([
      "tap-1:1",
      "tap-1:2",
    ]);
    const show = await getHhpandaShow(ACCOUNT_A, "x");
    expect(show?.title).toBe("Title x");
    expect(show?.modified).toBe("2026-02-02T00:00:00");
    const sync = await getHhpandaSyncState(ACCOUNT_A, hhpandaShowScope("x"));
    expect(sync?.lastSyncedAt).toBeGreaterThan(0);

    await saveHhpandaShow(ACCOUNT_A, {
      ...detail("x"),
      episodes: [
        {
          postId: "70",
          ep: "tap-2",
          sv: 1,
          href: "https://hhpanda.st/watch-x/tap-2-sv1.html",
        },
      ],
    });
    rows = await listHhpandaShowEpisodes(ACCOUNT_A, "x");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ep: "tap-2", sv: 1, postId: "70" });
    expect(await listHhpandaShowEpisodes(ACCOUNT_B, "x")).toEqual([]);
  });

  it("upserts a search-result show without marking the show scope synced", async () => {
    await upsertHhpandaShowSummary(
      ACCOUNT_A,
      summary("tien-nghich", {
        title: "Tiên Nghịch",
        postId: 17625,
        thumbnail: "https://img/thumb.jpg",
        modified: "2026-10-04T17:09:34",
      }),
    );

    const show = await getHhpandaShow(ACCOUNT_A, "tien-nghich");
    expect(show).toMatchObject({
      title: "Tiên Nghịch",
      url: "https://hhpanda.st/tien-nghich",
      postId: 17625,
      thumbnail: "https://img/thumb.jpg",
      modified: "2026-10-04T17:09:34",
    });
    expect(show?.updatedAt).toBeGreaterThan(0);
    // No sync marker: opening the show folder must still fetch its episodes.
    expect(
      await getHhpandaSyncState(ACCOUNT_A, hhpandaShowScope("tien-nghich")),
    ).toBeNull();
    expect(await getHhpandaShow(ACCOUNT_B, "tien-nghich")).toBeNull();
  });

  it("upsert keeps cached optional metadata and episodes when the summary omits them", async () => {
    await db.hhpandaShows.put({
      accountId: ACCOUNT_A,
      slug: "x",
      title: "Old",
      url: "https://hhpanda.st/x",
      postId: 9,
      thumbnail: "https://img/old.jpg",
      enName: "Old EN",
      modified: "2026-01-01T00:00:00",
      updatedAt: 1,
    });
    await db.hhpandaEpisodes.put({
      accountId: ACCOUNT_A,
      showSlug: "x",
      ep: "tap-1",
      sv: 1,
      postId: "59",
      href: "https://hhpanda.st/watch-x/tap-1-sv1.html",
      updatedAt: 1,
    });
    await db.hhpandaSync.put({
      accountId: ACCOUNT_A,
      scope: hhpandaShowScope("x"),
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });

    await upsertHhpandaShowSummary(
      ACCOUNT_A,
      summary("x", { title: "Fresh Title" }),
    );

    const show = await getHhpandaShow(ACCOUNT_A, "x");
    expect(show).toMatchObject({
      title: "Fresh Title",
      postId: 9,
      thumbnail: "https://img/old.jpg",
      enName: "Old EN",
      modified: "2026-01-01T00:00:00",
    });
    expect(await listHhpandaShowEpisodes(ACCOUNT_A, "x")).toHaveLength(1);
    expect(
      await getHhpandaSyncState(ACCOUNT_A, hhpandaShowScope("x")),
    ).not.toBeNull();
  });

  it("keeps the permanent coverPath across refreshes, upserts and detail saves", async () => {
    const coverPath = "C:\\data\\hhpanda-covers\\x.jpg";
    await db.hhpandaShows.put({
      accountId: ACCOUNT_A,
      slug: "x",
      title: "Old",
      url: "https://hhpanda.st/x",
      thumbnail: "https://hhpanda.st/old.jpg",
      coverPath,
      updatedAt: 1,
    });

    await saveHhpandaShows(ACCOUNT_A, [
      summary("x", {
        title: "Fresh",
        thumbnail: "https://hhpanda.st/new.jpg",
      }),
    ]);
    expect(await getHhpandaShow(ACCOUNT_A, "x")).toMatchObject({
      title: "Fresh",
      coverPath,
    });

    await saveHhpandaShow(ACCOUNT_A, detail("x"));
    expect((await getHhpandaShow(ACCOUNT_A, "x"))?.coverPath).toBe(coverPath);

    await upsertHhpandaShowSummary(
      ACCOUNT_A,
      summary("x", { title: "Search title" }),
    );
    expect((await getHhpandaShow(ACCOUNT_A, "x"))?.coverPath).toBe(coverPath);

    const updated = await applyHhpandaShowUpdate(
      ACCOUNT_A,
      summary("x", { title: "Updated" }),
      { ...detail("x"), thumbnail: "https://hhpanda.st/detail.jpg" },
    );
    expect(updated.newEpisodes).toBeGreaterThanOrEqual(0);
    expect(await getHhpandaShow(ACCOUNT_A, "x")).toMatchObject({
      title: "Updated",
      coverPath,
    });
  });

  it("updates coverPath only for existing rows and backfills thumbnails from show detail", async () => {
    await updateHhpandaShowCoverPath(
      ACCOUNT_A,
      "khong-ton-tai",
      "C:\\data\\missing.jpg",
    );
    expect(await getHhpandaShow(ACCOUNT_A, "khong-ton-tai")).toBeNull();

    await saveHhpandaShows(ACCOUNT_A, [summary("x", { title: "Old list" })]);
    await updateHhpandaShowCoverPath(
      ACCOUNT_A,
      "x",
      "C:\\data\\hhpanda-covers\\x.jpg",
    );
    expect((await getHhpandaShow(ACCOUNT_A, "x"))?.coverPath).toBe(
      "C:\\data\\hhpanda-covers\\x.jpg",
    );

    // A show cached by an old list (no thumbnail) gets it from fetch_show.
    await saveHhpandaShows(ACCOUNT_A, [summary("y", { title: "Y" })]);
    expect((await getHhpandaShow(ACCOUNT_A, "y"))?.thumbnail).toBeUndefined();
    await saveHhpandaShow(ACCOUNT_A, {
      ...detail("y"),
      thumbnail: "https://hhpanda.st/wp-content/uploads/y.jpg",
    });
    expect((await getHhpandaShow(ACCOUNT_A, "y"))?.thumbnail).toBe(
      "https://hhpanda.st/wp-content/uploads/y.jpg",
    );

    // applyHhpandaShowUpdate also backfills from the fetched detail page.
    await saveHhpandaShows(ACCOUNT_A, [summary("z", { title: "Z" })]);
    await applyHhpandaShowUpdate(ACCOUNT_A, summary("z", { title: "Z" }), {
      ...detail("z"),
      thumbnail: "https://hhpanda.st/wp-content/uploads/z.jpg",
    });
    expect((await getHhpandaShow(ACCOUNT_A, "z"))?.thumbnail).toBe(
      "https://hhpanda.st/wp-content/uploads/z.jpg",
    );
  });
});
