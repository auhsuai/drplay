// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DB_NAME } from "./dbTestUtils";
import { DriveDatabase } from "./db";

const invokeMock = vi.hoisted(() => vi.fn());

const V22_STORES = {
  filesV2: "[userEmail+id], id, parentId, name, isFolder, [userEmail+parentId]",
  syncState: "key",
  errorLogs: "id, ts",
  kv: "key",
  playlists: "id, userEmail",
  recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
  playCountsV2: "[userEmail+id], [userEmail+count]",
  folderVisitsV2: "[userEmail+id], [userEmail+count]",
  favoritesV2: "[userEmail+id], createdAt",
  metadataCache: "key",
  skipSegments:
    "id, [userEmail+trackId], [userEmail+folderId], [userEmail+updatedAt]",
  chapters:
    "[userEmail+trackId+fileSize+modifiedTime], [userEmail+trackId], cachedAt",
  uploadSessions: "[userEmail+uploadId], userEmail, status, updatedAt",
  pins: "[userEmail+id], updatedAt",
  telegramTracks:
    "[accountId+peerId+messageId], [accountId+peerId], [accountId+peerId+topicId], accountId",
  telegramScans: "[accountId+peerId], accountId",
  telegramTopics:
    "[accountId+peerId+topicId], [accountId+peerId], accountId",
  telegramTopicScans:
    "[accountId+peerId+topicId], accountId",
  telegramManifests:
    "[accountId+peerId+messageId], [accountId+peerId], accountId",
  hhpandaShows: "[accountId+slug], accountId",
  hhpandaEpisodes:
    "[accountId+showSlug+ep+sv], [accountId+showSlug], accountId",
  hhpandaSync: "[accountId+scope], accountId",
  stpShows: "[accountId+slug], accountId",
  stpEpisodes: "[accountId+showSlug+ep], [accountId+showSlug], accountId",
  stpSync: "[accountId+scope], accountId",
  sportsFixtures: "[accountId+id], accountId, kickoff",
  sportsSync: "[accountId+scope], accountId",
};

class LegacyV23Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(22).stores(V22_STORES);
    this.version(23).stores({});
  }
}

const ACCOUNT = "me@example.com";
const STP_ID = "vs2_cccccccccccccccccccccccc";
const STP_ID_2 = "vs2_dddddddddddddddddddddddd";
const OLD_SLUG = "old-show";
const OLDER_SLUG = "older-show";

const OLD_STP_TRACK = {
  id: `stp:${OLD_SLUG}:1`,
  title: "Episode 1",
  artist: "hx",
  streamUrl: "",
  source: "sieutamphim",
  originalName: "Episode 1.mp4",
  stp: {
    slug: OLD_SLUG,
    ep: "1",
    poster: "/raw/poster.webp",
    servers: ["hx"],
    hasHx: true,
    hasKp: false,
  },
};

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: invokeMock,
  };
  await Dexie.delete(DB_NAME);
});

afterEach(async () => {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
  localStorage.clear();
  await Dexie.delete(DB_NAME);
});

