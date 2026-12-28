// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import type { DriveItem, Track } from "../types";
import { resolveFolderPermissions } from "./rootPermissions";
import { buildDisplayFilterEvaluation } from "../search/displayFilter";
import { selectAuthoritativeRoots } from "../hooks/driveInit/rootReconciliation";
import { parseSyncedTrack } from "./sync/syncDocs/types";
import { collectCollectionsDoc, collectWatchDoc } from "./sync/syncRows";
import { hasDriveItems } from "../hooks/useBulkDownload/bulkDownloadModel";
import {
  driveToTelegramFileInputForItem,
  isDriveToTelegramFolderItem,
} from "./driveToTelegram";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import { buildStpRootFolder } from "./sieutamphimRoot";
import type { RootFolder } from "./rootFolders";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const ACCOUNT = "me@example.com";

const STP_EPISODE: Track = {
  id: "stp:show-a:1",
  title: "Tập 1",
  artist: "hx",
  streamUrl: "",
  source: "sieutamphim",
  originalName: "Tập 1.mp4",
  stp: {
    slug: "show-a",
    ep: "1",
    servers: ["hx"],
    hasHx: true,
    hasKp: false,
  },
};

const STP_ITEM: DriveItem = {
  id: "stp:show-a:1",
  title: "Tập 1",
  isFolder: false,
  sourceKind: "sieutamphim",
  trackInfo: STP_EPISODE,
};

const STP_FOLDER: DriveItem = {
  id: "stp-show:show-a",
  title: "Show A",
  isFolder: true,
  sourceKind: "sieutamphim",
};

async function clearAll(): Promise<void> {
  await Promise.all([
    db.recentTracks.clear(),
    db.playCounts.clear(),
    db.folderVisits.clear(),
    db.favorites.clear(),
    db.playlists.clear(),
    db.pins.clear(),
  ]);
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await clearAll();
});

