import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import {
  getSource3Show,
  getSource3SyncState,
  listSource3ServerEpisodes,
  listSource3Servers,
  listSource3Shows,
  markSource3ShowUnopenable,
  saveSource3Show,
  saveSource3Shows,
  source3ShowScope,
  upsertSource3ShowSummary,
} from "./source3Index";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";
const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_A = "ve3_aaaaaaaaaaaaaaaaaaaaaaaa";
const EPISODE_B = "ve3_bbbbbbbbbbbbbbbbbbbbbbbb";

beforeEach(async () => {
  vi.clearAllMocks();
  await Dexie.delete(DB_NAME);
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
});

describe("source3Index Dexie helpers", () => {
  it("saves shows, deletes stale rows and preserves coverPath", async () => {
    await db.source3Shows.bulkPut([
      {
        accountId: ACCOUNT,
        slug: SHOW_ID,
        title: "Old",
        coverPath: "C:\\covers\\x.webp",
        updatedAt: 1,
      },
      { accountId: ACCOUNT, slug: "vs3_ffffffffffffffffffffffff", title: "Stale", updatedAt: 1 },
      { accountId: "other@example.com", slug: "vs3_eeeeeeeeeeeeeeeeeeeeeeee", title: "Other", updatedAt: 1 },
    ]);
    await saveSource3Shows(ACCOUNT, [
      {
        slug: SHOW_ID,
        title: "New Title",
        originTitle: "Origin",
        year: 1986,
        episodeBadge: "167 tập",
        langBadge: "Vietsub",
        hasCover: true,
      },
    ]);
    const rows = await listSource3Shows(ACCOUNT);
    expect(rows.map((row) => row.slug)).toEqual([SHOW_ID]);
    expect(rows[0]).toMatchObject({
      title: "New Title",
      originTitle: "Origin",
      year: 1986,
      episodeBadge: "167 tập",
      langBadge: "Vietsub",
      hasCover: true,
      coverPath: "C:\\covers\\x.webp",
    });
    expect((await listSource3Shows("other@example.com")).map((row) => row.slug)).toEqual([
      "vs3_eeeeeeeeeeeeeeeeeeeeeeee",
    ]);
    expect((await getSource3SyncState(ACCOUNT, "shows"))?.scope).toBe("shows");
  });

  it("saveSource3Show splits servers/episodes and preserves other shows", async () => {
    await db.source3Shows.put({
      accountId: ACCOUNT,
      slug: SHOW_ID,
      title: "Old",
      coverPath: "C:\\covers\\x.webp",
      updatedAt: 1,
    });
    await saveSource3Show(ACCOUNT, {
      slug: SHOW_ID,
      title: "Dragon Ball",
      categories: [],
      countries: [],
      hasCover: true,
      servers: [
        { key: "kk:vietsub", label: "KK - Vietsub", kind: "hls", episodeCount: 2 },
        { key: "kk:long-tieng", label: "KK - Lồng Tiếng", kind: "hls", episodeCount: 1 },
      ],
      episodes: [
        {
          key: "1",
          label: "Tập 1",
          choices: [
            {
              id: EPISODE_A,
              serverKey: "kk:vietsub",
              serverLabel: "KK - Vietsub",
              kind: "hls",
              playable: true,
            },
            {
              id: EPISODE_B,
              serverKey: "kk:long-tieng",
              serverLabel: "KK - Lồng Tiếng",
              kind: "hls",
              playable: true,
            },
          ],
        },
      ],
    });
    expect(await getSource3Show(ACCOUNT, SHOW_ID)).toMatchObject({
      title: "Dragon Ball",
      coverPath: "C:\\covers\\x.webp",
    });
    expect((await listSource3Servers(ACCOUNT, SHOW_ID)).map((row) => row.serverKey).sort()).toEqual([
      "kk:long-tieng",
      "kk:vietsub",
    ]);
    const vietsub = await listSource3ServerEpisodes(ACCOUNT, SHOW_ID, "kk:vietsub");
    expect(vietsub).toHaveLength(1);
    expect(vietsub[0]).toMatchObject({
      epKey: "1",
      label: "Tập 1",
      choices: [{ id: EPISODE_A }],
    });
    expect(await getSource3SyncState(ACCOUNT, source3ShowScope(SHOW_ID))).not.toBeNull();

    await markSource3ShowUnopenable(ACCOUNT, SHOW_ID);
    expect((await getSource3Show(ACCOUNT, SHOW_ID))?.unopenable).toBe(true);
    expect((await listSource3Servers(ACCOUNT, SHOW_ID)).every((row) => row.unopenable === true)).toBe(true);
    expect((await listSource3ServerEpisodes(ACCOUNT, SHOW_ID, "kk:vietsub"))[0]?.unopenable).toBe(true);

    await saveSource3Shows(ACCOUNT, [{ slug: SHOW_ID, title: "Dragon Ball", hasCover: true }]);
    await upsertSource3ShowSummary(ACCOUNT, {
      slug: SHOW_ID,
      title: "Updated",
      hasCover: true,
      coverPath: "C:\\covers\\new.webp",
    });
    expect(await getSource3Show(ACCOUNT, SHOW_ID)).toMatchObject({
      title: "Updated",
      coverPath: "C:\\covers\\new.webp",
    });
  });
});