async function seedV23Leftovers(): Promise<void> {
  const legacy = new LegacyV23Database();
  await legacy.open();
  await legacy.table("stpShows").put({
    accountId: ACCOUNT,
    slug: STP_ID,
    title: "Show B",
    hasCover: false,
    updatedAt: 1,
  });
  await legacy.table("stpEpisodes").put({
    accountId: ACCOUNT,
    showSlug: STP_ID,
    ep: "1",
    servers: ["hx"],
    hasHx: true,
    hasKp: false,
    updatedAt: 1,
  });
  await legacy.table("syncState").put({
    key: `drplay_nav_state::${ACCOUNT}`,
    value: {
      id: `stp-show:${OLD_SLUG}`,
      name: "Show B",
      history: [
        { id: "root-drive", name: "Drive" },
        { id: `stp-show:${OLD_SLUG}`, name: "Show B" },
        { id: `stp-show:${OLDER_SLUG}`, name: "Show C" },
      ],
      rootId: "sieutamphim",
    },
  });
  await legacy.table("folderVisitsV2").put({
    userEmail: ACCOUNT,
    id: `stp-show:${OLD_SLUG}`,
    name: "Show B",
    count: 2,
    lastVisited: 30,
  });
  await legacy.table("pins").put({
    userEmail: ACCOUNT,
    id: `stp-show:${OLD_SLUG}`,
    createdAt: 1,
    updatedAt: 1,
  });
  await legacy.table("kv").put({
    key: `drplay_queue::${ACCOUNT}`,
    value: { v: 2, tracks: [OLD_STP_TRACK] },
  });
  await legacy.table("kv").put({
    key: `drplay_last_session::${ACCOUNT}`,
    value: { v: 2, track: OLD_STP_TRACK, time: 4, duration: 10 },
  });
  localStorage.setItem(
    `drplay_queue::${ACCOUNT}`,
    JSON.stringify({ v: 2, tracks: [OLD_STP_TRACK] }),
  );
  localStorage.setItem(
    `drplay_last_session::${ACCOUNT}`,
    JSON.stringify({ v: 2, track: OLD_STP_TRACK, time: 5, duration: 10 }),
  );
  legacy.close();
}

function mockDeterministicImport(): void {
  invokeMock.mockImplementation(
    (command: string, args: { records: Array<Record<string, unknown>> }) => {
      expect(command).toBe("source_migrate_legacy");
      return Promise.resolve(
        args.records.map((record) => {
          if (record.kind !== "stp_show") return {};
          if (record.oldSlug === OLD_SLUG) return { id: STP_ID };
          if (record.oldSlug === OLDER_SLUG) return { id: STP_ID_2 };
          return {};
        }),
      );
    },
  );
}

