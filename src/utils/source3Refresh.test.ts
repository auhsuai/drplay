// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  ensureSource3ShowFresh,
  ensureSource3ShowsFresh,
  isSource3CacheStale,
  SOURCE3_CACHE_TTL_MS,
} from "./source3Refresh";
import {
  listSource3ServerEpisodes,
  listSource3Shows,
  saveSource3Shows,
} from "./source3Index";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./source3Api", () => ({
  source3ListShows: vi.fn(),
  source3FetchShow: vi.fn(),
}));

import { source3FetchShow, source3ListShows } from "./source3Api";

const mockedList = vi.mocked(source3ListShows);
const mockedFetchShow = vi.mocked(source3FetchShow);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";
const SHOW_ID = "vs3_1234567890abcdef12345678";

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await Dexie.delete(DB_NAME);
  setHhpandaGateEnabled(false);
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
  localStorage.clear();
});

describe("source3Refresh", () => {
  it("does nothing while the shared gate is off", async () => {
    await expect(ensureSource3ShowsFresh(ACCOUNT)).resolves.toEqual({ ok: true, fetched: false });
    await expect(ensureSource3ShowFresh(ACCOUNT, SHOW_ID)).resolves.toEqual({ ok: true, fetched: false });
    expect(mockedList).not.toHaveBeenCalled();
    expect(mockedFetchShow).not.toHaveBeenCalled();
  });

  it("fetches stores once, honors TTL, force bypasses, keeps cache on failure", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    mockedList.mockResolvedValue([{ slug: SHOW_ID, title: "Dragon Ball", hasCover: true }]);
    expect(isSource3CacheStale(null, now)).toBe(true);
    await expect(ensureSource3ShowsFresh(ACCOUNT, { now })).resolves.toEqual({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(1);
    expect((await listSource3Shows(ACCOUNT)).map((row) => row.slug)).toEqual([SHOW_ID]);
    await expect(ensureSource3ShowsFresh(ACCOUNT, { now: now + 1 })).resolves.toEqual({ ok: true, fetched: false });
    await expect(ensureSource3ShowsFresh(ACCOUNT, { now: now + 1, force: true })).resolves.toEqual({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(2);
    await expect(ensureSource3ShowsFresh(ACCOUNT, { now: now + SOURCE3_CACHE_TTL_MS + 1000 })).resolves.toEqual({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(3);

    mockedList.mockRejectedValueOnce(new Error("network down"));
    await expect(ensureSource3ShowsFresh(ACCOUNT, { force: true })).resolves.toEqual({ ok: false, fetched: false });
    expect((await listSource3Shows(ACCOUNT)).map((row) => row.slug)).toEqual([SHOW_ID]);
  });

  it("recovers unknown show once and saves detail", async () => {
    setHhpandaGateEnabled(true);
    mockedFetchShow
      .mockRejectedValueOnce({ kind: "unknown_show" })
      .mockResolvedValueOnce({
        slug: SHOW_ID,
        title: "Dragon Ball",
        categories: [],
        countries: [],
        hasCover: true,
        servers: [{ key: "kk:vietsub", label: "KK - Vietsub", kind: "hls", episodeCount: 1 }],
        episodes: [
          {
            key: "11",
            label: "Tập 11",
            choices: [
              {
                id: "ve3_abcdef1234567890abcdef12",
                serverKey: "kk:vietsub",
                serverLabel: "KK - Vietsub",
                kind: "hls",
                playable: true,
              },
            ],
          },
        ],
      });
    mockedList.mockResolvedValue([{ slug: SHOW_ID, title: "Dragon Ball" }]);
    await expect(ensureSource3ShowFresh(ACCOUNT, SHOW_ID)).resolves.toEqual({ ok: true, fetched: true });
    expect(mockedFetchShow).toHaveBeenCalledTimes(2);
    expect(mockedList).toHaveBeenCalledTimes(1);
    expect(
      (await listSource3ServerEpisodes(ACCOUNT, SHOW_ID, "kk:vietsub")).map((row) => row.epKey),
    ).toEqual(["11"]);
  });

  it("marks invalid ids unopenable", async () => {
    setHhpandaGateEnabled(true);
    await saveSource3Shows(ACCOUNT, [{ slug: SHOW_ID, title: "Dragon Ball" }]);
    await db.source3Shows.put({
      accountId: ACCOUNT,
      slug: SHOW_ID,
      title: "Dragon Ball",
      unopenable: true,
      updatedAt: 1,
    });
    await expect(ensureSource3ShowFresh(ACCOUNT, SHOW_ID)).resolves.toEqual({
      ok: false,
      fetched: false,
      reason: "unopenable",
    });
    expect(mockedFetchShow).not.toHaveBeenCalled();
  });
});