describe("sieutamphim synthetic id guards", () => {
  it("marks stp root/show/episode permissions read-only for writes", () => {
    const rootFolders: RootFolder[] = [
      { id: "root-A", name: "Root A", source: "google" },
      buildStpRootFolder(),
    ];
    for (const folderId of ["stp-show:show-a", "sieutamphim"]) {
      const permissions = resolveFolderPermissions({
        currentFolderId: folderId,
        folderHistory: [],
        rootFolders,
      });
      expect(permissions).toMatchObject({
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
        isHhpandaContext: true,
      });
    }
    const rootPermissions = resolveFolderPermissions({
      currentFolderId: "sieutamphim",
      folderHistory: [],
      rootFolders,
    });
    expect(rootPermissions.isHhpandaContext).toBe(true);
  });

  it("strips the synthetic stp root from local and remote cloud root configs", () => {
    const localRoots: RootFolder[] = [
      { id: "root-A", name: "Root A" },
      buildStpRootFolder(),
    ];
    expect(
      selectAuthoritativeRoots({
        remoteConfig: null,
        localRoots,
        localUpdatedAt: 1,
      }).proposed,
    ).toEqual([{ id: "root-A", name: "Root A" }]);

    const remote = selectAuthoritativeRoots({
      remoteConfig: {
        updatedAt: 100,
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "Root A" },
          { id: "sieutamphim", name: "Siêu Tầm Phim", source: "sieutamphim" },
        ],
      },
      localRoots: [],
      localUpdatedAt: 0,
    });
    expect(remote.proposed.map((root) => root.id)).toEqual(["root-A"]);
  });

  it("excludes stp rows from cloud watch and collections documents", async () => {
    await db.recentTracks.put({
      id: STP_EPISODE.id,
      track: STP_EPISODE,
      userEmail: ACCOUNT,
      createdAt: 100,
    });
    await db.playCounts.put({
      id: STP_EPISODE.id,
      track: STP_EPISODE,
      count: 2,
      userEmail: ACCOUNT,
    });
    await db.folderVisits.put({
      id: "stp-show:show-a",
      name: "Show A",
      count: 1,
      lastVisited: 100,
      userEmail: ACCOUNT,
    });
    await db.favorites.put({
      ...STP_EPISODE,
      userEmail: ACCOUNT,
      createdAt: 100,
      updatedAt: 100,
    });
    await db.playlists.put({
      id: "p1",
      userEmail: ACCOUNT,
      name: "Mix",
      createdAt: 100,
      updatedAt: 100,
      tracks: [STP_EPISODE],
    });
    await db.pins.put({
      id: "stp-show:show-a",
      userEmail: ACCOUNT,
      createdAt: 100,
      updatedAt: 100,
    });

    const watch = await collectWatchDoc(ACCOUNT, "2026-12-29T00:00:00.000Z");
    expect(watch.recentTracks).toEqual([]);
    expect(watch.playCounts).toEqual([]);
    expect(watch.folderVisits).toEqual([]);
    const collections = await collectCollectionsDoc(
      ACCOUNT,
      "2026-12-29T00:00:00.000Z",
    );
    expect(collections.favorites).toEqual([]);
    expect(collections.pins).toEqual([]);
    expect(collections.playlists[0]?.tracks).toEqual([]);
    expect(JSON.stringify({ watch, collections })).not.toContain("stp");
    expect(JSON.stringify({ watch, collections })).not.toContain("sieutamphim");
  });

  it("rejects synthetic stp tracks in the cloud sync parser", () => {
    expect(
      parseSyncedTrack({
        id: "stp:show-a:1",
        title: "Tập 1",
        artist: "",
        streamUrl: "",
        source: "sieutamphim",
      }),
    ).toBeNull();
    expect(
      parseSyncedTrack({
        id: "stp-show:show-a",
        title: "Show A",
        artist: "",
        streamUrl: "",
      }),
    ).toBeNull();
  });

  it("treats stp items as non-Drive for bulk download and Telegram copy", () => {
    expect(hasDriveItems([STP_ITEM])).toBe(false);
    expect(hasDriveItems([STP_FOLDER])).toBe(false);
    expect(hasDriveItems([STP_FOLDER, { id: "d1", title: "x", isFolder: false }])).toBe(
      true,
    );
    expect(driveToTelegramFileInputForItem(STP_ITEM)).toBeNull();
    expect(isDriveToTelegramFolderItem(STP_FOLDER)).toBe(false);
  });

  it("keeps gate gating for both roots in search display filter roots", () => {
    const roots: RootFolder[] = [
      { id: "root-A", name: "Root A" },
      { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
      { id: "sieutamphim", name: "Siêu Tầm Phim", source: "sieutamphim" },
    ];
    setHhpandaGateEnabled(false);
    const inactive = {
      language: "en" as const,
      conditions: [],
      errors: [],
      input: "",
    };
    const off = buildDisplayFilterEvaluation(
      {
        accountId: ACCOUNT,
        roots,
        files: [],
        metadata: new Map(),
        playCounts: new Map(),
        recentTracks: new Map(),
        telegramTracks: [],
      },
      inactive,
      { currentFolderId: "root-A" },
    );
    expect(off.roots.map((root) => root.id)).toEqual(["root-A"]);
    expect(
      off.roots.some((root) => root.source === "sieutamphim"),
    ).toBe(false);

    setHhpandaGateEnabled(true);
    const on = buildDisplayFilterEvaluation(
      {
        accountId: ACCOUNT,
        roots,
        files: [],
        metadata: new Map(),
        playCounts: new Map(),
        recentTracks: new Map(),
        telegramTracks: [],
      },
      inactive,
      { currentFolderId: "root-A" },
    );
    expect(on.roots.map((root) => root.id)).toEqual([
      "root-A",
      "hhpanda",
      "sieutamphim",
    ]);
  });
});
