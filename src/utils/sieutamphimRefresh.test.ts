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
    const show = await ensureStpShowFresh(ACCOUNT, "show-a");
    expect(show).toEqual({ ok: true, fetched: false });
    expect(mockedList).not.toHaveBeenCalled();
    expect(mockedFetchShow).not.toHaveBeenCalled();
  });

  it("fetches stores once, honors TTL, and force bypasses TTL", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    mockedList.mockResolvedValue([
      { slug: "show-a", title: "Show A", url: "/xem-phim/show-a/" },
    ]);

    expect(isStpCacheStale(null, now)).toBe(true);
    const first = await ensureStpShowsFresh(ACCOUNT, { now });
    expect(first).toEqual({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(1);
    expect((await listStpShows(ACCOUNT)).map((r) => r.slug)).toEqual([
      "show-a",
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
    resolveList([{ slug: "a", title: "A", url: "/a" }]);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, fetched: true },
      { ok: true, fetched: true },
    ]);
  });

  it("keeps cached rows when refresh fails and reports ok=false", async () => {
    setHhpandaGateEnabled(true);
    await saveStpShows(ACCOUNT, [
      { slug: "kept", title: "Kept", url: "/kept" },
    ]);
    mockedList.mockRejectedValue(new Error("network down"));
    const result = await ensureStpShowsFresh(ACCOUNT, { force: true });
    expect(result).toEqual({ ok: false, fetched: false });
    expect((await listStpShows(ACCOUNT)).map((r) => r.slug)).toEqual(["kept"]);
  });

  it("refreshes one show and replaces its episodes in Dexie", async () => {
    setHhpandaGateEnabled(true);
    await db.stpEpisodes.put({
      accountId: ACCOUNT,
      showSlug: "show-a",
      ep: "old",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
      updatedAt: 1,
    });
    mockedFetchShow.mockResolvedValue({
      slug: "show-a",
      title: "Show A",
      url: "/xem-phim/show-a/",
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
    const result = await ensureStpShowFresh(ACCOUNT, "show-a");
    expect(result).toEqual({ ok: true, fetched: true });
    expect(mockedFetchShow).toHaveBeenCalledWith("show-a");
    expect(
      (await listStpShowEpisodes(ACCOUNT, "show-a")).map((row) => row.ep),
    ).toEqual(["1"]);
  });
});
