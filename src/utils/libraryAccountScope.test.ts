// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { ACTIVE_ACCOUNT_KEY, USER_EMAIL_KEY } from "./storageKeys";

vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
vi.mock("./simpleToast", () => ({ showErrorToast: vi.fn() }));
vi.mock("../i18n", () => ({ default: { t: (key: string) => key } }));

import {
  metadataRowKey,
  metadataRowKeyFor,
  wipePersistedMetadataCacheForUser,
} from "./metadata";
import { cacheTrackMetadata } from "./metadata/cache";
import {
  persistFolderMap,
  readFolderMap,
  UPLOAD_FOLDER_MAP_KEY_PREFIX,
} from "./uploadFolderMapStore";
import {
  listResumableUploadSessions,
  putUploadSession,
} from "./uploadSessionStore";
import { getFavorites } from "./favorites";
import { getPinnedIds } from "./pins";
import { createPlaylist, getPlaylists } from "./playlists";
import { getRecentlyPlayed, recordPlay } from "./history";
import {
  audioEditorWorkspaceId,
  loadDashboardSettings,
  saveDashboardSettings,
  DEFAULT_DASHBOARD_SETTINGS,
} from "../audioEditor/settings";

const GOOGLE = "google@example.com";
const TELEGRAM = "telegram:42";

function setActive(accountId: string | null): void {
  useAuthStore.setState({ activeAccountId: accountId });
  if (accountId === null) localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
  else localStorage.setItem(ACTIVE_ACCOUNT_KEY, accountId);
}

function makeRow(userEmail: string) {
  return {
    uploadId: "up-1",
    userEmail,
    filePath: "C:\\a.mp3",
    parentId: "folder-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 10,
    chunkSize: 1,
    sessionUri: "https://upload.example/session/SECRET",
    uploadedBytes: 1,
    status: "uploading" as const,
    updatedAt: Date.now(),
  };
}

beforeEach(async () => {
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: null });
  await db.kv.clear();
  await db.metadataCache.clear();
  await db.favorites.clear();
  await db.pins.clear();
  await db.playlists.clear();
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
});

afterEach(async () => {
  useAuthStore.setState({ activeAccountId: null });
  localStorage.clear();
  await db.kv.clear();
  await db.metadataCache.clear();
  await db.favorites.clear();
  await db.pins.clear();
  await db.playlists.clear();
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
});

