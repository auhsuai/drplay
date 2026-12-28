// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  HHPANDA_CACHE_TTL_MS,
  ensureHhpandaShowFresh,
  ensureHhpandaShowsFresh,
  isHhpandaCacheStale,
} from "./hhpandaRefresh";
import {
  HHPANDA_SHOWS_SCOPE,
  getHhpandaSyncState,
  hhpandaShowScope,
  listHhpandaShowEpisodes,
  listHhpandaShows,
  saveHhpandaShow,
  saveHhpandaShows,
} from "./hhpandaIndex";
import {
  HhpandaApiError,
  hhpandaFetchShow,
  hhpandaListShows,
  type HhpandaShowDetail,
  type HhpandaShowSummary,
} from "./hhpandaApi";
import { db } from "../db/db";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./hhpandaApi", () => {
  class HhpandaApiError extends Error {
    kind: string;
    constructor(kind: string, message: string) {
      super(message);
      this.name = "HhpandaApiError";
      this.kind = kind;
    }
  }
  return {
    HhpandaApiError,
    hhpandaListShows: vi.fn(),
    hhpandaFetchShow: vi.fn(),
    HHPANDA_LIST_SHOWS_COMMAND: "hhpanda_list_shows",
    HHPANDA_FETCH_SHOW_COMMAND: "hhpanda_fetch_show",
    HHPANDA_LIST_SHOWS_TIMEOUT_MS: 45000,
    HHPANDA_FETCH_SHOW_TIMEOUT_MS: 25000,
  };
});

const mockedListShows = vi.mocked(hhpandaListShows);
const mockedFetchShow = vi.mocked(hhpandaFetchShow);
const mockedCaptureError = vi.mocked(captureError);
// Unused import guard: keep the real class available for instanceof checks.
void HhpandaApiError;

const ACCOUNT = "me@example.com";

function show(slug: string): HhpandaShowSummary {
  return { slug, title: slug, url: `https://hhpanda.st/${slug}` };
}

function detail(slug: string): HhpandaShowDetail {
  return {
    slug,
    title: `Title ${slug}`,
    url: `https://hhpanda.st/${slug}`,
    episodes: [
      {
        postId: "59",
        ep: "tap-1",
        sv: 1,
        href: "https://hhpanda.st/watch-x/tap-1-sv1.html",
      },
    ],
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  await db.hhpandaShows.clear();
  await db.hhpandaEpisodes.clear();
  await db.hhpandaSync.clear();
});

afterEach(async () => {
  await db.hhpandaShows.clear();
  await db.hhpandaEpisodes.clear();
  await db.hhpandaSync.clear();
});

