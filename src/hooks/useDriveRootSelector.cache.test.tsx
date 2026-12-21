// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, renderHook } from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {invoke} from "@tauri-apps/api/core";
import {db} from "../db/db";
import {wipeFileRowsForUser} from "../db/fileRows";
import {getAppConfig, saveAppConfig} from "../utils/driveApi";
import {showErrorToast} from "../utils/simpleToast";
import {getValidToken} from "../utils/apiClient";
import {CLEAR_LOCAL_CACHE_CMD} from "../utils/cache";
import {captureError} from "../utils/errorLog";
import {useDriveStore} from "../store/driveStore";
import {useAuthStore} from "../store/authStore";
import {CURRENT_FOLDER_ID_KEY, CURRENT_FOLDER_NAME_KEY, DB_NAV_STATE_KEY, FOLDER_HISTORY_KEY, ROOT_FOLDER_KEY, ROOT_FOLDERS_UPDATED_KEY, USER_EMAIL_KEY, accountCurrentFolderIdKey, accountCurrentFolderNameKey, accountDbNavStateKey, accountFolderHistoryKey, accountRootFolderKey, accountRootFoldersKey, accountRootFoldersUpdatedKey} from "../utils/storageKeys";
import {MY_DRIVE_TAB, ROOT_FOLDER_ID} from "../utils/driveConstants";

import {useDriveRootSelector} from "./useDriveRootSelector";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../utils/apiClient", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../utils/driveApi", () => ({
  saveAppConfig: vi.fn(),
  getAppConfig: vi.fn(),
}));

// The hook resolves the existing toast key through i18next's global `t` and
// surfaces failures via showErrorToast; both are observable seams here.
vi.mock("i18next", () => ({
  t: (key: string) => key,
}));

vi.mock("../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("../utils/cache", () => ({
  CLEAR_LOCAL_CACHE_CMD: "clear_local_cache",
}));

vi.mock("../db/fileRows", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/fileRows")>();
  return {
    ...actual,
    wipeFileRowsForUser: vi.fn(actual.wipeFileRowsForUser),
  };
});

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedSaveAppConfig = vi.mocked(saveAppConfig);
const mockedGetAppConfig = vi.mocked(getAppConfig);
const mockedShowErrorToast = vi.mocked(showErrorToast);

const mockedWipeFileRowsForUser = vi.mocked(wipeFileRowsForUser);
const mockedCaptureError = vi.mocked(captureError);
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDriveStore.setState({
    appRootFolder: null,
    rootFolders: [],
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
    sortOption: "name",
  });
  mockedInvoke.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("tok");
  mockedSaveAppConfig.mockResolvedValue(true);
  mockedGetAppConfig.mockResolvedValue({ status: "missing" });
  useDriveStore.setState({ configError: null, configSync: null });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await db.files.clear();
  await db.syncState.clear();
});


describe("commitRootFolders - account-scoped cache invalidation", () => {
  it("uses the store-wide clear while the owner is still the sentinel", async () => {
    const clearSpy = vi.spyOn(db.files, "clear");
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("wipes only the current account's rows for a real owner", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    const clearSpy = vi.spyOn(db.files, "clear");
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(mockedWipeFileRowsForUser).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("a@x");
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });
});

describe("commitRootFolders - local version marker & nav snapshot invalidation", () => {
  it("writes the version marker and reuses it as saveAppConfig.updatedAt", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    const markerRaw = localStorage.getItem(ROOT_FOLDERS_UPDATED_KEY);
    expect(markerRaw).not.toBeNull();
    const marker = Number(markerRaw);
    expect(Number.isFinite(marker)).toBe(true);

    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig = mockedSaveAppConfig.mock.calls[0]?.[1] as
      Record<string, unknown> | undefined;
    expect(savedConfig?.updatedAt).toBe(marker);
  });

  it("deletes the persisted nav snapshot (Dexie + legacy keys) on commit", async () => {
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: { id: "old-folder", name: "Old", history: [] },
    });
    localStorage.setItem(CURRENT_FOLDER_ID_KEY, "old-folder");
    localStorage.setItem(CURRENT_FOLDER_NAME_KEY, "Old");
    localStorage.setItem(
      FOLDER_HISTORY_KEY,
      JSON.stringify([{ id: "old-folder", name: "Old" }]),
    );

    const { result } = renderHook(() => useDriveRootSelector());
    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(await db.syncState.get(DB_NAV_STATE_KEY)).toBeUndefined();
    expect(localStorage.getItem(CURRENT_FOLDER_ID_KEY)).toBeNull();
    expect(localStorage.getItem(CURRENT_FOLDER_NAME_KEY)).toBeNull();
    expect(localStorage.getItem(FOLDER_HISTORY_KEY)).toBeNull();
  });

  it("still commits when the nav-snapshot delete fails", async () => {
    vi.spyOn(db.syncState, "delete").mockRejectedValue(new Error("dexie boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "commit-nav-state-clear-failed",
        ) as unknown as string,
      }),
    );
  });
});


