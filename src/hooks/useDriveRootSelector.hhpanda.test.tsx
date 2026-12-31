// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { getAppConfig, saveAppConfig } from "../utils/driveApi";
import { getValidToken } from "../utils/apiClient";
import { captureError } from "../utils/errorLog";
import { useDriveStore } from "../store/driveStore";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { buildHhpandaRootFolder } from "../utils/hhpandaRoot";
import { useDriveRootSelector } from "./useDriveRootSelector";
import { readStoredRoots } from "./useDriveRootSelector.testUtils";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/apiClient", () => ({ getValidToken: vi.fn() }));
vi.mock("../utils/driveApi", () => ({
  saveAppConfig: vi.fn(),
  getAppConfig: vi.fn(),
}));
vi.mock("i18next", () => ({ t: (key: string) => key }));
vi.mock("../utils/simpleToast", () => ({ showErrorToast: vi.fn() }));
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
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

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
    configError: null,
    configSync: null,
  });
  mockedInvoke.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("tok");
  mockedSaveAppConfig.mockResolvedValue(true);
  mockedGetAppConfig.mockResolvedValue({ status: "missing" });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  await db.files.clear();
  await db.syncState.clear();
});

describe("commitRootFolders HHPanda stripping", () => {
  it("never persists/saves the synthetic HHPanda root but keeps it live when the gate is on", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderHook(() => useDriveRootSelector());
    let committed = false;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Root A" },
        buildHhpandaRootFolder(),
      ]);
    });
    expect(committed).toBe(true);
    expect(JSON.stringify(readStoredRoots())).not.toContain("hhpanda");
    expect(JSON.stringify(readStoredRoots())).not.toContain("sieutamphim");
    expect(JSON.stringify(readStoredRoots())).not.toContain("source3");
    const saved = mockedSaveAppConfig.mock.calls[0]?.[1];
    expect(JSON.stringify(saved)).not.toContain("hhpanda");
    expect(JSON.stringify(saved)).not.toContain("sieutamphim");
    expect(JSON.stringify(saved)).not.toContain("source3");
    const state = useDriveStore.getState();
    expect(state.rootFolders.map((root) => root.id)).toEqual([
      "root-A",
      "hhpanda",
      "sieutamphim",
      "sports",
      "source3",
    ]);
    expect(state.appRootFolder).toBe("root-A");
    expect(state.currentFolderId).toBe(VIRTUAL_ROOT_ID);
    expect(state.currentFolderName).toBe(VIRTUAL_ROOT_NAME);
  });

  it("rejects a commit that only contains the hidden synthetic root", async () => {
    setHhpandaGateEnabled(true);
    const { result } = renderHook(() => useDriveRootSelector());
    let committed = true;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        buildHhpandaRootFolder(),
      ]);
    });
    expect(committed).toBe(false);
    expect(readStoredRoots()).toBeNull();
    expect(mockedCaptureError).toHaveBeenCalled();
  });
});