describe("hhpandaRefresh cache coherence", () => {
  it("treats missing or old sync rows as stale", () => {
    const now = 1_000_000_000_000;
    expect(isHhpandaCacheStale(null, now, HHPANDA_CACHE_TTL_MS)).toBe(true);
    expect(
      isHhpandaCacheStale(
        { lastSyncedAt: now - HHPANDA_CACHE_TTL_MS - 1 },
        now,
        HHPANDA_CACHE_TTL_MS,
      ),
    ).toBe(true);
    expect(
      isHhpandaCacheStale(
        { lastSyncedAt: now - 1000 },
        now,
        HHPANDA_CACHE_TTL_MS,
      ),
    ).toBe(false);
  });

  it("fetches shows when cache is empty, then serves fresh cache without calling again", async () => {
    mockedListShows.mockResolvedValue([show("a"), show("b")]);
    const first = await ensureHhpandaShowsFresh(ACCOUNT);
    expect(first).toMatchObject({ ok: true, fetched: true });
    expect(mockedListShows).toHaveBeenCalledTimes(1);
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "a",
      "b",
    ]);
    expect(
      await getHhpandaSyncState(ACCOUNT, HHPANDA_SHOWS_SCOPE),
    ).not.toBeNull();

    const second = await ensureHhpandaShowsFresh(ACCOUNT);
    expect(second).toMatchObject({ ok: true, fetched: false });
    expect(mockedListShows).toHaveBeenCalledTimes(1);

    mockedListShows.mockResolvedValue([show("c")]);
    const forced = await ensureHhpandaShowsFresh(ACCOUNT, { force: true });
    expect(forced).toMatchObject({ ok: true, fetched: true });
    expect(mockedListShows).toHaveBeenCalledTimes(2);
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "c",
    ]);
  });

  it("refreshes a stale shows cache", async () => {
    await saveHhpandaShows(ACCOUNT, [show("old")]);
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: HHPANDA_SHOWS_SCOPE,
      lastSyncedAt: Date.now() - HHPANDA_CACHE_TTL_MS - 5000,
      cursor: null,
      updatedAt: Date.now(),
    });
    mockedListShows.mockResolvedValue([show("new")]);
    const result = await ensureHhpandaShowsFresh(ACCOUNT);
    expect(result).toMatchObject({ ok: true, fetched: true });
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "new",
    ]);
  });

  it("keeps the old shows cache and logs when the fetch fails", async () => {
    await saveHhpandaShows(ACCOUNT, [show("kept")]);
    // Force a stale marker so the refresh attempts network.
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: HHPANDA_SHOWS_SCOPE,
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedListShows.mockRejectedValue(
      new HhpandaApiError("command", "list_failed"),
    );
    const result = await ensureHhpandaShowsFresh(ACCOUNT);
    expect(result.ok).toBe(false);
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "kept",
    ]);
    const calls = mockedCaptureError.mock.calls;
    const lastLog = calls[calls.length - 1]?.[0];
    expect(lastLog?.level).toBe("warn");
    expect(lastLog?.source).toBe("hhpandaRefresh");
    expect(lastLog?.message).toContain("shows");
  });

  it("dedupes concurrent in-flight list requests", async () => {
    let resolve: (value: HhpandaShowSummary[]) => void = () => {};
    mockedListShows.mockReturnValue(
      new Promise((resolvePromise) => {
        resolve = resolvePromise;
      }),
    );
    const a = ensureHhpandaShowsFresh(ACCOUNT);
    const b = ensureHhpandaShowsFresh(ACCOUNT);
    resolve([show("a")]);
    const [resA, resB] = await Promise.all([a, b]);
    expect(mockedListShows).toHaveBeenCalledTimes(1);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
  });

  it("never calls the API while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    const shows = await ensureHhpandaShowsFresh(ACCOUNT);
    const showRes = await ensureHhpandaShowFresh(ACCOUNT, "x");
    expect(shows).toMatchObject({ ok: true, fetched: false });
    expect(showRes).toMatchObject({ ok: true, fetched: false });
    expect(mockedListShows).not.toHaveBeenCalled();
    expect(mockedFetchShow).not.toHaveBeenCalled();
  });

  it("fetches show detail, dedupes in-flight, and keeps old cache on error", async () => {
    let resolve: (value: HhpandaShowDetail) => void = () => {};
    mockedFetchShow.mockReturnValue(
      new Promise((resolvePromise) => {
        resolve = resolvePromise;
      }),
    );
    const a = ensureHhpandaShowFresh(ACCOUNT, "x");
    const b = ensureHhpandaShowFresh(ACCOUNT, "x");
    resolve(detail("x"));
    await Promise.all([a, b]);
    expect(mockedFetchShow).toHaveBeenCalledTimes(1);
    expect(mockedFetchShow).toHaveBeenCalledWith("x");
    expect(
      (await listHhpandaShowEpisodes(ACCOUNT, "x")).map((row) => row.ep),
    ).toEqual(["tap-1"]);

    const fresh = await ensureHhpandaShowFresh(ACCOUNT, "x");
    expect(fresh).toMatchObject({ ok: true, fetched: false });
    expect(mockedFetchShow).toHaveBeenCalledTimes(1);

    await saveHhpandaShow(ACCOUNT, detail("x"));
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: hhpandaShowScope("x"),
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedFetchShow.mockRejectedValue(new Error("network down"));
    const failed = await ensureHhpandaShowFresh(ACCOUNT, "x");
    expect(failed.ok).toBe(false);
    expect(await listHhpandaShowEpisodes(ACCOUNT, "x")).toHaveLength(1);
    const calls = mockedCaptureError.mock.calls;
    const lastLog = calls[calls.length - 1]?.[0];
    expect(lastLog?.source).toBe("hhpandaRefresh");
    expect(lastLog?.message).toContain("show");
  });
});
