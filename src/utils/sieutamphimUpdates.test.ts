// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { usePlayerStore } from "../store/playerStore";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  STP_UPDATES_SCOPE,
  clearStpEpisodesNew,
  getStpShow,
  getStpSyncState,
  listStpShowEpisodes,
  listStpShows,
} from "./sieutamphimIndex";
import {
  STP_UPDATES_MAX_SHOWS_PER_RUN,
  runSieutamphimIncrementalUpdate,
} from "./sieutamphimUpdates";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);

const ACCOUNT = "me@example.com";
const OLD_CURSOR = "2026-12-27T00:00:00+00:00";
const NEW_LASTMOD = "2026-12-28T11:18:42+00:00";

function show(slug: string, lastmod?: string) {
  return {
    slug,
    title: `Title ${slug}`,
    url: `/xem-phim/${slug}/`,
    poster: `/wp-content/themes/sieutamphim/assets/posters/${slug}.webp`,
    ...(lastmod !== undefined ? { lastmod } : {}),
  };
}

function episode(ep: string, label?: string) {
  return {
    ep,
    ...(label !== undefined ? { label } : {}),
    servers: ["hx"],
    hasHx: true,
    hasKp: false,
  };
}

function detail(slug: string, episodes: ReturnType<typeof episode>[]) {
  return {
    slug,
    title: `Title ${slug}`,
    url: `/xem-phim/${slug}/`,
    poster: `/wp-content/themes/sieutamphim/assets/posters/${slug}.webp`,
    episodes,
  };
}

type Handler = (
  command: string,
  args: Record<string, unknown> | undefined,
) => unknown;

