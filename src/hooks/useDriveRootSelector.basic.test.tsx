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

import {ROOT_FOLDER_KEY, ROOT_FOLDERS_KEY} from "../utils/storageKeys";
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

import {makeRoots, readStoredRoots} from "./useDriveRootSelector.testUtils";

describe("commitRootFolders - single root", () => {
  it("lands a single Telegram root on its app-local alias instead of My Drive", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        {
          id: "telegram--1001",
          name: "Saved Channel",
          source: "telegram",
          telegramPeerId: "-1001",
        },
      ]);
    });

    expect(committed).toBe(true);
    const state = useDriveStore.getState();
    expect(state.currentFolderId).toBe("telegram--1001");
    expect(state.currentFolderName).toBe("Saved Channel");
  });

  it("writes both localStorage keys, lands on the root, and saves one config", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(readStoredRoots()).toEqual([{ id: "root-A", name: "Music" }]);

    const state = useDriveStore.getState();
    expect(state.rootFolders).toEqual([{ id: "root-A", name: "Music" }]);
    expect(state.appRootFolder).toBe("root-A");
    expect(state.currentFolderId).toBe("root-A");
    expect(state.currentFolderName).toBe(MY_DRIVE_TAB);
    expect(state.folderHistory).toEqual([]);

    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig: Record<string, unknown> = {
      rootFolderId: "root-A",
      rootFolderName: "Music",
      rootFolders: [{ id: "root-A", name: "Music" }],
      updatedAt: expect.any(Number),
    };
    // P3: the document is written by appConfigDoc.updateAppConfig, which
    // forwards its (absent) signal as the third argument.
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      savedConfig,
      undefined,
    );
  });
});

describe("commitRootFolders - multiple roots", () => {
  it("lands on the virtual root, keeps the primary in the legacy key, and saves one config", async () => {
    const { result } = renderHook(() => useDriveRootSelector());
    const roots = makeRoots(["root-A", "root-B"]);

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(roots);
    });

    expect(committed).toBe(true);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(readStoredRoots()).toEqual(roots);

    const state = useDriveStore.getState();
    expect(state.rootFolders).toEqual(roots);
    expect(state.appRootFolder).toBe("root-A");
    expect(state.currentFolderId).toBe(VIRTUAL_ROOT_ID);
    expect(state.currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(state.folderHistory).toEqual([]);

    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig: Record<string, unknown> = {
      rootFolderId: "root-A",
      rootFolderName: "Root root-A",
      rootFolders: roots,
      updatedAt: expect.any(Number),
    };
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      savedConfig,
      undefined,
    );
  });

  it("accepts exactly 20 roots", async () => {
    const { result } = renderHook(() => useDriveRootSelector());
    const roots = makeRoots(
      Array.from({ length: 20 }, (_, i) => `r${String(i + 1)}`),
    );

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(roots);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().rootFolders).toEqual(roots);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
  });
});


describe("commitRootFolders - multi-source roots", () => {
  it("persists source, resourceKey and capabilities to local storage and the cloud payload", async () => {
    const roots: RootFolder[] = [
      { id: "g1", name: "My Drive", source: "google" },
      {
        id: "s1",
        name: "Shared",
        source: "shared",
        resourceKey: "rk-1",
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: false,
          canDelete: false,
        },
      },
      {
        id: "telegram:42",
        name: "Saved",
        source: "telegram",
        capabilities: { canDownload: true },
      },
    ];
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(roots);
    });

    expect(committed).toBe(true);
    expect(readStoredRoots()).toEqual(roots);
    expect(useDriveStore.getState().rootFolders).toEqual(roots);
    expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      expect.objectContaining({
        rootFolderId: "g1",
        rootFolderName: "My Drive",
        rootFolders: roots,
      }),
      undefined,
    );
  });
});

describe("commitRootFolders - invalid input", () => {
  beforeEach(() => {
    localStorage.setItem(ROOT_FOLDER_KEY, "keep-me");
    localStorage.setItem(ROOT_FOLDERS_KEY, "keep-list");
    useDriveStore.setState({
      appRootFolder: "keep-me",
      rootFolders: [{ id: "keep-me", name: "Keep" }],
      currentFolderId: "keep-me",
      currentFolderName: "Keep",
      folderHistory: [{ id: "keep-me", name: "Keep" }],
    });
  });

  it.each([
    [
      "21 roots",
      makeRoots(Array.from({ length: 21 }, (_, i) => `r${String(i + 1)}`)),
    ],
    [
      "duplicate ids",
      [
        { id: "dup", name: "One" },
        { id: "dup", name: "Two" },
      ],
    ],
    ["a blank id", [{ id: "", name: "Nobody" }]],
  ])(
    "rejects %s without touching store or localStorage",
    async (_label, roots) => {
      const { result } = renderHook(() => useDriveRootSelector());

      let committed: boolean | undefined;
      await act(async () => {
        committed = await result.current.commitRootFolders(roots);
      });

      expect(committed).toBe(false);
      expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("keep-me");
      expect(localStorage.getItem(ROOT_FOLDERS_KEY)).toBe("keep-list");
      expect(useDriveStore.getState().rootFolders).toEqual([
        { id: "keep-me", name: "Keep" },
      ]);
      expect(useDriveStore.getState().appRootFolder).toBe("keep-me");
      expect(useDriveStore.getState().currentFolderId).toBe("keep-me");
      expect(useDriveStore.getState().currentFolderName).toBe("Keep");
      expect(useDriveStore.getState().folderHistory).toEqual([
        { id: "keep-me", name: "Keep" },
      ]);
      expect(mockedSaveAppConfig).not.toHaveBeenCalled();
      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          message: expect.stringContaining(
            "commit-roots-invalid",
          ) as unknown as string,
        }),
      );
    },
  );
});


describe("handleSelectRootFolder - legacy single-root wrapper", () => {
  it("commits exactly one root named My Drive and saves that payload", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.handleSelectRootFolder("root-Z");
    });

    const state = useDriveStore.getState();
    expect(state.rootFolders).toEqual([{ id: "root-Z", name: MY_DRIVE_TAB }]);
    expect(state.appRootFolder).toBe("root-Z");
    expect(state.currentFolderId).toBe("root-Z");
    expect(state.currentFolderName).toBe(MY_DRIVE_TAB);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-Z");
    expect(readStoredRoots()).toEqual([{ id: "root-Z", name: MY_DRIVE_TAB }]);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig: Record<string, unknown> = {
      rootFolderId: "root-Z",
      rootFolderName: MY_DRIVE_TAB,
      rootFolders: [{ id: "root-Z", name: MY_DRIVE_TAB }],
      updatedAt: expect.any(Number),
    };
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      savedConfig,
      undefined,
    );
  });
});

// P1 conflation fix, phase 4: a commit whose CLOUD write failed is still a
// successful LOCAL commit (the user can work), but the app must not imply the
// config reached Drive — the other build/origin would still read the old one.
