// @vitest-environment jsdom
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetAppConfig, mockedSaveAppConfig, mockedWipeFileRowsForUser, mockedCaptureError, foundConfig, missingConfig, makeOkFolderResponse, errorResponse, seedLocalRoots } from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_KEY, ROOT_FOLDERS_KEY, USER_EMAIL_KEY, accountRootFolderKey, accountRootFoldersKey } from "../utils/storageKeys";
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

describe("useDrive initApp transient verify failures keep stored roots (B v2)", () => {
  const settleAfter = async (ms: number) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  };

  const expectNoWipe = () => {
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  };

  it("keeps the stored single legacy root when the first-init verify throws (network)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-A" }),
    );
    mockedFetchWithAuth.mockRejectedValue(new Error("network down"));
    const clearSpy = vi.spyOn(db.files, "clear");

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    await settleAfter(20);
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: MY_DRIVE_TAB },
    ]);
    expect(useDriveStore.getState().currentFolderId).toBe("root-A");
    expect(useDriveStore.getState().currentFolderName).toBe(MY_DRIVE_TAB);
    expect(clearSpy).not.toHaveBeenCalled();
    expectNoWipe();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "verify-roots-transient",
        ) as unknown as string,
      }),
    );
  });

  it("keeps the stored multi-root list when offline at first init", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    mockedGetAppConfig.mockResolvedValue(missingConfig());
    mockedFetchWithAuth.mockRejectedValue(new Error("offline"));
    const clearSpy = vi.spyOn(db.files, "clear");

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    await settleAfter(20);
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "A" },
      { id: "root-B", name: "B" },
    ]);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(clearSpy).not.toHaveBeenCalled();
    expectNoWipe();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "verify-roots-transient",
        ) as unknown as string,
      }),
    );
  });

  it("keeps the stored single root when the first-init verify returns 500", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-A" }),
    );
    mockedFetchWithAuth.mockResolvedValue(errorResponse(500));
    const clearSpy = vi.spyOn(db.files, "clear");

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    await settleAfter(20);
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: MY_DRIVE_TAB },
    ]);
    expect(useDriveStore.getState().currentFolderId).toBe("root-A");
    expect(clearSpy).not.toHaveBeenCalled();
    expectNoWipe();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "verify-roots-transient",
        ) as unknown as string,
      }),
    );
  });

  it("does not adopt, persist or wipe a grown remote list when its verify fails transiently", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
      }),
    );
    mockedFetchWithAuth.mockRejectedValue(new Error("timeout"));
    const clearSpy = vi.spyOn(db.files, "clear");

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    await settleAfter(20);
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: MY_DRIVE_TAB },
    ]);
    expect(useDriveStore.getState().currentFolderId).toBe("root-A");
    expect(useDriveStore.getState().currentFolderName).toBe(MY_DRIVE_TAB);
    expect(localStorage.getItem(ROOT_FOLDERS_KEY)).toBeNull();
    expect(localStorage.getItem(accountRootFoldersKey("a@x"))).toBeNull();
    expect(localStorage.getItem(accountRootFolderKey("a@x"))).toBe("root-A");
    expect(clearSpy).not.toHaveBeenCalled();
    expectNoWipe();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "verify-roots-transient",
        ) as unknown as string,
      }),
    );
  });
});