function mockCommands(handlers: Record<string, Handler>): void {
  mockedInvoke.mockImplementation((command: string, args?: unknown) => {
    const handler = handlers[command];
    if (handler === undefined) {
      return Promise.reject(new Error(`unexpected command ${command}`));
    }
    try {
      return Promise.resolve(
        handler(command, args as Record<string, unknown> | undefined),
      );
    } catch (err: unknown) {
      return Promise.reject(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  });
}

async function seedKnownShow(slug: string): Promise<void> {
  await db.stpShows.put({
    accountId: ACCOUNT,
    slug,
    title: `Title ${slug}`,
    url: `/xem-phim/${slug}/`,
    poster: `/posters/${slug}.webp`,
    lastmod: "2026-12-01T00:00:00+00:00",
    coverPath: `C:\\data\\stp-covers\\${slug}.webp`,
    updatedAt: 1,
  });
  await db.stpEpisodes.put({
    accountId: ACCOUNT,
    showSlug: slug,
    ep: "1",
    label: "Tập 1",
    servers: ["hx"],
    hasHx: true,
    hasKp: false,
    updatedAt: 1,
  });
  await db.stpSync.put({
    accountId: ACCOUNT,
    scope: STP_UPDATES_SCOPE,
    cursor: OLD_CURSOR,
    lastSyncedAt: 1,
    updatedAt: 1,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  await db.stpShows.clear();
  await db.stpEpisodes.clear();
  await db.stpSync.clear();
});

afterEach(async () => {
  await db.stpShows.clear();
  await db.stpEpisodes.clear();
  await db.stpSync.clear();
  setHhpandaGateEnabled(false);
});

describe("runSieutamphimIncrementalUpdate", () => {
  it("never invokes any command while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    await seedKnownShow("show-a");
    const result = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(result).toEqual({ ok: true, shows: 0, newEpisodes: 0 });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("baselines on first run via fetch updates without marking episodes new", async () => {
    mockCommands({
      sieutamphim_fetch_updates: (_command, args) => {
        expect(args).toEqual({ modifiedAfter: null, baseOverride: null });
        return {
          shows: [
            show("a", "2026-12-27T10:00:00+00:00"),
            show("b", "2026-12-28T09:00:00+00:00"),
            show("c", "2026-12-26T08:00:00+00:00"),
          ],
          latestModified: "2026-12-28T09:00:00+00:00",
        };
      },
    });
    const first = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(first.ok).toBe(true);
    expect(first.newEpisodes).toBe(0);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect((await listStpShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "a",
      "b",
      "c",
    ]);
    const sync = await getStpSyncState(ACCOUNT, STP_UPDATES_SCOPE);
    expect(sync?.cursor).toBe("2026-12-28T09:00:00+00:00");
    expect(sync?.lastSyncedAt).toBeGreaterThan(0);
    expect(await db.stpEpisodes.count()).toBe(0);

    mockCommands({
      sieutamphim_fetch_updates: (_command, args) => {
        expect(args).toEqual({
          modifiedAfter: "2026-12-28T09:00:00+00:00",
          baseOverride: null,
        });
        return { shows: [], latestModified: "2026-12-28T09:00:00+00:00" };
      },
    });
    const second = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(second.ok).toBe(true);
  });

  it("marks only newly appeared episodes for a cached show and keeps old rows", async () => {
    await seedKnownShow("show-a");
    await db.stpEpisodes.put({
      accountId: ACCOUNT,
      showSlug: "show-a",
      ep: "0",
      servers: ["kp"],
      hasHx: false,
      hasKp: true,
      updatedAt: 1,
    });
    mockCommands({
      sieutamphim_fetch_updates: () => ({
        shows: [show("show-a", NEW_LASTMOD)],
        latestModified: NEW_LASTMOD,
      }),
      sieutamphim_fetch_show: (_command, args) => {
        expect(args).toEqual({ slugOrUrl: "show-a", baseOverride: null });
        return detail("show-a", [
          {
            ep: "1",
            label: "Tập 1 mới",
            servers: ["hx", "kp"],
            hasHx: true,
            hasKp: true,
          },
          episode("2", "Tập 2"),
        ]);
      },
    });

    const result = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(result).toMatchObject({ ok: true, shows: 1, newEpisodes: 1 });

    const rows = await listStpShowEpisodes(ACCOUNT, "show-a");
    const byEp = new Map(rows.map((row) => [row.ep, row]));
    expect(byEp.get("1")?.isNew).toBeUndefined();
    expect(byEp.get("1")?.label).toBe("Tập 1 mới");
    expect(byEp.get("1")?.servers).toEqual(["hx", "kp"]);
    expect(byEp.get("1")?.hasKp).toBe(true);
    expect(byEp.get("2")?.isNew).toBe(true);
    // Episodes absent from the fresh page are kept, never deleted.
    expect(byEp.get("0")).toBeDefined();

    const cachedShow = await getStpShow(ACCOUNT, "show-a");
    expect(cachedShow?.lastmod).toBe(NEW_LASTMOD);
    expect(cachedShow?.coverPath).toBe("C:\\data\\stp-covers\\show-a.webp");
    expect(
      (await getStpSyncState(ACCOUNT, STP_UPDATES_SCOPE))?.cursor,
    ).toBe(NEW_LASTMOD);
  });

  it("does not mark episodes new for a show seen for the first time", async () => {
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: STP_UPDATES_SCOPE,
      cursor: OLD_CURSOR,
      lastSyncedAt: 1,
      updatedAt: 1,
    });
    mockCommands({
      sieutamphim_fetch_updates: () => ({
        shows: [show("new-show", NEW_LASTMOD)],
        latestModified: NEW_LASTMOD,
      }),
      sieutamphim_fetch_show: () =>
        detail("new-show", [episode("1"), episode("2")]),
    });
    const result = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(result).toMatchObject({ ok: true, shows: 1, newEpisodes: 0 });
    const rows = await listStpShowEpisodes(ACCOUNT, "new-show");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.isNew !== true)).toBe(true);
    expect(await getStpShow(ACCOUNT, "new-show")).toMatchObject({
      title: "Title new-show",
      lastmod: NEW_LASTMOD,
    });
  });

  it("keeps the cursor and still upserts successful shows when one show fails", async () => {
    await seedKnownShow("good");
    await seedKnownShow("bad");
    mockCommands({
      sieutamphim_fetch_updates: () => ({
        shows: [
          show("good", "2026-12-28T11:00:00+00:00"),
          show("bad", "2026-12-28T10:00:00+00:00"),
        ],
        latestModified: "2026-12-28T11:00:00+00:00",
      }),
      sieutamphim_fetch_show: (_command, args) => {
        if (args?.slugOrUrl === "bad") {
          throw new Error("show_fetch_failed HTTP 500");
        }
        return detail("good", [episode("1"), episode("2")]);
      },
    });

    const result = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(result.ok).toBe(false);
    expect(result.shows).toBe(1);
    expect(result.newEpisodes).toBe(1);
    const goodRows = await listStpShowEpisodes(ACCOUNT, "good");
    expect(goodRows.find((row) => row.ep === "2")?.isNew).toBe(true);
    expect((await listStpShowEpisodes(ACCOUNT, "bad")).map((r) => r.ep)).toEqual(
      ["1"],
    );
    const sync = await getStpSyncState(ACCOUNT, STP_UPDATES_SCOPE);
    expect(sync?.cursor).toBe(OLD_CURSOR);
    expect(sync?.lastSyncedAt).toBeGreaterThan(1);
    const calls = mockedCaptureError.mock.calls;
    const lastLog = calls[calls.length - 1]?.[0];
    expect(lastLog?.level).toBe("warn");
    expect(lastLog?.source).toBe("sieutamphimUpdates");
  });

  it("is idempotent: rerunning after badges were cleared does not mark new again", async () => {
    await seedKnownShow("show-a");
    mockCommands({
      sieutamphim_fetch_updates: () => ({
        shows: [show("show-a", NEW_LASTMOD)],
        latestModified: NEW_LASTMOD,
      }),
      sieutamphim_fetch_show: () =>
        detail("show-a", [episode("1"), episode("2")]),
    });
    await runSieutamphimIncrementalUpdate(ACCOUNT);
    let rows = await listStpShowEpisodes(ACCOUNT, "show-a");
    expect(rows.find((row) => row.ep === "2")?.isNew).toBe(true);

    await clearStpEpisodesNew(ACCOUNT, "show-a", [{ ep: "2" }]);
    rows = await listStpShowEpisodes(ACCOUNT, "show-a");
    expect(rows.find((row) => row.ep === "2")?.isNew).toBeUndefined();

    const rerun = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(rerun.ok).toBe(true);
    expect(rerun.newEpisodes).toBe(0);
    rows = await listStpShowEpisodes(ACCOUNT, "show-a");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.isNew !== true)).toBe(true);
  });

  it("dedupes concurrent runs for the same account", async () => {
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: STP_UPDATES_SCOPE,
      cursor: OLD_CURSOR,
      lastSyncedAt: 1,
      updatedAt: 1,
    });
    let release: (value: unknown) => void = () => {};
    mockedInvoke.mockImplementation((command: string) => {
      if (command === "sieutamphim_fetch_updates") {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      if (command === "sieutamphim_fetch_show") {
        return Promise.resolve(detail("x", [episode("1")]));
      }
      return Promise.reject(new Error(`unexpected ${command}`));
    });
    const a = runSieutamphimIncrementalUpdate(ACCOUNT);
    const b = runSieutamphimIncrementalUpdate(ACCOUNT);
    await vi.waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith("sieutamphim_fetch_updates", {
        modifiedAfter: OLD_CURSOR,
        baseOverride: null,
      });
    });
    release({
      shows: [show("x", NEW_LASTMOD)],
      latestModified: NEW_LASTMOD,
    });
    const [resA, resB] = await Promise.all([a, b]);
    expect(resA).toEqual(resB);
    expect(
      mockedInvoke.mock.calls.filter(
        ([cmd]) => cmd === "sieutamphim_fetch_updates",
      ),
    ).toHaveLength(1);
    expect(
      mockedInvoke.mock.calls.filter(
        ([cmd]) => cmd === "sieutamphim_fetch_show",
      ),
    ).toHaveLength(1);
  });

  it("caps shows per run and moves the cursor to just before the last processed show", async () => {
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: STP_UPDATES_SCOPE,
      cursor: OLD_CURSOR,
      lastSyncedAt: 1,
      updatedAt: 1,
    });
    const base = Date.UTC(2026, 11, 28, 10, 0, 0);
    const shows = Array.from(
      { length: STP_UPDATES_MAX_SHOWS_PER_RUN + 1 },
      (_value, index) => {
        const iso = new Date(base - index * 60_000).toISOString();
        return show(`show-${String(index)}`, iso);
      },
    );
    mockCommands({
      sieutamphim_fetch_updates: () => ({
        shows,
        latestModified: shows[0]?.lastmod,
      }),
      sieutamphim_fetch_show: (_command, args) =>
        detail(String(args?.slugOrUrl), [episode("1")]),
    });
    const result = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(result.ok).toBe(true);
    expect(result.shows).toBe(STP_UPDATES_MAX_SHOWS_PER_RUN);
    expect(
      mockedInvoke.mock.calls.filter(
        ([cmd]) => cmd === "sieutamphim_fetch_show",
      ),
    ).toHaveLength(STP_UPDATES_MAX_SHOWS_PER_RUN);
    const lastProcessed =
      shows[STP_UPDATES_MAX_SHOWS_PER_RUN - 1]?.lastmod;
    const expectedCursor = new Date(
      Date.parse(lastProcessed ?? "") - 1000,
    )
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");
    const sync = await getStpSyncState(ACCOUNT, STP_UPDATES_SCOPE);
    expect(sync?.cursor).toBe(expectedCursor);
  }, 60_000);

  it("never moves the cursor backwards when the sitemap latest is older than the cursor", async () => {
    await db.stpSync.put({
      accountId: ACCOUNT,
      scope: STP_UPDATES_SCOPE,
      cursor: NEW_LASTMOD,
      lastSyncedAt: 1,
      updatedAt: 1,
    });
    mockCommands({
      sieutamphim_fetch_updates: () => ({
        shows: [],
        latestModified: "2026-12-27T00:00:00+00:00",
      }),
    });
    const result = await runSieutamphimIncrementalUpdate(ACCOUNT);
    expect(result.ok).toBe(true);
    const sync = await getStpSyncState(ACCOUNT, STP_UPDATES_SCOPE);
    expect(sync?.cursor).toBe(NEW_LASTMOD);
    expect(sync?.lastSyncedAt).toBeGreaterThan(1);
  });

  it("leaves player state untouched while updating Dexie", async () => {
    await seedKnownShow("show-a");
    const track = {
      id: "stp:show-a:1",
      title: "Tập 1",
      artist: "hx",
      streamUrl: "http://127.0.0.1:9999/stp/stream.mp4",
      source: "sieutamphim" as const,
    };
    usePlayerStore.setState({
      currentTrack: track,
      isPlaying: true,
      originalQueue: [track],
      playbackQueue: [track],
    });
    mockCommands({
      sieutamphim_fetch_updates: () => ({
        shows: [show("show-a", NEW_LASTMOD)],
        latestModified: NEW_LASTMOD,
      }),
      sieutamphim_fetch_show: () =>
        detail("show-a", [episode("1"), episode("2")]),
    });
    const before = usePlayerStore.getState();
    await runSieutamphimIncrementalUpdate(ACCOUNT);
    const after = usePlayerStore.getState();
    expect(after.currentTrack).toBe(before.currentTrack);
    expect(after.isPlaying).toBe(true);
    expect(after.originalQueue).toBe(before.originalQueue);
    expect(after.playbackQueue).toBe(before.playbackQueue);
    expect(after.loadNonce).toBe(before.loadNonce);
    usePlayerStore.setState({
      currentTrack: null,
      isPlaying: false,
      originalQueue: [],
      playbackQueue: [],
    });
  });
});

describe("clearStpEpisodesNew snapshot semantics", () => {
  it("clears only the snapshot episodes that are still flagged new", async () => {
    await db.stpEpisodes.bulkPut([
      {
        accountId: ACCOUNT,
        showSlug: "show-a",
        ep: "2",
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
        updatedAt: 1,
        isNew: true,
      },
      {
        accountId: ACCOUNT,
        showSlug: "show-a",
        ep: "3",
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
        updatedAt: 1,
        isNew: true,
      },
    ]);
    // Snapshot only includes ep 2: a concurrent ep 3 stays flagged.
    await clearStpEpisodesNew(ACCOUNT, "show-a", [{ ep: "2" }]);
    const rows = await listStpShowEpisodes(ACCOUNT, "show-a");
    const byEp = new Map(rows.map((row) => [row.ep, row]));
    expect(byEp.get("2")?.isNew).toBeUndefined();
    expect(byEp.get("3")?.isNew).toBe(true);
  });
});
