// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  ensureStpShowFresh,
  ensureStpShowsFresh,
  isStpCacheStale,
  STP_CACHE_TTL_MS,
} from "./sieutamphimRefresh";
import {
  listStpShowEpisodes,
  listStpShows,
  saveStpShows,
} from "./sieutamphimIndex";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./sieutamphimApi", () => ({
  sieutamphimListShows: vi.fn(),
  sieutamphimFetchShow: vi.fn(),
}));

import {
  sieutamphimFetchShow,
  sieutamphimListShows,
} from "./sieutamphimApi";

const mockedList = vi.mocked(sieutamphimListShows);
const mockedFetchShow = vi.mocked(sieutamphimFetchShow);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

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

describe("sieutamphimRefresh", () => {
  it("does nothing while the shared gate is off", async () => {
    const result = await ensureStpShowsFresh(ACCOUNT);
    expect(result).toEqual({ ok: true, fetched: false });
    const show = await ensureStpShowFresh(ACCOUNT, "vs2_aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(show).toEqual({ ok: true, fetched: false });
    expect(mockedList).not.toHaveBeenCalled();
    expect(mockedFetchShow).not.toHaveBeenCalled();
  });

  it("fetches stores once, honors TTL, and force bypasses TTL", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    mockedList.mockResolvedValue([
      { slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa", title: "Show A" },
    ]);

    expect(isStpCacheStale(null, now)).toBe(true);
    const first = await ensureStpShowsFresh(ACCOUNT, { now });
    expect(first).toEqual({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(1);
    expect((await listStpShows(ACCOUNT)).map((r) => r.slug)).toEqual([
      "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
    ]);

    const second = await ensureStpShowsFresh(ACCOUNT, { now: now + 1 });
    expect(second).toEqual({ ok: true, fetched: false });
    expect(mockedList).toHaveBeenCalledTimes(1);

    const forced = await ensureStpShowsFresh(ACCOUNT, {
      now: now + 1,
      force: true,
    });
    expect(forced).toEqual({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(2);

    const stale = await ensureStpShowsFresh(ACCOUNT, {
      now: now + STP_CACHE_TTL_MS + 1000,
    });
    expect(stale).toEqual({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(3);
  });

  it("dedupes concurrent in-flight refreshes per account+scope", async () => {
    setHhpandaGateEnabled(true);
    let resolveList: (value: Awaited<ReturnType<typeof sieutamphimListShows>>) => void =
      () => undefined;
    mockedList.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );
    const first = ensureStpShowsFresh(ACCOUNT);
    const second = ensureStpShowsFresh(ACCOUNT);
    await vi.waitFor(() => {
      expect(mockedList).toHaveBeenCalledTimes(1);
    });
    resolveList([{ slug: "a", title: "A" }]);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, fetched: true },
      { ok: true, fetched: true },
    ]);
  });

  it("keeps cached rows when refresh fails and reports ok=false", async () => {
    setHhpandaGateEnabled(true);
    await saveStpShows(ACCOUNT, [
      { slug: "kept", title: "Kept" },
    ]);
    mockedList.mockRejectedValue(new Error("network down"));
    const result = await ensureStpShowsFresh(ACCOUNT, { force: true });
    expect(result).toEqual({ ok: false, fetched: false });
    expect((await listStpShows(ACCOUNT)).map((r) => r.slug)).toEqual(["kept"]);
  });

  it("does not fetch_show for an unopenable show row and keeps the row", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: showId,
      title: "Show B",
      unopenable: true,
      updatedAt: 1,
    });
    const result = await ensureStpShowFresh(ACCOUNT, showId);
    expect(result).toEqual({
      ok: false,
      fetched: false,
      reason: "unopenable",
    });
    expect(mockedFetchShow).not.toHaveBeenCalled();
    expect(await db.stpShows.get([ACCOUNT, showId])).toMatchObject({
      title: "Show B",
      unopenable: true,
    });
  });

  it("recovers once by refreshing the catalog and retrying fetch_show", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    mockedFetchShow
      .mockRejectedValueOnce({ kind: "unknown_show" })
      .mockResolvedValueOnce({
        slug: showId,
        title: "Show B",
        episodes: [
          {
            ep: "1",
            servers: ["hx"],
            hasHx: true,
            hasKp: false,
          },
        ],
      });
    mockedList.mockResolvedValue([{ slug: showId, title: "Show B" }]);
    const result = await ensureStpShowFresh(ACCOUNT, showId);
    expect(result).toEqual({ ok: true, fetched: true });
    expect(mockedFetchShow).toHaveBeenCalledTimes(2);
    expect(mockedFetchShow).toHaveBeenNthCalledWith(1, showId);
    expect(mockedList).toHaveBeenCalledTimes(1);
    expect(mockedFetchShow).toHaveBeenNthCalledWith(2, showId);
    expect(
      (await listStpShowEpisodes(ACCOUNT, showId)).map((row) => row.ep),
    ).toEqual(["1"]);
  });

  it("reports a clear open failure after the one recovery retry also fails", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    mockedFetchShow.mockRejectedValue({ kind: "unknown_show" });
    mockedList.mockResolvedValue([{ slug: showId, title: "Show B" }]);
    const result = await ensureStpShowFresh(ACCOUNT, showId);
    expect(result).toEqual({
      ok: false,
      fetched: false,
      reason: "open_failed",
    });
    expect(mockedFetchShow).toHaveBeenCalledTimes(2);
    expect(mockedList).toHaveBeenCalledTimes(1);
  });

  it("does not loop when catalog refresh fails during recovery", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    mockedFetchShow.mockRejectedValue({ kind: "unknown_show" });
    mockedList.mockRejectedValue(new Error("network down"));
    const result = await ensureStpShowFresh(ACCOUNT, showId);
    expect(result).toEqual({
      ok: false,
      fetched: false,
      reason: "open_failed",
    });
    expect(mockedFetchShow).toHaveBeenCalledTimes(1);
    expect(mockedList).toHaveBeenCalledTimes(1);
  });

  it("rejects legacy fallback show ids without fetch_show or catalog retry", async () => {
    setHhpandaGateEnabled(true);
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: "vs2_0123456789abcdef",
      title: "Show Fallback",
      updatedAt: 1,
    });
    const result = await ensureStpShowFresh(
      ACCOUNT,
      "vs2_0123456789abcdef",
    );
    expect(result).toEqual({
      ok: false,
      fetched: false,
      reason: "unopenable",
    });
    expect(mockedFetchShow).not.toHaveBeenCalled();
    expect(mockedList).not.toHaveBeenCalled();
  });

  it("marks the show and its episodes unopenable after recovery retry also fails", async () => {
    setHhpandaGateEnabled(true);
    const showId = "vs2_1234567890abcdef12345678";
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: showId,
      title: "Show B",
      updatedAt: 1,
    });
    await db.stpEpisodes.put({
      accountId: ACCOUNT,
      showSlug: showId,
      ep: "1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
      updatedAt: 1,
    });
    mockedFetchShow.mockRejectedValue({ kind: "unknown_show" });
    mockedList.mockResolvedValue([{ slug: showId, title: "Show B" }]);
    const result = await ensureStpShowFresh(ACCOUNT, showId);
    expect(result).toEqual({
      ok: false,
      fetched: false,
      reason: "open_failed",
    });
    expect(await db.stpShows.get([ACCOUNT, showId])).toMatchObject({
      unopenable: true,
    });
    expect(await db.stpEpisodes.get([ACCOUNT, showId, "1"])).toMatchObject({
      unopenable: true,
    });
  });

  it("refreshes one show and replaces its episodes in Dexie", async () => {
    setHhpandaGateEnabled(true);
    await db.stpEpisodes.put({
      accountId: ACCOUNT,
      showSlug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep: "old",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
      updatedAt: 1,
    });
    mockedFetchShow.mockResolvedValue({
      slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      title: "Show A",
      episodes: [
        {
          ep: "1",
          label: "Tập 1",
          servers: ["hx"],
          hasHx: true,
          hasKp: false,
        },
      ],
    });
    const result = await ensureStpShowFresh(ACCOUNT, "vs2_aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(result).toEqual({ ok: true, fetched: true });
    expect(mockedFetchShow).toHaveBeenCalledWith("vs2_aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(
      (await listStpShowEpisodes(ACCOUNT, "vs2_aaaaaaaaaaaaaaaaaaaaaaaa")).map((row) => row.ep),
    ).toEqual(["1"]);
  });
});
