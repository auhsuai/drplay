// @vitest-environment jsdom
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetAppConfig, mockedSaveAppConfig, mockedWipeFileRowsForUser, mockedCaptureError, foundConfig, missingConfig, failedConfig, makeOkFolderResponse, seedLocalRoots, waitForInit } from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_KEY } from "../utils/storageKeys";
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

// P1 conflation fix: a config read that FAILS must never be read as "the user
// is new". That single bug made switching between the MSI build (tauri.localhost)
// and `tauri dev` (localhost:1420) — different localStorage origins — land an
// already-configured user on the first-run picker whenever Drive hiccuped.
describe("useDrive remote config unavailable (P1 conflation fix)", () => {
  it("empty local + failed read ⇒ configError=unavailable, hydrated, and no 'new user' claim", async () => {
    mockedGetAppConfig.mockResolvedValue(failedConfig("network"));

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });

    const state = useDriveStore.getState();
    expect(state.configError).toBe("unavailable");
    expect(state.appRootFolder).toBeNull();
    expect(state.rootFolders).toEqual([]);
    // No verify attempt: the config never loaded, so nothing was proposed.
    expect(mockedFetchWithAuth).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "useDrive",
        message: "config-read-failed: network",
        kind: "config-read-failed",
      }),
    );
  });

  it("non-empty local + failed read ⇒ keeps the stored roots and works offline", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    mockedGetAppConfig.mockResolvedValue(failedConfig("search"));

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });

    const state = useDriveStore.getState();
    expect(state.configError).toBeNull();
    expect(state.rootFolders).toEqual([
      { id: "root-A", name: "A" },
      { id: "root-B", name: "B" },
    ]);
    expect(state.appRootFolder).toBe("root-A");
    expect(mockedFetchWithAuth).not.toHaveBeenCalled();
    // A transient outage must not invalidate the mirror.
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("a later successful reload clears configError", async () => {
    mockedGetAppConfig.mockResolvedValueOnce(failedConfig("download"));
    const { rerender } = renderHook(
      ({ nonce }: { nonce: number }) => useDrive(true, "tok1", nonce),
      { initialProps: { nonce: 0 } },
    );

    await waitFor(() => {
      expect(useDriveStore.getState().configError).toBe("unavailable");
    });

    mockedGetAppConfig.mockResolvedValueOnce(missingConfig());
    act(() => {
      rerender({ nonce: 1 });
    });

    await waitFor(() => {
      expect(useDriveStore.getState().configError).toBeNull();
    });
  });

  it("!freshToken on a RE-INIT keeps the previous root instead of resetting it", async () => {
    // P2: mid-session refresh failure used to map to resolved/[] and blank the
    // roots — the folder gate then flashed open on a transient blip.
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-A" }),
    );

    const { rerender } = renderHook(
      ({ token }: { token: string | null }) => useDrive(true, token),
      { initialProps: { token: "tok1" } },
    );
    await waitForInit();

    mockedGetValidToken.mockResolvedValue(null);
    act(() => {
      rerender({ token: "tok2" });
    });

    await waitFor(() => {
      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(
            "keeping previous roots (no-valid-token)",
          ) as unknown as string,
        }),
      );
    });

    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    // The first init verified the root, so the name is the live folder name.
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Root A" },
    ]);
    expect(useDriveStore.getState().configError).toBeNull();
  });

  it("!freshToken on a FIRST init reports unavailable (never 'no roots')", async () => {
    mockedGetValidToken.mockResolvedValue(null);

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });
    expect(useDriveStore.getState().configError).toBe("unavailable");
    expect(useDriveStore.getState().appRootFolder).toBeNull();
  });

  it("logging out clears a stale configError", async () => {
    mockedGetAppConfig.mockResolvedValue(failedConfig("network"));
    const { rerender } = renderHook(
      ({ loggedIn }: { loggedIn: boolean }) =>
        useDrive(loggedIn, loggedIn ? "tok1" : null),
      { initialProps: { loggedIn: true } },
    );
    await waitFor(() => {
      expect(useDriveStore.getState().configError).toBe("unavailable");
    });

    act(() => {
      rerender({ loggedIn: false });
    });

    await waitFor(() => {
      expect(useDriveStore.getState().configError).toBeNull();
    });
  });
});
