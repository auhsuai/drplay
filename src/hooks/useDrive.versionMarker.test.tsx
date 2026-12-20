// @vitest-environment jsdom
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetAppConfig, mockedSaveAppConfig, mockedWipeFileRowsForUser, mockedCaptureError, foundConfig, makeOkFolderResponse, okFolderResponse, errorResponse, mockVerifyByRootId, seedLocalRoots, readStoredRoots } from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDERS_UPDATED_KEY, USER_EMAIL_KEY, DB_NAV_STATE_KEY, accountRootFolderKey, accountRootFoldersKey, accountRootFoldersUpdatedKey } from "../utils/storageKeys";
import { MY_DRIVE_TAB, ROOT_FOLDER_ID, VIRTUAL_ROOT_ID } from "../utils/driveConstants";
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

describe("useDrive initApp local version marker (GAP-3/GAP-2)", () => {
  const settleAfter = async (ms: number) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  };

  it("lets a newer local commit win over a stale remote list without wiping", async () => {
    const committedAt = Date.now() - 10_000;
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    localStorage.setItem(ROOT_FOLDERS_UPDATED_KEY, String(committedAt));
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "A" }],
        updatedAt: committedAt - 1_000,
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toHaveLength(2);
    });
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    await settleAfter(20);

    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "A" },
      { id: "root-B", name: "B" },
    ]);
    expect(readStoredRoots("a@x")).toEqual([
      { id: "root-A", name: "A" },
      { id: "root-B", name: "B" },
    ]);
    expect(localStorage.getItem(accountRootFolderKey("a@x"))).toBe("root-A");
    expect(localStorage.getItem(accountRootFoldersUpdatedKey("a@x"))).toBe(
      String(committedAt),
    );
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(2);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("still adopts a genuinely newer remote list from another device", async () => {
    const localMarker = Date.now() - 10_000;
    seedLocalRoots([{ id: "root-A", name: "A" }], "root-A");
    localStorage.setItem(ROOT_FOLDERS_UPDATED_KEY, String(localMarker));
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
        updatedAt: Date.now() - 1_000,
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
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "A real" },
      { id: "root-B", name: "B real" },
    ]);
    expect(readStoredRoots("a@x")).toEqual([
      { id: "root-A", name: "A real" },
      { id: "root-B", name: "B real" },
    ]);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
    expect(
      Number(localStorage.getItem(accountRootFoldersUpdatedKey("a@x"))),
    ).toBeGreaterThan(localMarker);
  });

  it("keeps newer local roots over a legacy-only remote config", async () => {
    seedLocalRoots(
      [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      "root-A",
    );
    localStorage.setItem(ROOT_FOLDERS_UPDATED_KEY, String(Date.now()));
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-C",
        rootFolderName: "Legacy C",
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toHaveLength(2);
    });
    await settleAfter(20);

    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "A" },
      { id: "root-B", name: "B" },
    ]);
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(2);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
  });

  it("persists a verified fallback locally and skips re-verifying the dropped root on the next boot", async () => {
    const committedAt = Date.now() - 10_000;
    seedLocalRoots([{ id: "root-A", name: "A" }], "root-A");
    localStorage.setItem(ROOT_FOLDERS_UPDATED_KEY, String(committedAt));
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    const staleRemote = {
      rootFolderId: "root-A",
      rootFolders: [
        { id: "root-A", name: "A" },
        { id: "root-B", name: "B" },
      ],
      updatedAt: committedAt + 1_000,
    };
    mockedGetAppConfig.mockResolvedValue(foundConfig(staleRemote));
    mockVerifyByRootId({
      "root-A": okFolderResponse("Verified A"),
      "root-B": errorResponse(404),
    });

    const { rerender } = renderHook(
      ({ token }: { token: string | null }) => useDrive(true, token),
      { initialProps: { token: "tok1" } },
    );

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    await settleAfter(20);

    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Verified A" },
    ]);
    expect(readStoredRoots("a@x")).toEqual([
      { id: "root-A", name: "Verified A" },
    ]);
    expect(localStorage.getItem(accountRootFolderKey("a@x"))).toBe("root-A");
    expect(
      Number(localStorage.getItem(accountRootFoldersUpdatedKey("a@x"))),
    ).toBeGreaterThan(staleRemote.updatedAt);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(2);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "verify-roots-partial-persist",
        ) as unknown as string,
      }),
    );

    // Next boot: the refreshed marker makes local win, so the stale remote
    // secondary is never verified (and dropped) again.
    mockedFetchWithAuth.mockClear();
    act(() => {
      rerender({ token: "tok2" });
    });
    await waitFor(() => {
      expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);
    });
    await settleAfter(20);

    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);
    const [verifyUrl] = mockedFetchWithAuth.mock.calls[0] ?? [];
    const verifyUrlText =
      typeof verifyUrl === "string" ? verifyUrl : (verifyUrl?.url ?? "");
    expect(verifyUrlText).toContain(encodeURIComponent("root-A"));
    expect(verifyUrlText).not.toContain(encodeURIComponent("root-B"));
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
  });

  it("writes the reduced verified list, wipes and resets nav when it differs from local roots", async () => {
    const committedAt = Date.now() - 10_000;
    seedLocalRoots([{ id: "root-C", name: "C" }], "root-C");
    localStorage.setItem(ROOT_FOLDERS_UPDATED_KEY, String(committedAt));
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: { id: "old-folder", name: "Old", history: [] },
    });
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "A" },
          { id: "root-B", name: "B" },
        ],
        updatedAt: committedAt + 1_000,
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("Verified A"),
      "root-B": errorResponse(404),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    await settleAfter(20);

    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Verified A" },
    ]);
    expect(useDriveStore.getState().currentFolderId).toBe("root-A");
    expect(useDriveStore.getState().folderHistory).toEqual([]);
    expect(readStoredRoots("a@x")).toEqual([
      { id: "root-A", name: "Verified A" },
    ]);
    expect(localStorage.getItem(accountRootFolderKey("a@x"))).toBe("root-A");
    expect(
      Number(localStorage.getItem(accountRootFoldersUpdatedKey("a@x"))),
    ).toBeGreaterThan(committedAt + 1_000);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("a@x");
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("does not overwrite a user commit that lands after the last verify check", async () => {
    seedLocalRoots([{ id: "root-A", name: "A" }], "root-A");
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
    mockVerifyByRootId({
      "root-A": okFolderResponse("A"),
      "root-B": okFolderResponse("B"),
    });

    renderHook(() => useDrive(true, "tok1"));

    // The init applies the remote roots AFTER its last rootChangedByUser()
    // check and BEFORE the rootChanged local writes. Zustand notifies
    // subscribers synchronously on that set, so writing the commit here lands
    // exactly in that window.
    const userMarker = "123456789";
    let injected = false;
    const unsubscribe = useDriveStore.subscribe((state, prev) => {
      if (injected || state.rootFolders.length !== 2) return;
      if (state.rootFolders === prev.rootFolders) return;
      injected = true;
      localStorage.setItem(accountRootFolderKey("a@x"), "root-X");
      localStorage.setItem(
        accountRootFoldersKey("a@x"),
        JSON.stringify([{ id: "root-X", name: "X" }]),
      );
      localStorage.setItem(accountRootFoldersUpdatedKey("a@x"), userMarker);
    });

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).not.toBeNull();
    });
    await settleAfter(50);
    unsubscribe();

    expect(injected).toBe(true);
    expect(localStorage.getItem(accountRootFolderKey("a@x"))).toBe("root-X");
    expect(readStoredRoots("a@x")).toEqual([{ id: "root-X", name: "X" }]);
    expect(localStorage.getItem(accountRootFoldersUpdatedKey("a@x"))).toBe(
      userMarker,
    );
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });
});