describe("schema v24 migration (repair leftover synthetic IDs)", () => {
  it("rewrites nav state, visits, pins, kv and localStorage queue/session to opaque IDs", async () => {
    await seedV23Leftovers();
    mockDeterministicImport();

    const upgraded = new DriveDatabase();
    await upgraded.open();

    const nav = await upgraded.syncState.get(
      `drplay_nav_state::${ACCOUNT}`,
    );
    expect(nav?.value).toEqual({
      id: `stp-show:${STP_ID}`,
      name: "Show B",
      history: [
        { id: "root-drive", name: "Drive" },
        { id: `stp-show:${STP_ID}`, name: "Show B" },
        { id: `stp-show:${STP_ID_2}`, name: "Show C" },
      ],
      rootId: "sieutamphim",
    });

    const visit = await upgraded.folderVisitsV2.get([
      ACCOUNT,
      `stp-show:${STP_ID}`,
    ]);
    expect(visit).toMatchObject({ name: "Show B", count: 2, lastVisited: 30 });
    expect(
      await upgraded.folderVisitsV2.get([ACCOUNT, `stp-show:${OLD_SLUG}`]),
    ).toBeUndefined();
    expect(
      await upgraded.pins.get([ACCOUNT, `stp-show:${STP_ID}`]),
    ).toMatchObject({ createdAt: 1, updatedAt: 1 });
    expect(
      await upgraded.pins.get([ACCOUNT, `stp-show:${OLD_SLUG}`]),
    ).toBeUndefined();

    const queue = await upgraded.kv.get(`drplay_queue::${ACCOUNT}`);
    const queueValue = queue?.value as {
      tracks?: Array<{ id?: string; stp?: { slug?: string; ep?: string } }>;
    };
    expect(queueValue).toMatchObject({
      v: 2,
      tracks: [
        {
          id: `stp:${STP_ID}:1`,
          stp: { slug: STP_ID, ep: "1" },
        },
      ],
    });
    expect(JSON.stringify(queue?.value)).not.toContain("/raw/poster.webp");
    const session = await upgraded.kv.get(
      `drplay_last_session::${ACCOUNT}`,
    );
    expect(session?.value).toMatchObject({
      time: 4,
      track: { id: `stp:${STP_ID}:1`, stp: { slug: STP_ID, ep: "1" } },
    });

    const localQueue = JSON.parse(
      localStorage.getItem(`drplay_queue::${ACCOUNT}`) ?? "{}",
    ) as { tracks?: Array<{ id?: string; stp?: { slug?: string } }> };
    expect(localQueue.tracks?.[0]?.id).toBe(`stp:${STP_ID}:1`);
    expect(localQueue.tracks?.[0]?.stp?.slug).toBe(STP_ID);
    const localSession = JSON.parse(
      localStorage.getItem(`drplay_last_session::${ACCOUNT}`) ?? "{}",
    ) as { track?: { id?: string; stp?: { slug?: string } } };
    expect(localSession.track?.id).toBe(`stp:${STP_ID}:1`);
    expect(localSession.track?.stp?.slug).toBe(STP_ID);

    expect(invokeMock).toHaveBeenCalledTimes(1);
    const callArgs = invokeMock.mock.calls[0]?.[1] as
      | { records?: Array<{ oldSlug?: string }> }
      | undefined;
    const records = callArgs?.records ?? [];
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.oldSlug).sort()).toEqual([
      OLD_SLUG,
      OLDER_SLUG,
    ]);

    upgraded.close();
    const reopened = new DriveDatabase();
    await reopened.open();
    expect(
      (await reopened.stpShows.get([ACCOUNT, STP_ID]))?.title,
    ).toBe("Show B");
    expect(
      await reopened.stpEpisodes.get([ACCOUNT, STP_ID, "1"]),
    ).toMatchObject({ ep: "1", hasHx: true, hasKp: false });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    reopened.close();
  });

  it("keeps leftover data and marks rows unavailable when the Rust bridge fails", async () => {
    await seedV23Leftovers();
    invokeMock.mockRejectedValue(new Error("tauri unavailable"));

    const upgraded = new DriveDatabase();
    await upgraded.open();

    const nav = await upgraded.syncState.get(
      `drplay_nav_state::${ACCOUNT}`,
    );
    expect(nav?.value).toMatchObject({
      id: `stp-show:${OLD_SLUG}`,
    });

    const visit = await upgraded.folderVisitsV2.get([
      ACCOUNT,
      `stp-show:${OLD_SLUG}`,
    ]);
    expect(visit).toMatchObject({ name: "Show B", unopenable: true });
    const pin = await upgraded.pins.get([ACCOUNT, `stp-show:${OLD_SLUG}`]);
    expect(pin).toMatchObject({ createdAt: 1, unopenable: true });

    const queue = await upgraded.kv.get(`drplay_queue::${ACCOUNT}`);
    expect(queue?.value).toMatchObject({
      tracks: [
        {
          id: `stp:${OLD_SLUG}:1`,
          sourceUnavailable: true,
          stp: { slug: OLD_SLUG, ep: "1" },
        },
      ],
    });
    const localQueue = JSON.parse(
      localStorage.getItem(`drplay_queue::${ACCOUNT}`) ?? "{}",
    ) as { tracks?: Array<{ sourceUnavailable?: boolean }> };
    expect(localQueue.tracks?.[0]?.sourceUnavailable).toBe(true);
    // Never invent a fake openable-looking ID on bridge failure.
    expect(
      JSON.stringify({
        nav: nav?.value,
        visit,
        pin,
        queue: queue?.value,
      }),
    ).not.toMatch(/vs2_[0-9a-f]{16}/);
    upgraded.close();
  });

  it("leaves already-opaque synthetic IDs untouched", async () => {
    const legacy = new LegacyV23Database();
    await legacy.open();
    await legacy.table("syncState").put({
      key: `drplay_nav_state::${ACCOUNT}`,
      value: {
        id: `stp-show:${STP_ID}`,
        history: [{ id: `stp-show:${STP_ID}`, name: "Show B" }],
      },
    });
    await legacy.table("pins").put({
      userEmail: ACCOUNT,
      id: `stp-show:${STP_ID}`,
      updatedAt: 1,
    });
    legacy.close();

    const upgraded = new DriveDatabase();
    await upgraded.open();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(
      await upgraded.pins.get([ACCOUNT, `stp-show:${STP_ID}`]),
    ).toMatchObject({ updatedAt: 1 });
    upgraded.close();
  });
});