describe("library data owner follows activeAccountId", () => {
  it("metadata cache key/rows isolate Telegram active from Google email", async () => {
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    setActive(TELEGRAM);
    expect(metadataRowKey("f1")).toBe(metadataRowKeyFor(TELEGRAM, "f1"));
    expect(metadataRowKey("f1")).not.toBe(metadataRowKeyFor(GOOGLE, "f1"));

    cacheTrackMetadata("f1", {
      title: "Telegram title",
      artist: "A",
      duration: 1,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      v: 5,
    });
    await vi.waitFor(async () => {
      expect(
        await db.metadataCache.get(metadataRowKeyFor(TELEGRAM, "f1")),
      ).toBeDefined();
    });
    expect(
      await db.metadataCache.get(metadataRowKeyFor(GOOGLE, "f1")),
    ).toBeUndefined();
  });

  it("metadata rows are distinct and scoped wipe removes only Google prefix", async () => {
    setActive(GOOGLE);
    const googleKey = metadataRowKey("f1");
    setActive(TELEGRAM);
    const telegramKey = metadataRowKey("f1");
    await db.metadataCache.bulkPut([
      {
        key: googleKey,
        entry: { version: 2, ts: Date.now(), data: { v: 5 } },
      },
      {
        key: telegramKey,
        entry: { version: 2, ts: Date.now(), data: { v: 5 } },
      },
    ]);

    await wipePersistedMetadataCacheForUser(GOOGLE);

    expect(await db.metadataCache.get(googleKey)).toBeUndefined();
    expect(await db.metadataCache.get(telegramKey)).toBeDefined();
  });

  it("upload folder maps carry the active owner and hide other accounts", async () => {
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    setActive(TELEGRAM);
    await persistFolderMap("batch-1", {
      createdAt: Date.now(),
      dirs: ["a"],
      map: { a: "id-a" },
    });
    const stored = await db.kv.get(`${UPLOAD_FOLDER_MAP_KEY_PREFIX}batch-1`);
    expect(
      (stored?.value as { userEmail?: string } | undefined)?.userEmail,
    ).toBe(TELEGRAM);
    expect((await readFolderMap("batch-1"))?.map).toEqual({ a: "id-a" });

    setActive(GOOGLE);
    expect(await readFolderMap("batch-1")).toBeNull();
  });

  it("Telegram active never reads ownerless legacy folder maps", async () => {
    await db.kv.put({
      key: `${UPLOAD_FOLDER_MAP_KEY_PREFIX}legacy`,
      value: { createdAt: Date.now(), dirs: ["a"], map: { a: "id-a" } },
    });
    setActive(TELEGRAM);
    expect(await readFolderMap("legacy")).toBeNull();
  });

  it("upload sessions are keyed by active account id and stay isolated", async () => {
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    setActive(TELEGRAM);
    await putUploadSession(makeRow(GOOGLE));
    const rows = await listResumableUploadSessions();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userEmail).toBe(TELEGRAM);
    expect(await db.uploadSessions.get([TELEGRAM, "up-1"])).toBeDefined();
    expect(await db.uploadSessions.get([GOOGLE, "up-1"])).toBeUndefined();

    setActive(GOOGLE);
    expect(await listResumableUploadSessions()).toEqual([]);
  });

  it("favorites, pins, playlists, history use active id, not Google email", async () => {
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    setActive(TELEGRAM);
    await db.favorites.put({
      id: "t1",
      title: "T",
      artist: "A",
      streamUrl: "",
      userEmail: TELEGRAM,
      createdAt: 1,
    });
    await db.favorites.put({
      id: "g1",
      title: "G",
      artist: "A",
      streamUrl: "",
      userEmail: GOOGLE,
      createdAt: 2,
    });
    await db.pins.bulkPut([
      { id: "tg-pin", userEmail: TELEGRAM, createdAt: 1, updatedAt: 1 },
      { id: "g-pin", userEmail: GOOGLE, createdAt: 1, updatedAt: 1 },
    ]);
    await createPlaylist("Telegram list");
    await recordPlay({
      id: "tg-track",
      title: "TG",
      artist: "A",
      streamUrl: "",
    });

    expect((await getFavorites()).map((f) => f.id)).toEqual(["t1"]);
    expect(await getPinnedIds()).toEqual(["tg-pin"]);
    expect((await getPlaylists()).map((p) => p.name)).toEqual([
      "Telegram list",
    ]);
    expect((await getRecentlyPlayed()).map((t) => t.id)).toEqual(["tg-track"]);

    setActive(GOOGLE);
    expect((await getFavorites()).map((f) => f.id)).toEqual(["g1"]);
    expect(await getPinnedIds()).toEqual(["g-pin"]);
    expect(await getPlaylists()).toEqual([]);
    expect(await getRecentlyPlayed()).toEqual([]);
  });

  it("audio editor dashboard config and workspace ids are account-scoped", () => {
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    setActive(GOOGLE);
    saveDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      sourceFolderId: "google-folder",
    });
    expect(loadDashboardSettings().sourceFolderId).toBe("google-folder");
    expect(audioEditorWorkspaceId("episode-1")).toBe(
      "google_example.com-episode-1",
    );

    setActive(TELEGRAM);
    expect(loadDashboardSettings().sourceFolderId).toBe("");
    saveDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      sourceFolderId: "telegram-folder",
    });
    expect(loadDashboardSettings().sourceFolderId).toBe("telegram-folder");
    expect(audioEditorWorkspaceId("episode-1")).toBe("telegram_42-episode-1");

    setActive(GOOGLE);
    expect(loadDashboardSettings().sourceFolderId).toBe("google-folder");
  });
});
