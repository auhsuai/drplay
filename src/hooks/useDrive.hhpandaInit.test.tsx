// @vitest-environment jsdom
import {
  mockedInvoke,
  mockedGetValidToken,
  mockedFetchWithAuth,
  mockedGetAppConfig,
  foundConfig,
  missingConfig,
  okFolderResponse,
  seedLocalRoots,
  readStoredRoots,
  waitForInit,
} from "./useDriveTestUtils";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { HHPANDA_ROOT_ID } from "../utils/hhpandaRoot";
import { STP_ROOT_ID } from "../utils/sieutamphimRoot";
import { SPORTS_ROOT_ID } from "../utils/sportsRoot";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDriveStore.setState({
    appRootFolder: null,
    isHydrated: false,
    rootFolders: [],
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
    sortOption: "name",
  });
  mockedInvoke.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("tok");
  mockedFetchWithAuth.mockResolvedValue(okFolderResponse("Root A"));
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  await db.files.clear();
  await db.syncState.clear();
});

describe("useDrive init HHPanda root injection", () => {
  it("does not inject or persist the HHPanda root while the gate is off", async () => {
    seedLocalRoots([{ id: "root-A", name: "Root A" }], "root-A");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "Root A" }],
      }),
    );
    renderHook(() => useDrive(true, "tok1"));
    await waitForInit();
    expect(useDriveStore.getState().rootFolders.map((root) => root.id)).toEqual(
      ["root-A"],
    );
    expect(useDriveStore.getState().currentFolderId).toBe("root-A");
  });

  it("appends the HHPanda root in the live list while gate is on, without persisting it", async () => {
    setHhpandaGateEnabled(true);
    seedLocalRoots([{ id: "root-A", name: "Root A" }], "root-A");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "Root A" }],
      }),
    );
    renderHook(() => useDrive(true, "tok1"));
    await waitForInit();
    const state = useDriveStore.getState();
    expect(state.rootFolders.map((root) => root.id)).toEqual([
      "root-A",
      HHPANDA_ROOT_ID,
      STP_ROOT_ID,
      SPORTS_ROOT_ID,
      "source3",
    ]);
    expect(state.rootFolders[1]).toMatchObject({
      name: "Video source 1",
      source: "hhpanda",
    });
    expect(state.rootFolders[2]).toMatchObject({
      name: "Video source 2",
      source: "sieutamphim",
    });
    expect(state.appRootFolder).toBe("root-A");
    expect(state.currentFolderId).toBe(VIRTUAL_ROOT_ID);
    expect(state.currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    const stored = readStoredRoots();
    expect(JSON.stringify(stored)).not.toContain("hhpanda");
    expect(JSON.stringify(stored)).not.toContain("sieutamphim");
    expect(JSON.stringify(stored)).not.toContain("source3");
  });

  it("lands on the virtual root when only the two hidden roots exist", async () => {
    setHhpandaGateEnabled(true);
    mockedGetAppConfig.mockResolvedValue(missingConfig());
    renderHook(() => useDrive(true, "tok1"));
    await waitForInit();
    const state = useDriveStore.getState();
    expect(state.rootFolders.map((root) => root.id)).toEqual([
      HHPANDA_ROOT_ID,
      STP_ROOT_ID,
      SPORTS_ROOT_ID,
      "source3",
    ]);
    expect(state.appRootFolder).toBe(HHPANDA_ROOT_ID);
    expect(state.currentFolderId).toBe(VIRTUAL_ROOT_ID);
    expect(state.currentFolderName).toBe(VIRTUAL_ROOT_NAME);
  });
});
