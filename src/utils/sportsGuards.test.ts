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
import { buildSportsRootFolder, SPORTS_ROOT_ID } from "./sportsRoot";
import type { RootFolder } from "./rootFolders";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const ACCOUNT = "me@example.com";

const SPORTS_TRACK: Track = {
  id: "sports-match:abc123",
  title: "Home vs Away",
  artist: "",
  streamUrl: "",
  source: "sports",
};

const SPORTS_ITEM: DriveItem = {
  id: "sports-match:abc123",
  title: "Home vs Away",
  isFolder: false,
  sourceKind: "sports",
  trackInfo: SPORTS_TRACK,
};

const SPORTS_FOLDER: DriveItem = {
  id: "sports-match:abc123",
  title: "Home vs Away",
  isFolder: true,
  sourceKind: "sports",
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

describe("sports synthetic id guards", () => {
  it("marks sports synthetic folders read-only for writes", () => {
    const rootFolders: RootFolder[] = [
      { id: "root-A", name: "Root A", source: "google" },
      buildSportsRootFolder(),
    ];
    for (const folderId of [
      SPORTS_ROOT_ID,
      "sports-match:abc123",
      "sports-src:abc123:abc123:footybite:ff",
    ]) {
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
  });

  it("keeps sports match/source detail ids read-only even without a sports root configured", () => {
    const rootFolders: RootFolder[] = [
      { id: "root-A", name: "Root A", source: "google" },
      { id: "root-B", name: "Root B", source: "google" },
    ];
    for (const folderId of [
      "sports-match:abc123",
      "sports-src:abc123:abc123:footybite:ff",
      SPORTS_ROOT_ID,
    ]) {
      expect(
        resolveFolderPermissions({
          currentFolderId: folderId,
          folderHistory: [],
          rootFolders,
        }),
      ).toMatchObject({
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
        isHhpandaContext: true,
      });
    }
  });

  it("strips the synthetic sports root from local and remote cloud root configs", () => {
    const localRoots: RootFolder[] = [
      { id: "root-A", name: "Root A" },
      buildSportsRootFolder(),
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
          { id: "sports", name: "Thể thao", source: "sports" },
        ],
      },
      localRoots: [],
      localUpdatedAt: 0,
    });
    expect(remote.proposed.map((root) => root.id)).toEqual(["root-A"]);
  });

  it("excludes sports rows from cloud watch and collections documents", async () => {
    await db.recentTracks.put({
      id: SPORTS_TRACK.id,
      track: SPORTS_TRACK,
      userEmail: ACCOUNT,
      createdAt: 100,
    });
    await db.playCounts.put({
      id: SPORTS_TRACK.id,
      track: SPORTS_TRACK,
      count: 2,
      userEmail: ACCOUNT,
    });
    await db.folderVisits.put({
      id: SPORTS_ROOT_ID,
      name: "Thể thao",
      count: 1,
      lastVisited: 100,
      userEmail: ACCOUNT,
    });
    await db.favorites.put({
      ...SPORTS_TRACK,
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
      tracks: [SPORTS_TRACK],
    });
    await db.pins.put({
      id: "sports-match:abc123",
      userEmail: ACCOUNT,
      createdAt: 100,
      updatedAt: 100,
    });

    const watch = await collectWatchDoc(ACCOUNT, "2026-12-30T00:00:00.000Z");
    expect(watch.recentTracks).toEqual([]);
    expect(watch.playCounts).toEqual([]);
    expect(watch.folderVisits).toEqual([]);
    const collections = await collectCollectionsDoc(
      ACCOUNT,
      "2026-12-30T00:00:00.000Z",
    );
    expect(collections.favorites).toEqual([]);
    expect(collections.pins).toEqual([]);
    expect(collections.playlists[0]?.tracks).toEqual([]);
    expect(JSON.stringify({ watch, collections })).not.toContain("sports");
  });

  it("rejects sports synthetic tracks in the cloud sync parser", () => {
    expect(
      parseSyncedTrack({
        id: "sports-match:abc123",
        title: "Home vs Away",
        artist: "",
        streamUrl: "",
        source: "sports",
      }),
    ).toBeNull();
    expect(
      parseSyncedTrack({
        id: "sports-src:abc123:abc123:footybite:ff",
        title: "Source",
        artist: "",
        streamUrl: "",
      }),
    ).toBeNull();
  });

  it("treats sports items as non-Drive for bulk download and Telegram copy", () => {
    expect(hasDriveItems([SPORTS_ITEM])).toBe(false);
    expect(hasDriveItems([SPORTS_FOLDER])).toBe(false);
    expect(driveToTelegramFileInputForItem(SPORTS_ITEM)).toBeNull();
    expect(isDriveToTelegramFolderItem(SPORTS_FOLDER)).toBe(false);
  });

  it("hides the sports root from display-filter roots while the gate is off", () => {
    const roots: RootFolder[] = [
      { id: "root-A", name: "Root A" },
      { id: "sports", name: "Thể thao", source: "sports" },
    ];
    const inactive = {
      language: "en" as const,
      conditions: [],
      errors: [],
      input: "",
    };
    const input = {
      accountId: ACCOUNT,
      roots,
      files: [],
      metadata: new Map(),
      playCounts: new Map(),
      recentTracks: new Map(),
      telegramTracks: [],
    };
    setHhpandaGateEnabled(false);
    const off = buildDisplayFilterEvaluation(input, inactive, {
      currentFolderId: "root-A",
    });
    expect(off.roots.map((root) => root.id)).toEqual(["root-A"]);

    setHhpandaGateEnabled(true);
    const on = buildDisplayFilterEvaluation(input, inactive, {
      currentFolderId: "root-A",
    });
    expect(on.roots.map((root) => root.id)).toEqual(["root-A", "sports"]);
  });
});
