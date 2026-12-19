// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import {
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  SORT_OPTION_KEY,
  USER_EMAIL_KEY,
  DB_NAV_STATE_KEY,
  CURRENT_FOLDER_ID_KEY,
  CURRENT_FOLDER_NAME_KEY,
  FOLDER_HISTORY_KEY,
  accountRootFolderKey,
  accountRootFoldersKey,
  accountSortOptionKey,
  accountDbNavStateKey,
} from "../utils/storageKeys";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { getValidToken, fetchWithAuth } from "../utils/apiClient";
import { getAppConfig, saveAppConfig } from "../utils/driveApi";
import { captureError } from "../utils/errorLog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

vi.mock("../utils/apiClient", () => ({
  getValidToken: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

vi.mock("../utils/driveApi", () => ({
  getAppConfig: vi.fn(),
  saveAppConfig: vi.fn(),
  FOLDER_MIME: "application/vnd.google-apps.folder",
}));

vi.mock("../utils/cache", () => ({
  CLEAR_LOCAL_CACHE_CMD: "clear_local_cache",
}));

vi.mock("../utils/history", () => ({ recordFolderVisit: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedFetchWithAuth = vi.mocked(fetchWithAuth);
const mockedGetAppConfig = vi.mocked(getAppConfig);
const mockedSaveAppConfig = vi.mocked(saveAppConfig);
const mockedCaptureError = vi.mocked(captureError);

type AppConfigReadResult = Awaited<ReturnType<typeof getAppConfig>>;
const foundConfig = (config: Record<string, unknown>): AppConfigReadResult => ({
  status: "found",
  config,
});

function okFolderResponse(name: string): Response {
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        name,
        mimeType: "application/vnd.google-apps.folder",
      }),
  } as unknown as Response;
}

const GOOGLE_A = "a@example.com";
const GOOGLE_B = "b@example.com";
const TELEGRAM = "telegram:42";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDriveStore.setState({
    appRootFolder: null,
    rootFolders: [],
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
    sortOption: "modifiedTime desc",
    isHydrated: false,
    configError: null,
    configSync: null,
  });
  useAuthStore.setState({ activeAccountId: null });
  mockedInvoke.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("tok");
  mockedFetchWithAuth.mockImplementation((url) => {
    const text = typeof url === "string" ? url : url.url;
    if (text.includes("root-A"))
      return Promise.resolve(okFolderResponse("Root A"));
    if (text.includes("root-B"))
      return Promise.resolve(okFolderResponse("Root B"));
    if (text.includes("root-T"))
      return Promise.resolve(okFolderResponse("Root T"));
    return Promise.resolve(okFolderResponse("Root"));
  });
  mockedSaveAppConfig.mockResolvedValue(true);
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  useAuthStore.setState({ activeAccountId: null });
  await db.files.clear();
  await db.syncState.clear();
});

describe("useDrive account-scoped roots/nav/sort", () => {
  it("migrates legacy Google root/nav/sort keys into the Google account and removes legacy copies", async () => {
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE_A);
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    localStorage.setItem(
      ROOT_FOLDERS_KEY,
      JSON.stringify([{ id: "root-A", name: "Root A" }]),
    );
    localStorage.setItem(ROOT_FOLDERS_UPDATED_KEY, "123");
    localStorage.setItem(SORT_OPTION_KEY, "name");
    localStorage.setItem(CURRENT_FOLDER_ID_KEY, "old-folder");
    localStorage.setItem(CURRENT_FOLDER_NAME_KEY, "Old Folder");
    localStorage.setItem(FOLDER_HISTORY_KEY, JSON.stringify([]));
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: { id: "old-folder", name: "Old Folder", history: [] },
    });
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "Root A" }],
      }),
    );

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("old-folder");
    });
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().sortOption).toBe("name");
    expect(localStorage.getItem(accountRootFolderKey(GOOGLE_A))).toBe("root-A");
    expect(
      localStorage.getItem(accountRootFoldersKey(GOOGLE_A)),
    ).not.toBeNull();
    expect(localStorage.getItem(accountSortOptionKey(GOOGLE_A))).toBe("name");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBeNull();
    expect(localStorage.getItem(ROOT_FOLDERS_KEY)).toBeNull();
    expect(localStorage.getItem(SORT_OPTION_KEY)).toBeNull();
    expect(await db.syncState.get(DB_NAV_STATE_KEY)).toBeUndefined();
    expect(
      await db.syncState.get(accountDbNavStateKey(GOOGLE_A)),
    ).toBeDefined();
  });

  it("switching active Google A -> Google B loads B's isolated root/nav/sort and keeps A intact", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    localStorage.setItem(accountRootFolderKey(GOOGLE_A), "root-A");
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify([{ id: "root-A", name: "Root A" }]),
    );
    localStorage.setItem(accountSortOptionKey(GOOGLE_A), "name");
    localStorage.setItem(accountRootFolderKey(GOOGLE_B), "root-B");
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_B),
      JSON.stringify([{ id: "root-B", name: "Root B" }]),
    );
    localStorage.setItem(accountSortOptionKey(GOOGLE_B), "size desc");
    await db.syncState.put({
      key: accountDbNavStateKey(GOOGLE_A),
      value: { id: "folder-A", name: "Folder A", history: [] },
    });
    await db.syncState.put({
      key: accountDbNavStateKey(GOOGLE_B),
      value: { id: "folder-B", name: "Folder B", history: [] },
    });
    mockedGetAppConfig.mockImplementation(() => {
      const active = useAuthStore.getState().activeAccountId;
      return Promise.resolve(
        foundConfig({
          rootFolderId: active === GOOGLE_A ? "root-A" : "root-B",
          rootFolders: [
            active === GOOGLE_A
              ? { id: "root-A", name: "Root A" }
              : { id: "root-B", name: "Root B" },
          ],
        }),
      );
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    expect(useDriveStore.getState().currentFolderId).toBe("folder-A");
    await waitFor(() => {
      expect(useDriveStore.getState().sortOption).toBe("name");
    });

    act(() => {
      useAuthStore.setState({ activeAccountId: GOOGLE_B });
    });

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-B");
    });
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-B", name: "Root B" },
    ]);
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("folder-B");
    });
    expect(useDriveStore.getState().sortOption).toBe("size desc");
    // Account A's persisted data was not overwritten by the switch.
    expect(localStorage.getItem(accountRootFolderKey(GOOGLE_A))).toBe("root-A");
    expect(localStorage.getItem(accountSortOptionKey(GOOGLE_A))).toBe("name");
    const navA = await db.syncState.get(accountDbNavStateKey(GOOGLE_A));
    expect(navA?.value).toMatchObject({ id: "folder-A" });
  });

  it("Telegram active with a connected Google token never reads Google roots or calls Drive", async () => {
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE_A);
    localStorage.setItem(accountRootFolderKey(GOOGLE_A), "root-A");
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify([{ id: "root-A", name: "Root A" }]),
    );
    useAuthStore.setState({ activeAccountId: TELEGRAM });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });
    expect(useDriveStore.getState().appRootFolder).toBeNull();
    expect(useDriveStore.getState().rootFolders).toEqual([]);
    expect(mockedGetAppConfig).not.toHaveBeenCalled();
    expect(mockedFetchWithAuth).not.toHaveBeenCalled();
  });

  it("Telegram active reads its own scoped root without touching Drive API", async () => {
    localStorage.setItem(accountRootFolderKey(TELEGRAM), "root-T");
    localStorage.setItem(
      accountRootFoldersKey(TELEGRAM),
      JSON.stringify([{ id: "root-T", name: "Root T" }]),
    );
    useAuthStore.setState({ activeAccountId: TELEGRAM });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-T");
    });
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-T", name: "Root T" },
    ]);
    expect(mockedGetAppConfig).not.toHaveBeenCalled();
  });

  it("restores scoped nav and persists new navigation under the active account only", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    localStorage.setItem(accountRootFolderKey(GOOGLE_A), "root-A");
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify([{ id: "root-A", name: "Root A" }]),
    );
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "Root A" }],
      }),
    );

    renderHook(() => useDrive(true, "tok1"));
    await waitFor(() => {
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });

    act(() => {
      useDriveStore.getState().setCurrentFolderId("folder-X");
      useDriveStore.getState().setCurrentFolderName("Folder X");
    });

    await waitFor(async () => {
      const saved = await db.syncState.get(accountDbNavStateKey(GOOGLE_A));
      expect(saved?.value).toMatchObject({ id: "folder-X" });
    });
    expect(
      await db.syncState.get(accountDbNavStateKey(GOOGLE_B)),
    ).toBeUndefined();
  });

  it("ignores an in-flight Google init result after active account switches to Telegram", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    localStorage.setItem(accountRootFolderKey(GOOGLE_A), "root-A");
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify([{ id: "root-A", name: "Root A" }]),
    );
    let resolveConfig: (v: AppConfigReadResult) => void = () => {};
    mockedGetAppConfig.mockImplementation(
      () =>
        new Promise<AppConfigReadResult>((resolve) => {
          resolveConfig = resolve;
        }),
    );

    renderHook(() => useDrive(true, "tok1"));
    await waitFor(() => {
      expect(mockedGetAppConfig).toHaveBeenCalledTimes(1);
    });

    act(() => {
      useAuthStore.setState({ activeAccountId: TELEGRAM });
    });
    await waitFor(() => {
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });
    expect(useDriveStore.getState().appRootFolder).toBeNull();

    await act(async () => {
      resolveConfig(
        foundConfig({
          rootFolderId: "root-A",
          rootFolders: [{ id: "root-A", name: "Root A" }],
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(useDriveStore.getState().appRootFolder).toBeNull();
    expect(useDriveStore.getState().rootFolders).toEqual([]);
    expect(mockedCaptureError).not.toHaveBeenCalledWith(
      expect.objectContaining({ level: "error" }),
    );
  });

  it("multi-root and virtual nav stay isolated per account", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    localStorage.setItem(accountRootFolderKey(GOOGLE_A), "root-A");
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify([
        { id: "root-A", name: "Root A" },
        { id: "root-B", name: "Root B" },
      ]),
    );
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "Root A" },
          { id: "root-B", name: "Root B" },
        ],
      }),
    );
    renderHook(() => useDrive(true, "tok1"));
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
  });
});
