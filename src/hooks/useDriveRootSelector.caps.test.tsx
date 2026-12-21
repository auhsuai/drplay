// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, renderHook } from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {invoke} from "@tauri-apps/api/core";
import {db} from "../db/db";

import {getAppConfig, saveAppConfig} from "../utils/driveApi";

import {getValidToken} from "../utils/apiClient";

import {captureError} from "../utils/errorLog";
import {useDriveStore} from "../store/driveStore";
import {useAuthStore} from "../store/authStore";
import {accountRootFoldersKey} from "../utils/storageKeys";
import {MY_DRIVE_TAB, ROOT_FOLDER_ID, VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME} from "../utils/driveConstants";
import type {RootFolder} from "../utils/rootFolders";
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

import {makeRoots} from "./useDriveRootSelector.testUtils";

describe("commitRootFolders - 20-root total cap across accounts", () => {
  const GOOGLE_A = "a@example.com";
  const TELEGRAM = "telegram:42";
  const rootsWithPrefix = (prefix: string, count: number): RootFolder[] =>
    makeRoots(
      Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1)}`),
    );

  afterEach(() => {
    useAuthStore.setState({ activeAccountId: null });
  });

  it("rejects a commit that would make the cross-account total exceed 20, leaving both accounts untouched", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    const googleRoots = rootsWithPrefix("g", 12);
    const telegramRoots = rootsWithPrefix("t", 8);
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify(googleRoots),
    );
    localStorage.setItem(
      accountRootFoldersKey(TELEGRAM),
      JSON.stringify(telegramRoots),
    );
    useDriveStore.setState({
      appRootFolder: "g1",
      rootFolders: googleRoots,
      currentFolderId: VIRTUAL_ROOT_ID,
      currentFolderName: VIRTUAL_ROOT_NAME,
      folderHistory: [],
    });
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(
        rootsWithPrefix("g", 13),
      );
    });

    expect(committed).toBe(false);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual(googleRoots);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual(telegramRoots);
    expect(useDriveStore.getState().rootFolders).toEqual(googleRoots);
    expect(useDriveStore.getState().appRootFolder).toBe("g1");
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "useDrive",
        message: expect.stringContaining(
          "commit-roots-over-cap",
        ) as unknown as string,
      }),
    );
  });

  it("allows a commit that brings the cross-account total to exactly 20", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    const googleRoots = rootsWithPrefix("g", 12);
    const telegramRoots = rootsWithPrefix("t", 7);
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify(googleRoots),
    );
    localStorage.setItem(
      accountRootFoldersKey(TELEGRAM),
      JSON.stringify(telegramRoots),
    );
    const next = rootsWithPrefix("g", 13);
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(next);
    });

    expect(committed).toBe(true);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual(next);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual(telegramRoots);
    expect(useDriveStore.getState().rootFolders).toEqual(next);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
  });

  it("counts only the new list for the active account (shrinking stays allowed when another account is full)", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    const googleRoots = rootsWithPrefix("g", 12);
    const telegramRoots = rootsWithPrefix("t", 8);
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify(googleRoots),
    );
    localStorage.setItem(
      accountRootFoldersKey(TELEGRAM),
      JSON.stringify(telegramRoots),
    );
    const next = [{ id: "g1", name: "Root g1" }];
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(next);
    });

    expect(committed).toBe(true);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual(next);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual(telegramRoots);
  });
});