describe("commitRootFolders - active account scoping (slice 4A)", () => {
  const GOOGLE_A = "a@example.com";
  const TELEGRAM = "telegram:42";

  afterEach(() => {
    useAuthStore.setState({ activeAccountId: null });
  });

  it("writes scoped keys for the active Google account, wipes its rows, and uploads config", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    await db.syncState.put({
      key: accountDbNavStateKey(GOOGLE_A),
      value: { id: "old-folder", name: "Old", history: [] },
    });
    localStorage.setItem(accountCurrentFolderIdKey(GOOGLE_A), "old-folder");
    localStorage.setItem(accountCurrentFolderNameKey(GOOGLE_A), "Old");
    localStorage.setItem(
      accountFolderHistoryKey(GOOGLE_A),
      JSON.stringify([{ id: "old-folder", name: "Old" }]),
    );
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(localStorage.getItem(accountRootFolderKey(GOOGLE_A))).toBe("root-A");
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual([{ id: "root-A", name: "Music" }]);
    expect(
      localStorage.getItem(accountRootFoldersUpdatedKey(GOOGLE_A)),
    ).not.toBeNull();
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBeNull();
    expect(
      await db.syncState.get(accountDbNavStateKey(GOOGLE_A)),
    ).toBeUndefined();
    expect(
      localStorage.getItem(accountCurrentFolderIdKey(GOOGLE_A)),
    ).toBeNull();
    expect(
      localStorage.getItem(accountCurrentFolderNameKey(GOOGLE_A)),
    ).toBeNull();
    expect(localStorage.getItem(accountFolderHistoryKey(GOOGLE_A))).toBeNull();
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith(GOOGLE_A);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
  });

  it("Telegram active commits scoped keys locally and never writes Drive config", async () => {
    useAuthStore.setState({ activeAccountId: TELEGRAM });
    useDriveStore.setState({
      appRootFolder: null,
      rootFolders: [],
      currentFolderId: ROOT_FOLDER_ID,
      currentFolderName: MY_DRIVE_TAB,
      folderHistory: [],
    });
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-T", name: "Music" }]);
    });

    expect(localStorage.getItem(accountRootFolderKey(TELEGRAM))).toBe("root-T");
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual([{ id: "root-T", name: "Music" }]);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith(TELEGRAM);
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(mockedGetAppConfig).not.toHaveBeenCalled();
    expect(mockedShowErrorToast).not.toHaveBeenCalled();
  });

  it("does not upload the cloud config when the active account changes mid-commit", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    let resolveToken: (v: string | null) => void = () => {};
    mockedGetValidToken.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveToken = resolve;
        }),
    );
    const { result } = renderHook(() => useDriveRootSelector());

    let commitPromise: Promise<boolean> = Promise.resolve(false);
    act(() => {
      commitPromise = result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });
    await vi.waitFor(() => {
      expect(mockedGetValidToken).toHaveBeenCalledTimes(1);
    });
    act(() => {
      useAuthStore.setState({ activeAccountId: TELEGRAM });
    });
    await act(async () => {
      resolveToken("tok");
      await commitPromise;
    });

    expect(localStorage.getItem(accountRootFolderKey(GOOGLE_A))).toBe("root-A");
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
  });
});

