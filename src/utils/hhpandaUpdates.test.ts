// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { usePlayerStore } from "../store/playerStore";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  HHPANDA_UPDATES_SCOPE,
  clearHhpandaEpisodesNew,
  getHhpandaShow,
  getHhpandaSyncState,
  listHhpandaShowEpisodes,
  listHhpandaShows,
} from "./hhpandaIndex";
import {
  HHPANDA_UPDATES_MAX_SHOWS_PER_RUN,
  runHhpandaIncrementalUpdate,
} from "./hhpandaUpdates";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);

const ACCOUNT = "me@example.com";
const OLD_CURSOR = "2026-12-27T00:00:00";
const NEW_MODIFIED = "2026-12-28T11:18:42";

function show(slug: string, modified?: string) {
  return {
    slug,
    title: `Title ${slug}`,
    url: `https://hhpanda.st/${slug}`,
    postId: 59,
    ...(modified !== undefined ? { modified } : {}),
  };
}

function episode(
  ep: string,
  sv: 1 | 2,
  label?: string,
): {
  postId: string;
  ep: string;
  sv: 1 | 2;
  href: string;
  label?: string;
} {
  return {
    postId: sv === 1 ? "59" : "60",
    ep,
    sv,
    href: `https://hhpanda.st/watch-x/${ep}-sv${String(sv)}.html`,
    ...(label !== undefined ? { label } : {}),
  };
}

function detail(slug: string, episodes: ReturnType<typeof episode>[]) {
  return {
    slug,
    title: `Title ${slug}`,
    url: `https://hhpanda.st/${slug}`,
    postId: "59",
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
  await db.hhpandaShows.put({
    accountId: ACCOUNT,
    slug,
    title: `Title ${slug}`,
    url: `https://hhpanda.st/${slug}`,
    modified: "2026-12-01T00:00:00",
    updatedAt: 1,
  });
  await db.hhpandaEpisodes.put({
    accountId: ACCOUNT,
    showSlug: slug,
    ep: "tap-1",
    sv: 1,
    postId: "59",
    href: "https://hhpanda.st/watch-x/tap-1-sv1.html",
    label: "Tập 1",
    updatedAt: 1,
  });
  await db.hhpandaSync.put({
    accountId: ACCOUNT,
    scope: HHPANDA_UPDATES_SCOPE,
    cursor: OLD_CURSOR,
    lastSyncedAt: 1,
    updatedAt: 1,
  });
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
  setHhpandaGateEnabled(false);
});

