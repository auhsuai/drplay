// @vitest-environment jsdom
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetAppConfig, mockedSaveAppConfig, mockedWipeFileRowsForUser, mockedCaptureError, foundConfig, makeOkFolderResponse, okFolderResponse, errorResponse, mockVerifyByRootId, seedLocalRoots, readStoredRoots } from "./useDriveTestUtils";
import type { AppConfigReadResult } from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_KEY, USER_EMAIL_KEY, DB_NAV_STATE_KEY, accountRootFolderKey } from "../utils/storageKeys";
import { MY_DRIVE_TAB, ROOT_FOLDER_ID, VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../utils/driveConstants";
import { CLEAR_LOCAL_CACHE_CMD } from "../utils/cache";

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

describe("useDrive initApp multi-root load, verify and landing (Slice B)", () => {
  let resolveConfig: (v: AppConfigReadResult) => void = () => {};

  const deferredConfig = () =>
    new Promise<AppConfigReadResult>((resolve) => {
      resolveConfig = resolve;
    });

  const settlePendingConfig = async (value: AppConfigReadResult) => {
    await act(async () => {
      resolveConfig(value);
      await new Promise((r) => setTimeout(r, 50));
    });
  };

  const settleAfter = async (ms: number) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  };

  it("gates (null root) when the primary root cannot be verified", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
      }),
    );
    mockVerifyByRootId({
      "root-A": errorResponse(404),
      "root-B": okFolderResponse("Verified B"),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(mockedFetchWithAuth).toHaveBeenCalledTimes(2);
    });
    await settleAfter(20);
    expect(useDriveStore.getState().appRootFolder).toBeNull();
    expect(useDriveStore.getState().rootFolders).toEqual([]);
  });

  it("lets a root the user commits mid-init win over the in-flight remote root list", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: { id: "old-folder", name: "Old Folder", history: [] },
    });
    mockedGetAppConfig.mockImplementationOnce(() => deferredConfig());
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    const { result } = renderHook(() => useDrive(true, "tok1"));
    await waitFor(() => {
      expect(mockedGetAppConfig).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-B", name: "B" }]);
    });
    expect(useDriveStore.getState().appRootFolder).toBe("root-B");

    await settlePendingConfig(foundConfig({ rootFolderId: "root-A" }));

    expect(useDriveStore.getState().appRootFolder).toBe("root-B");
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-B", name: "B" },
    ]);
    expect(useDriveStore.getState().currentFolderId).toBe("root-B");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-B");
    expect(readStoredRoots()).toEqual([{ id: "root-B", name: "B" }]);
    expect(mockedFetchWithAuth).not.toHaveBeenCalled();
    expect(
      mockedInvoke.mock.calls.filter(([cmd]) => cmd === CLEAR_LOCAL_CACHE_CMD),
    ).toHaveLength(1);
  });

  it("keeps the root list and live nav on token rotation with an unchanged list", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    const remoteList = {
      rootFolderId: "root-A",
      rootFolders: [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
    };
    mockedGetAppConfig.mockResolvedValue(foundConfig(remoteList));
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    const { rerender } = renderHook(
      ({ token }: { token: string | null }) => useDrive(true, token),
      { initialProps: { token: "tok1" } },
    );
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });

    act(() => {
      useDriveStore.getState().setCurrentFolderId("folder-X");
    });

    act(() => {
      rerender({ token: "tok2" });
    });
    await waitFor(() => {
      expect(mockedGetAppConfig).toHaveBeenCalledTimes(2);
    });
    await settleAfter(50);

    expect(useDriveStore.getState().currentFolderId).toBe("folder-X");
    expect(useDriveStore.getState().rootFolders).toHaveLength(2);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("keeps the root list and live nav when a token-rotation verify returns 5xx", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    const { rerender } = renderHook(
      ({ token }: { token: string | null }) => useDrive(true, token),
      { initialProps: { token: "tok1" } },
    );
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });

    act(() => {
      useDriveStore.getState().setCurrentFolderId("folder-X");
    });

    mockedFetchWithAuth.mockResolvedValue(errorResponse(503));
    act(() => {
      rerender({ token: "tok2" });
    });
    await waitFor(() => {
      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          message: expect.stringContaining(
            "reverify-transient: keeping previous roots",
          ) as unknown as string,
        }),
      );
    });
    await settleAfter(50);

    expect(useDriveStore.getState().rootFolders).toHaveLength(2);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().currentFolderId).toBe("folder-X");
  });

  it("invalidates the account cache, persists the list, and lands virtual when the remote list grows", async () => {
    seedLocalRoots([{ id: "root-A", name: "A" }], "root-A");
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: {
        id: "old-folder",
        name: "Old Folder",
        history: [{ id: "root-A", name: MY_DRIVE_TAB }],
      },
    });
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("A real"),
      "root-B": okFolderResponse("B real"),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("a@x");
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "A real" },
      { id: "root-B", name: "B real" },
    ]);
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(useDriveStore.getState().folderHistory).toEqual([]);
    expect(readStoredRoots("a@x")).toEqual([
      { id: "root-A", name: "A real" },
      { id: "root-B", name: "B real" },
    ]);
    expect(localStorage.getItem(accountRootFolderKey("a@x"))).toBe("root-A");
  });

  it("restores a saved virtual-root position for a multi-root config", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: {
        id: VIRTUAL_ROOT_ID,
        name: "Stale Virtual Name",
        history: [{ id: "root-A", name: "A" }],
      },
    });
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: "root-A", name: "A" },
    ]);
  });

  it("falls back to the primary root when a saved virtual-root position meets a single-root config", async () => {
    seedLocalRoots([{ id: "root-A", name: "A" }], "root-A");
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME, history: [] },
    });
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "A" }],
      }),
    );
    mockVerifyByRootId({ "root-A": okFolderResponse("A") });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("root-A");
    });
    expect(useDriveStore.getState().currentFolderName).toBe(MY_DRIVE_TAB);
    expect(useDriveStore.getState().folderHistory).toEqual([]);
  });

  it("restores a non-primary configured root with its verified root name", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: {
        id: "root-B",
        name: "Bee's Folder",
        history: [{ id: "root-A", name: "A" }],
      },
    });
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("root-B");
    });
    // The persisted name is stale; the verified root name must win.
    expect(useDriveStore.getState().currentFolderName).toBe("B");
  });
});
