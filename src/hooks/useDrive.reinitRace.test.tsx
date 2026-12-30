// @vitest-environment jsdom
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetAppConfig, mockedSaveAppConfig, mockedCaptureError, foundConfig, makeOkFolderResponse, waitForInit } from "./useDriveTestUtils";
import type { AppConfigReadResult } from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_KEY, USER_EMAIL_KEY, DB_NAV_STATE_KEY } from "../utils/storageKeys";
import { MY_DRIVE_TAB, ROOT_FOLDER_ID } from "../utils/driveConstants";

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

describe("useDrive initApp re-init & user race (B12)", () => {
  it("keeps nav state the user changed mid-window when the token rotates and the config resolves (B12-1)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: { id: "old-folder", name: "Old Folder", history: [] },
    });
    let resolveConfig: (v: AppConfigReadResult) => void = () => {};
    mockedGetAppConfig
      .mockResolvedValueOnce(foundConfig({ rootFolderId: "root-A" }))
      .mockImplementationOnce(
        () =>
          new Promise<AppConfigReadResult>((resolve) => {
            resolveConfig = resolve;
          }),
      );

    const { rerender } = renderHook(
      ({ token }: { token: string | null }) => useDrive(true, token),
      { initialProps: { token: "tok1" } },
    );

    // First init restores the persisted nav position ("old-folder").
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("old-folder");
    });

    // Proactive token rotation: the re-verify's getAppConfig is now pending.
    act(() => {
      rerender({ token: "tok2" });
    });
    await waitFor(() => {
      expect(mockedGetAppConfig).toHaveBeenCalledTimes(2);
    });

    // The user navigates while the re-init window is open.
    act(() => {
      useDriveStore.getState().setCurrentFolderId("folder-X");
    });

    // Remote config resolves with the SAME root: the re-init must not re-apply
    // the persisted snapshot over the live navigation.
    await act(async () => {
      resolveConfig(foundConfig({ rootFolderId: "root-A" }));
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(useDriveStore.getState().currentFolderId).toBe("folder-X");
  });

  it("keeps the previous app root when the re-verify request fails transiently on token rotation (B12-1)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-A" }),
    );

    const { rerender } = renderHook(
      ({ token }: { token: string | null }) => useDrive(true, token),
      { initialProps: { token: "tok1" } },
    );
    await waitForInit();

    // Token rotation: the re-verify request rejects (network/timeout).
    mockedFetchWithAuth.mockRejectedValue(new Error("network down"));

    act(() => {
      rerender({ token: "tok2" });
    });

    // The rejection is handled (logged)...
    await waitFor(() => {
      expect(mockedCaptureError).toHaveBeenCalled();
    });

    // ...and must NOT null the root: that would open the folder gate mid-session
    // on a transient network blip.
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
  });

  it("lets a root the user picked mid-init win over the in-flight remote config (B12-3)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    let resolveConfig: (v: AppConfigReadResult) => void = () => {};
    mockedGetAppConfig.mockImplementationOnce(
      () =>
        new Promise<AppConfigReadResult>((resolve) => {
          resolveConfig = resolve;
        }),
    );

    const { result } = renderHook(() => useDrive(true, "tok1"));
    await waitFor(() => {
      expect(mockedGetAppConfig).toHaveBeenCalledTimes(1);
    });

    // User changes the root (Settings -> Change folder) while init is in flight.
    await act(async () => {
      await result.current.handleSelectRootFolder("root-B");
    });
    expect(useDriveStore.getState().appRootFolder).toBe("root-B");

    // The pending remote config still reports the OLD root.
    await act(async () => {
      resolveConfig(foundConfig({ rootFolderId: "root-A" }));
      await new Promise((r) => setTimeout(r, 50));
    });

    // The user's selection must not be reverted (state nor localStorage).
    expect(useDriveStore.getState().appRootFolder).toBe("root-B");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-B");
  });

  it("lands on the new remote root instead of restoring nav from the old root (B12-5)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-B" }),
    );
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: {
        id: "old-folder",
        name: "Old Folder",
        history: [{ id: "root-A", name: MY_DRIVE_TAB }],
      },
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-B");
    });
    // The persisted nav points inside the OLD root: it must be discarded.
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("root-B");
    });

    expect(useDriveStore.getState().currentFolderName).toBe(MY_DRIVE_TAB);
    expect(useDriveStore.getState().folderHistory).toEqual([]);
  });
});
