// @vitest-environment jsdom
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetAppConfig, mockedSaveAppConfig, mockedWipeFileRowsForUser, foundConfig, makeOkFolderResponse, waitForInit } from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_KEY, USER_EMAIL_KEY } from "../utils/storageKeys";
import { MY_DRIVE_TAB, ROOT_FOLDER_ID } from "../utils/driveConstants";
import { CLEAR_LOCAL_CACHE_CMD } from "../utils/cache";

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

describe("useDrive initApp root-change guard (B-regression: unconditional db.files.clear)", () => {
  it("does NOT clear the local file cache when the token refreshes but the remote root is unchanged", async () => {
    // First login with root "root-A" already saved locally and in the
    // remote config: nothing changed, so no cache wipe may happen.
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-A" }),
    );
    const clearSpy = vi.spyOn(db.files, "clear");

    const { rerender } = renderHook(
      ({ token }: { token: string | null }) => useDrive(true, token),
      { initialProps: { token: "tok1" } },
    );

    await waitForInit();

    // Simulate the ~45-min proactive token refresh: same account, same
    // root folder, only the access token changed.
    act(() => {
      rerender({ token: "tok2" });
    });
    await waitForInit();

    // Regression: pre-fix the effect re-ran initApp on every token refresh
    // and cleared db.files unconditionally (git 6bcaee), making the My Drive
    // listing vanish until the next fetch. A same-root re-init must be a
    // no-op: re-verify the config, but keep the cache AND the live nav state
    // (B12-1: no hydratedRef reset, no nav restore; transient verify failures
    // keep the previous root).
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("wipes ONLY the current account's rows when the remote root folder CHANGES", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-B" }),
    );
    const clearSpy = vi.spyOn(db.files, "clear");

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-B");
    });

    // Switching the configured root invalidates the cached listing, but the
    // invalidation is account-scoped: the whole-store clear would destroy
    // every OTHER account's mirror too.
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("a@x");
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("keeps OTHER accounts' mirrors when the remote root folder changes (2-account isolation)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-B" }),
    );
    await db.files.bulkPut([
      {
        id: "mine",
        name: "mine.mp3",
        mimeType: "audio/mpeg",
        parentId: "root-A",
        trashed: false,
        isFolder: false,
        userEmail: "a@x",
      },
      {
        id: "theirs",
        name: "theirs.mp3",
        mimeType: "audio/mpeg",
        parentId: "root-A",
        trashed: false,
        isFolder: false,
        userEmail: "b@x",
      },
    ]);

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-B");
    });

    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("a@x");
    expect(await db.files.get(["a@x", "mine"])).toBeUndefined();
    expect(await db.files.get(["b@x", "theirs"])).toBeDefined();
  });

  it("falls back to the legacy full clear while the owner is still the sentinel", async () => {
    // No USER_EMAIL_KEY: getCurrentUserEmail() returns the "default" sentinel,
    // so legacy rows have no real account fingerprint and the store-wide clear
    // is preserved for this branch.
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-B" }),
    );
    const clearSpy = vi.spyOn(db.files, "clear");

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-B");
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
  });
});
