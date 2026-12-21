// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, renderHook } from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {invoke} from "@tauri-apps/api/core";
import {db} from "../db/db";

import {getAppConfig, saveAppConfig} from "../utils/driveApi";
import {showErrorToast} from "../utils/simpleToast";
import {getValidToken} from "../utils/apiClient";

import {captureError} from "../utils/errorLog";
import {useDriveStore} from "../store/driveStore";

import {ROOT_FOLDER_KEY} from "../utils/storageKeys";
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


describe("commitRootFolders - cloud save failures never roll back the session", () => {
  it("keeps the applied state when saveAppConfig resolves false", async () => {
    mockedSaveAppConfig.mockResolvedValue(false);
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
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "save-config-unsaved",
        ) as unknown as string,
      }),
    );
  });

  it("swallows a thrown saveAppConfig and keeps the applied state", async () => {
    mockedSaveAppConfig.mockRejectedValue(new Error("upload boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Music" },
    ]);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining(
          "save-config-failed",
        ) as unknown as string,
      }),
    );
  });
});


describe("commitRootFolders cloud write truthfulness", () => {
  it("cloud false ⇒ still returns true locally, marks configSync unsaved, toasts", async () => {
    mockedSaveAppConfig.mockResolvedValue(false);
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(useDriveStore.getState().configError).toBeNull();
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );
  });

  it("cloud throw ⇒ still returns true locally, marks configSync unsaved, toasts", async () => {
    mockedSaveAppConfig.mockRejectedValue(new Error("upload boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );
  });

  it("no valid token ⇒ still commits locally, marks unsaved and keeps a retryable payload", async () => {
    mockedGetValidToken.mockResolvedValue(null);
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );

    // The payload is retryable once a token is available again.
    mockedGetValidToken.mockResolvedValue("tok");
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });
    mockedSaveAppConfig.mockResolvedValue(true);
    let retried: boolean | undefined;
    await act(async () => {
      retried = await result.current.retryConfigSync();
    });
    expect(retried).toBe(true);
    expect(useDriveStore.getState().configSync).toBe("saved");
  });

  it("cache-cleanup failure ⇒ marks unsaved, keeps the payload retryable, toasts", async () => {
    mockedInvoke.mockRejectedValueOnce(new Error("cache boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "root-select-cleanup-failed",
        ) as unknown as string,
      }),
    );

    // Still retryable with the payload of that commit.
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });
    mockedSaveAppConfig.mockResolvedValue(true);
    let retried: boolean | undefined;
    await act(async () => {
      retried = await result.current.retryConfigSync();
    });
    expect(retried).toBe(true);
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      expect.objectContaining({ rootFolderId: "root-A" }),
      undefined,
    );
  });

  it("cloud success ⇒ marks configSync saved and never toasts", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(useDriveStore.getState().configSync).toBe("saved");
    expect(mockedShowErrorToast).not.toHaveBeenCalled();
  });
});

// P3 regression: `drplay_config.json` is ONE document shared by the root-folder
// feature and the skip-segment feature. Before this phase the hook wrote its
// own object as the WHOLE document, so committing a root folder deleted every
// stored segment on Drive (they "came back" only from the other device's copy,
// or never). The write must now be a read-merge-write.
