// @vitest-environment jsdom
import {
  mockedInvoke,
  mockedGetValidToken,
  mockedFetchWithAuth,
  mockedGetAppConfig,
  mockedSaveAppConfig,
  mockedCaptureError,
  foundConfig,
  missingConfig,
  makeOkFolderResponse,
  okFolderResponse,
  errorResponse,
  mockVerifyByRootId,
  seedLocalRoots,
  readStoredRoots,
} from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_KEY, ROOT_FOLDERS_KEY } from "../utils/storageKeys";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";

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
  const settleAfter = async (ms: number) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  };

  it("migrates a remote legacy single root and refreshes its real name", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-A" }),
    );
    mockVerifyByRootId({ "root-A": okFolderResponse("Verified A") });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toEqual([
        { id: "root-A", name: "Verified A" },
      ]);
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
      expect(useDriveStore.getState().currentFolderId).toBe("root-A");
      expect(useDriveStore.getState().currentFolderName).toBe(MY_DRIVE_TAB);
    });
  });

  it("loads a remote two-root list, verifies each name, and lands on the virtual root", async () => {
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [
          { id: "root-A", name: "Stale A" },
          { id: "root-B", name: "Stale B" },
        ],
      }),
    );
    mockVerifyByRootId({
      "root-A": okFolderResponse("Music"),
      "root-B": okFolderResponse("Archive"),
    });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Music" },
      { id: "root-B", name: "Archive" },
    ]);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(2);
    expect(
      mockedFetchWithAuth.mock.calls.every(([url]) => {
        const urlText = typeof url === "string" ? url : url.url;
        return !urlText.includes(VIRTUAL_ROOT_ID);
      }),
    ).toBe(true);
  });

  it("verifies all 20 roots and preserves their order", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `r${String(i + 1)}`);
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "r1",
        rootFolders: ids.map((id) => ({ id, name: `Old ${id}` })),
      }),
    );
    mockVerifyByRootId(
      Object.fromEntries(ids.map((id) => [id, okFolderResponse(`New ${id}`)])),
    );

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toHaveLength(20);
    });
    expect(useDriveStore.getState().rootFolders).toEqual(
      ids.map((id) => ({ id, name: `New ${id}` })),
    );
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(20);
  });

  it("verifies all 20 local roots when the remote config is absent", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `r${String(i + 1)}`);
    seedLocalRoots(
      ids.map((id) => ({ id, name: `Old ${id}` })),
      "r1",
    );
    mockedGetAppConfig.mockResolvedValue(missingConfig());
    mockVerifyByRootId(
      Object.fromEntries(ids.map((id) => [id, okFolderResponse(`New ${id}`)])),
    );

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toHaveLength(20);
    });
    expect(useDriveStore.getState().rootFolders).toEqual(
      ids.map((id) => ({ id, name: `New ${id}` })),
    );
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(20);
  });

  it.each([
    [
      "21 entries",
      Array.from({ length: 21 }, (_, i) => ({
        id: `r${String(i)}`,
        name: `R${String(i)}`,
      })),
    ],
    [
      "duplicate ids",
      [
        { id: "dup", name: "One" },
        { id: "dup", name: "Two" },
      ],
    ],
    [
      "a malformed entry",
      [
        { id: "ok", name: "Ok" },
        { id: 42, name: "Bad" },
      ],
    ],
  ])(
    "falls back to the legacy single root when rootFolders has %s",
    async (_label, badList) => {
      mockedGetAppConfig.mockResolvedValue(
        foundConfig({
          rootFolderId: "root-L",
          rootFolderName: "Legacy",
          rootFolders: badList,
        }),
      );
      mockVerifyByRootId({
        "root-L": okFolderResponse("Legacy real"),
      });

      renderHook(() => useDrive(true, "tok1"));

      await waitFor(() => {
        expect(useDriveStore.getState().rootFolders).toEqual([
          { id: "root-L", name: "Legacy real" },
        ]);
        expect(useDriveStore.getState().appRootFolder).toBe("root-L");
        expect(useDriveStore.getState().currentFolderId).toBe("root-L");
      });
      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          message: expect.stringContaining(
            "config-root-folders-invalid",
          ) as unknown as string,
        }),
      );
    },
  );

  it("falls back to the single local root when the local root list has 21 roots", async () => {
    seedLocalRoots(
      Array.from({ length: 21 }, (_, i) => ({
        id: `r${String(i)}`,
        name: `R${String(i)}`,
      })),
      "r0",
    );
    mockedGetAppConfig.mockResolvedValue(missingConfig());
    mockVerifyByRootId({ r0: okFolderResponse("Real R0") });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toEqual([
        { id: "r0", name: "Real R0" },
      ]);
    });
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "root-folders-parse",
        ) as unknown as string,
      }),
    );
  });

  it("falls back to the single local root when the local root list JSON is corrupt", async () => {
    localStorage.setItem(ROOT_FOLDERS_KEY, "{not-json");
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    mockedGetAppConfig.mockResolvedValue(missingConfig());
    mockVerifyByRootId({ "root-A": okFolderResponse("Real A") });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toEqual([
        { id: "root-A", name: "Real A" },
      ]);
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
      expect(useDriveStore.getState().currentFolderId).toBe("root-A");
    });
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "root-folders-parse",
        ) as unknown as string,
      }),
    );
  });

  it.each([
    ["a 404", errorResponse(404)],
    [
      "a non-folder mimeType",
      okFolderResponse("B", { mimeType: "text/plain" }),
    ],
    ["a Shared Drive folder", okFolderResponse("B", { driveId: "drive-7" })],
  ])(
    "keeps only the verified primary when a secondary root returns %s",
    async (_label, badResponse) => {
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
        "root-A": okFolderResponse("Verified A"),
        "root-B": badResponse,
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
      expect(useDriveStore.getState().currentFolderName).toBe(MY_DRIVE_TAB);
      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          message: expect.stringContaining(
            "verify-roots-partial",
          ) as unknown as string,
        }),
      );
    },
  );

  it("verifies only google roots and keeps shared/telegram roots intact through init", async () => {
    const sharedRoot = {
      id: "shared-1",
      name: "Shared",
      source: "shared",
      resourceKey: "rk-shared",
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    };
    const telegramRoot = {
      id: "telegram:42",
      name: "Saved",
      source: "telegram",
      capabilities: { canDownload: true },
    };
    localStorage.setItem(
      ROOT_FOLDERS_KEY,
      JSON.stringify([
        { id: "root-A", name: "Old A" },
        sharedRoot,
        telegramRoot,
      ]),
    );
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    mockedGetAppConfig.mockResolvedValue(missingConfig());
    mockVerifyByRootId({ "root-A": okFolderResponse("Real A") });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders).toEqual([
        { id: "root-A", name: "Real A" },
        sharedRoot,
        telegramRoot,
      ]);
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it("persists remote multi-source roots with all fields when the list changes", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-A");
    const sharedRoot = {
      id: "shared-1",
      name: "Shared",
      source: "shared",
      resourceKey: "rk-shared",
      capabilities: { canDownload: true, canEdit: false },
    };
    const telegramRoot = {
      id: "telegram:42",
      name: "Saved",
      source: "telegram",
      capabilities: { canDownload: true },
    };
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "A" }, sharedRoot, telegramRoot],
      }),
    );
    mockVerifyByRootId({ "root-A": okFolderResponse("Real A") });

    renderHook(() => useDrive(true, "tok1"));

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    });
    expect(mockedFetchWithAuth).toHaveBeenCalledTimes(1);
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Real A" },
      sharedRoot,
      telegramRoot,
    ]);
    expect(readStoredRoots()).toEqual([
      { id: "root-A", name: "Real A" },
      sharedRoot,
      telegramRoot,
    ]);
  });
});
