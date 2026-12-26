// @vitest-environment jsdom
import {
  mockedInvoke,
  mockedGetValidToken,
  mockedGetAppConfig,
  mockedSaveAppConfig,
  missingConfig,
  mockVerifyByRootId,
  okFolderResponse,
} from "./useDriveTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import {
  USER_EMAIL_KEY,
  accountRootFolderKey,
  accountRootFoldersKey,
  accountRootFoldersUpdatedKey,
} from "../utils/storageKeys";
import { ROOT_FOLDER_ID, MY_DRIVE_TAB } from "../utils/driveConstants";

const EMAIL = "a@example.com";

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
    isHydrated: false,
    configError: null,
    configSync: null,
  });
  useAuthStore.setState({ activeAccountId: EMAIL });
  localStorage.setItem(USER_EMAIL_KEY, EMAIL);
  mockedInvoke.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("tok");
  mockVerifyByRootId({
    "root-A": okFolderResponse("Root A"),
    "root-B": okFolderResponse("Root B"),
  });
  mockedGetAppConfig.mockResolvedValue(missingConfig());
  mockedSaveAppConfig.mockResolvedValue(true);
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  useAuthStore.setState({ activeAccountId: null });
  await db.files.clear();
  await db.syncState.clear();
});

describe("useDrive applies synced root folders without a relaunch", () => {
  it("re-reads restored root folders when the sync event fires", async () => {
    renderHook(() => useDrive(true, "tok"));
    await waitFor(() => {
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });
    expect(useDriveStore.getState().rootFolders).toEqual([]);
    expect(useDriveStore.getState().appRootFolder).toBeNull();

    const roots = JSON.stringify([
      { id: "root-A", name: "Root A" },
      { id: "root-B", name: "Root B" },
    ]);
    localStorage.setItem(accountRootFoldersKey(EMAIL), roots);
    localStorage.setItem(accountRootFolderKey(EMAIL), "root-A");
    localStorage.setItem(
      accountRootFoldersUpdatedKey(EMAIL),
      String(Date.now()),
    );

    act(() => {
      window.dispatchEvent(new Event("drplay-root-folders-synced"));
    });

    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Root A" },
      { id: "root-B", name: "Root B" },
    ]);
  });
});