describe("runHhpandaIncrementalUpdate", () => {
  it("never invokes any command while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    await seedKnownShow("tien-nghich");
    const result = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(result).toEqual({ ok: true, shows: 0, newEpisodes: 0 });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("baselines on first run via list shows and sets the cursor without marking episodes new", async () => {
    mockCommands({
      hhpanda_list_shows: () => [
        show("a", "2026-12-27T10:00:00"),
        show("b", "2026-12-28T09:00:00"),
        show("c", "2026-12-26T08:00:00"),
      ],
    });
    const first = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(first.ok).toBe(true);
    expect(first.newEpisodes).toBe(0);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_list_shows");
    expect((await listHhpandaShows(ACCOUNT)).map((row) => row.slug)).toEqual([
      "a",
      "b",
      "c",
    ]);
    const sync = await getHhpandaSyncState(ACCOUNT, HHPANDA_UPDATES_SCOPE);
    expect(sync?.cursor).toBe("2026-12-28T09:00:00");
    expect(sync?.lastSyncedAt).toBeGreaterThan(0);
    expect(await db.hhpandaEpisodes.count()).toBe(0);

    mockCommands({
      hhpanda_fetch_updates: () => ({
        shows: [],
        latestModified: "2026-12-28T09:00:00",
      }),
    });
    const second = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(second.ok).toBe(true);
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_fetch_updates", {
      modifiedAfter: "2026-12-28T09:00:00",
    });
  });

  it("marks only newly appeared (ep, sv) rows for an already cached show and keeps old rows", async () => {
    await seedKnownShow("tien-nghich");
    await db.hhpandaEpisodes.put({
      accountId: ACCOUNT,
      showSlug: "tien-nghich",
      ep: "tap-0",
      sv: 1,
      postId: "59",
      href: "https://hhpanda.st/watch-x/tap-0-sv1.html",
      updatedAt: 1,
    });
    mockCommands({
      hhpanda_fetch_updates: () => ({
        shows: [show("tien-nghich", NEW_MODIFIED)],
        latestModified: NEW_MODIFIED,
      }),
      hhpanda_fetch_show: () =>
        detail("tien-nghich", [
          episode("tap-1", 1, "Tập 1 mới"),
          episode("tap-2", 1, "Tập 2"),
          episode("tap-2", 2, "Tập 2"),
        ]),
    });

    const result = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(result).toMatchObject({ ok: true, shows: 1, newEpisodes: 2 });
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_fetch_show", {
      slugOrUrl: "tien-nghich",
    });

    const rows = await listHhpandaShowEpisodes(ACCOUNT, "tien-nghich");
    const byKey = new Map(
      rows.map((row) => [`${row.ep}:${String(row.sv)}`, row]),
    );
    expect(byKey.get("tap-1:1")?.isNew).toBeUndefined();
    expect(byKey.get("tap-1:1")?.label).toBe("Tập 1 mới");
    expect(byKey.get("tap-2:1")?.isNew).toBe(true);
    expect(byKey.get("tap-2:2")?.isNew).toBe(true);
    // Episodes absent from the fresh page are kept, never deleted.
    expect(byKey.get("tap-0:1")).toBeDefined();

    const cachedShow = await getHhpandaShow(ACCOUNT, "tien-nghich");
    expect(cachedShow?.modified).toBe(NEW_MODIFIED);
    expect(cachedShow?.postId).toBe(59);
    expect(
      (await getHhpandaSyncState(ACCOUNT, HHPANDA_UPDATES_SCOPE))?.cursor,
    ).toBe(NEW_MODIFIED);
  });

  it("does not mark episodes new for a show seen for the first time", async () => {
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: HHPANDA_UPDATES_SCOPE,
      cursor: OLD_CURSOR,
      lastSyncedAt: 1,
      updatedAt: 1,
    });
    mockCommands({
      hhpanda_fetch_updates: () => ({
        shows: [show("new-show", NEW_MODIFIED)],
        latestModified: NEW_MODIFIED,
      }),
      hhpanda_fetch_show: () =>
        detail("new-show", [episode("tap-1", 1), episode("tap-2", 1)]),
    });
    const result = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(result).toMatchObject({ ok: true, shows: 1, newEpisodes: 0 });
    const rows = await listHhpandaShowEpisodes(ACCOUNT, "new-show");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.isNew !== true)).toBe(true);
    expect(await getHhpandaShow(ACCOUNT, "new-show")).toMatchObject({
      title: "Title new-show",
      modified: NEW_MODIFIED,
    });
  });

  it("keeps the cursor and still upserts successful shows when one show fails", async () => {
    await seedKnownShow("good");
    await seedKnownShow("bad");
    mockCommands({
      hhpanda_fetch_updates: () => ({
        shows: [
          show("good", "2026-12-28T11:00:00"),
          show("bad", "2026-12-28T10:00:00"),
        ],
        latestModified: "2026-12-28T11:00:00",
      }),
      hhpanda_fetch_show: (_command, args) => {
        if (args?.slugOrUrl === "bad")
          throw new Error("show_fetch_failed HTTP 500");
        return detail("good", [episode("tap-1", 1), episode("tap-2", 1)]);
      },
    });

    const result = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(result.ok).toBe(false);
    expect(result.shows).toBe(1);
    expect(result.newEpisodes).toBe(1);
    const goodRows = await listHhpandaShowEpisodes(ACCOUNT, "good");
    expect(goodRows.find((row) => row.ep === "tap-2")?.isNew).toBe(true);
    expect(
      (await listHhpandaShowEpisodes(ACCOUNT, "bad")).map((r) => r.ep),
    ).toEqual(["tap-1"]);
    const sync = await getHhpandaSyncState(ACCOUNT, HHPANDA_UPDATES_SCOPE);
    expect(sync?.cursor).toBe(OLD_CURSOR);
    expect(sync?.lastSyncedAt).toBeGreaterThan(1);
    const calls = mockedCaptureError.mock.calls;
    const lastLog = calls[calls.length - 1]?.[0];
    expect(lastLog?.level).toBe("warn");
    expect(lastLog?.source).toBe("hhpandaUpdates");
  });

  it("is idempotent: rerunning after badges were cleared does not mark new again", async () => {
    await seedKnownShow("tien-nghich");
    mockCommands({
      hhpanda_fetch_updates: () => ({
        shows: [show("tien-nghich", NEW_MODIFIED)],
        latestModified: NEW_MODIFIED,
      }),
      hhpanda_fetch_show: () =>
        detail("tien-nghich", [episode("tap-1", 1), episode("tap-2", 1)]),
    });
    await runHhpandaIncrementalUpdate(ACCOUNT);
    let rows = await listHhpandaShowEpisodes(ACCOUNT, "tien-nghich");
    expect(rows.find((row) => row.ep === "tap-2")?.isNew).toBe(true);

    await clearHhpandaEpisodesNew(ACCOUNT, "tien-nghich", [
      { ep: "tap-2", sv: 1 },
    ]);
    rows = await listHhpandaShowEpisodes(ACCOUNT, "tien-nghich");
    expect(rows.find((row) => row.ep === "tap-2")?.isNew).toBeUndefined();

    const rerun = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(rerun.ok).toBe(true);
    expect(rerun.newEpisodes).toBe(0);
    rows = await listHhpandaShowEpisodes(ACCOUNT, "tien-nghich");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.isNew !== true)).toBe(true);
  });

  it("dedupes concurrent runs for the same account", async () => {
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: HHPANDA_UPDATES_SCOPE,
      cursor: OLD_CURSOR,
      lastSyncedAt: 1,
      updatedAt: 1,
    });
    let release: (value: unknown) => void = () => {};
    mockedInvoke.mockImplementation((command: string) => {
      if (command === "hhpanda_fetch_updates") {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      if (command === "hhpanda_fetch_show") {
        return Promise.resolve(detail("x", [episode("tap-1", 1)]));
      }
      return Promise.reject(new Error(`unexpected ${command}`));
    });
    const a = runHhpandaIncrementalUpdate(ACCOUNT);
    const b = runHhpandaIncrementalUpdate(ACCOUNT);
    await vi.waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_fetch_updates", {
        modifiedAfter: OLD_CURSOR,
      });
    });
    release({ shows: [show("x", NEW_MODIFIED)], latestModified: NEW_MODIFIED });
    const [resA, resB] = await Promise.all([a, b]);
    expect(resA).toEqual(resB);
    expect(
      mockedInvoke.mock.calls.filter(
        ([cmd]) => cmd === "hhpanda_fetch_updates",
      ),
    ).toHaveLength(1);
    expect(
      mockedInvoke.mock.calls.filter(([cmd]) => cmd === "hhpanda_fetch_show"),
    ).toHaveLength(1);
  });

  it("caps shows per run and moves the cursor to just before the last processed show", async () => {
    await db.hhpandaSync.put({
      accountId: ACCOUNT,
      scope: HHPANDA_UPDATES_SCOPE,
      cursor: OLD_CURSOR,
      lastSyncedAt: 1,
      updatedAt: 1,
    });
    const base = Date.UTC(2026, 11, 28, 10, 0, 0);
    const shows = Array.from(
      { length: HHPANDA_UPDATES_MAX_SHOWS_PER_RUN + 1 },
      (_value, index) => {
        const iso = new Date(base - index * 60_000)
          .toISOString()
          .replace(/\.000Z$/, "");
        return show(`show-${String(index)}`, iso);
      },
    );
    mockCommands({
      hhpanda_fetch_updates: () => ({
        shows,
        latestModified: shows[0]?.modified,
      }),
      hhpanda_fetch_show: (_command, args) =>
        detail(String(args?.slugOrUrl), [episode("tap-1", 1)]),
    });
    const result = await runHhpandaIncrementalUpdate(ACCOUNT);
    expect(result.ok).toBe(true);
    expect(result.shows).toBe(HHPANDA_UPDATES_MAX_SHOWS_PER_RUN);
    expect(
      mockedInvoke.mock.calls.filter(([cmd]) => cmd === "hhpanda_fetch_show"),
    ).toHaveLength(HHPANDA_UPDATES_MAX_SHOWS_PER_RUN);
    const lastProcessed =
      shows[HHPANDA_UPDATES_MAX_SHOWS_PER_RUN - 1]?.modified;
    const expectedCursor = new Date(
      Date.parse(`${lastProcessed ?? ""}Z`) - 1000,
    )
      .toISOString()
      .replace(/\.000Z$/, "");
    const sync = await getHhpandaSyncState(ACCOUNT, HHPANDA_UPDATES_SCOPE);
    expect(sync?.cursor).toBe(expectedCursor);
  }, 60_000);

  it("leaves player state untouched while updating Dexie", async () => {
    await seedKnownShow("tien-nghich");
    const track = {
      id: "hhpanda:tien-nghich:tap-1",
      title: "Tập 1",
      artist: "Vietsub",
      streamUrl: "http://127.0.0.1:9999/hh/stream.m3u8",
      source: "hhpanda" as const,
    };
    usePlayerStore.setState({
      currentTrack: track,
      isPlaying: true,
      originalQueue: [track],
      playbackQueue: [track],
    });
    mockCommands({
      hhpanda_fetch_updates: () => ({
        shows: [show("tien-nghich", NEW_MODIFIED)],
        latestModified: NEW_MODIFIED,
      }),
      hhpanda_fetch_show: () =>
        detail("tien-nghich", [episode("tap-1", 1), episode("tap-2", 1)]),
    });
    const before = usePlayerStore.getState();
    await runHhpandaIncrementalUpdate(ACCOUNT);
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

describe("clearHhpandaEpisodesNew snapshot semantics", () => {
  it("clears only the snapshot keys that are still flagged new", async () => {
    await db.hhpandaEpisodes.bulkPut([
      {
        accountId: ACCOUNT,
        showSlug: "x",
        ep: "tap-2",
        sv: 1,
        postId: "59",
        href: "h2",
        updatedAt: 1,
        isNew: true,
      },
      {
        accountId: ACCOUNT,
        showSlug: "x",
        ep: "tap-2",
        sv: 2,
        postId: "60",
        href: "h2b",
        updatedAt: 1,
        isNew: true,
      },
      {
        accountId: ACCOUNT,
        showSlug: "x",
        ep: "tap-3",
        sv: 1,
        postId: "59",
        href: "h3",
        updatedAt: 1,
        isNew: true,
      },
    ]);
    // Snapshot only includes tap-2 sv1: a concurrent tap-3 stays flagged.
    await clearHhpandaEpisodesNew(ACCOUNT, "x", [{ ep: "tap-2", sv: 1 }]);
    const rows = await listHhpandaShowEpisodes(ACCOUNT, "x");
    const byKey = new Map(rows.map((r) => [`${r.ep}:${String(r.sv)}`, r]));
    expect(byKey.get("tap-2:1")?.isNew).toBeUndefined();
    expect(byKey.get("tap-2:2")?.isNew).toBe(true);
    expect(byKey.get("tap-3:1")?.isNew).toBe(true);
  });
});
