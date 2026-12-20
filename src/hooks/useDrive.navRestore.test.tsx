// @vitest-environment jsdom
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetAppConfig, mockedSaveAppConfig, foundConfig, makeOkFolderResponse, okFolderResponse, mockVerifyByRootId, seedLocalRoots } from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { DB_NAV_STATE_KEY } from "../utils/storageKeys";
import { MY_DRIVE_TAB, ROOT_FOLDER_ID, VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../utils/driveConstants";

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
  mockedFetchWithAuth.mockResolvedValue(makeOkFolderResponse());
  mockedSaveAppConfig.mockResolvedValue(true);
});

afterEach(async () => {
  // No vitest globals -> RTL has no auto-cleanup: without this, hooks stay
  // mounted across tests and keep writing the SHARED zustand store / syncState.
  cleanup();
  vi.restoreAllMocks();
  await db.files.clear();
  await db.syncState.clear();
});

describe("useDrive nav restore with persisted branch-root identity", () => {
  const MULTI_ROOTS = [
    { id: "root-A", name: "A" },
    { id: "root-B", name: "B" },
  ];

  const seedMultiRoots = () => {
    seedLocalRoots(MULTI_ROOTS, "root-A");
  };
  const configMultiRoots = () => {
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: MULTI_ROOTS,
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("Music"),
      "root-B": okFolderResponse("Archive"),
    });
  };
  const seedSingleRoot = () => {
    seedLocalRoots([{ id: "root-A", name: "A" }], "root-A");
  };
  const configSingleRoot = () => {
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "A" }],
      }),
    );
    mockVerifyByRootId({ "root-A": okFolderResponse("Music") });
  };
  const seedNav = (value: Record<string, unknown>) =>
    db.syncState.put({ key: DB_NAV_STATE_KEY, value });
  const waitForVirtualRestore = () =>
    waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });

  it("restores a nested folder when its snapshot names an active branch root", async () => {
    seedMultiRoots();
    configMultiRoots();
    await seedNav({
      id: "A/child",
      name: "Child",
      rootId: "root-A",
      history: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: "root-A", name: "A" },
      ],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("A/child");
    });
    expect(useDriveStore.getState().currentFolderName).toBe("Child");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: "root-A", name: "A" },
    ]);
  });

  it("falls back to the virtual root when the saved branch root was removed", async () => {
    seedMultiRoots();
    configMultiRoots();
    await seedNav({
      id: "A/child",
      name: "Child",
      rootId: "root-C",
      history: [{ id: "root-C", name: "Removed C" }],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitForVirtualRestore();
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(useDriveStore.getState().folderHistory).toEqual([]);
  });

  it("falls back to the virtual root for a legacy snapshot with a nested folder in multi-root mode", async () => {
    seedMultiRoots();
    configMultiRoots();
    await seedNav({
      id: "A/child",
      name: "Child",
      history: [{ id: "root-A", name: "A" }],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitForVirtualRestore();
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(useDriveStore.getState().folderHistory).toEqual([]);
  });

  it("uses the verified root name when resuming a configured root", async () => {
    seedMultiRoots();
    configMultiRoots();
    await seedNav({
      id: "root-B",
      name: "Old B",
      rootId: "root-B",
      history: [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("root-B");
    });
    expect(useDriveStore.getState().currentFolderName).toBe("Archive");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
    ]);
  });

  it("drops removed roots from a saved virtual-root trail", async () => {
    seedMultiRoots();
    configMultiRoots();
    await seedNav({
      id: VIRTUAL_ROOT_ID,
      name: "Stale Virtual",
      history: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: "root-C", name: "Removed C" },
      ],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitForVirtualRestore();
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
    ]);
  });

  it("restores a legacy nested folder in single-root mode and drops virtual entries", async () => {
    seedSingleRoot();
    configSingleRoot();
    await seedNav({
      id: "A/child",
      name: "Child",
      history: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: "root-A", name: "A" },
      ],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("A/child");
    });
    expect(useDriveStore.getState().currentFolderName).toBe("Child");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: "root-A", name: "A" },
    ]);
  });

  it("restores a nested folder in single-root mode when the snapshot names the active root", async () => {
    seedSingleRoot();
    configSingleRoot();
    await seedNav({
      id: "A/child",
      name: "Child",
      rootId: "root-A",
      history: [{ id: "root-A", name: "A" }],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("A/child");
    });
    expect(useDriveStore.getState().currentFolderName).toBe("Child");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: "root-A", name: "A" },
    ]);
  });

  it("falls back to the single root when the snapshot names a non-active root", async () => {
    seedSingleRoot();
    configSingleRoot();
    await seedNav({
      id: "A/child",
      name: "Child",
      rootId: "root-B",
      history: [{ id: "root-B", name: "B" }],
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("root-A");
    });
    expect(useDriveStore.getState().currentFolderName).toBe(MY_DRIVE_TAB);
    expect(useDriveStore.getState().folderHistory).toEqual([]);
  });

  it("persists the resolved branch root id in the nav snapshot", async () => {
    seedMultiRoots();
    configMultiRoots();

    renderHook(() => useDrive(true, "tok1"));

    await waitForVirtualRestore();
    act(() => {
      useDriveStore.getState().setFolderHistory([
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: "root-A", name: "Music" },
      ]);
      useDriveStore.getState().setCurrentFolderId("A/child");
      useDriveStore.getState().setCurrentFolderName("Child");
    });

    await waitFor(async () => {
      const saved = await db.syncState.get(DB_NAV_STATE_KEY);
      const value = saved?.value as { rootId?: string } | undefined;
      expect(value?.rootId).toBe("root-A");
    });
  });
});
