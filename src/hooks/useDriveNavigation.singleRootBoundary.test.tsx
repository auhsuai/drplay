// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useDriveNavigation } from "./useDriveNavigation";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { ROOT_FOLDER_KEY } from "../utils/storageKeys";

vi.mock("../utils/history", () => ({
  recordFolderVisit: vi.fn(),
}));

const apiMocks = vi.hoisted(() => ({
  getValidToken: vi.fn(),
  getFileParents: vi.fn(),
  getFileName: vi.fn(),
  captureError: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/apiClient", () => ({
  getValidToken: apiMocks.getValidToken,
}));
vi.mock("../utils/driveApi", () => ({
  getFileParents: apiMocks.getFileParents,
  getFileName: apiMocks.getFileName,
}));
vi.mock("../utils/errorLog", () => ({
  captureError: apiMocks.captureError,
}));


beforeEach(() => {
  apiMocks.getValidToken.mockResolvedValue(null);
  apiMocks.getFileParents.mockResolvedValue(null);
  apiMocks.getFileName.mockResolvedValue(null);
  apiMocks.captureError.mockClear();
  act(() => {
    useDriveStore.setState({
      rootFolders: [],
      currentFolderId: ROOT_FOLDER_ID,
      currentFolderName: MY_DRIVE_TAB,
      folderHistory: [],
    });
  });
});

describe("useDriveNavigation single-root boundary (legacy behavior)", () => {
  const ROOT_S = "single-root-S";

  beforeEach(async () => {
    localStorage.clear();
    localStorage.setItem(ROOT_FOLDER_KEY, ROOT_S);
    await db.files.clear();
    await db.files.put({
      id: "single-target",
      name: "Single Target",
      mimeType: "application/vnd.google-apps.folder",
      parentId: ROOT_S,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    });
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_S, name: "Single Root" }],
        currentFolderId: VIRTUAL_ROOT_ID,
        currentFolderName: VIRTUAL_ROOT_NAME,
        folderHistory: [],
      });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [],
        currentFolderId: ROOT_FOLDER_ID,
        currentFolderName: MY_DRIVE_TAB,
        folderHistory: [],
      });
    });
  });

  it("keeps the MY_DRIVE_TAB boundary name for the single configured root", async () => {
    const { result } = renderHook(() => useDriveNavigation());

    act(() => {
      result.current.handleOpenFolder("single-target", "Single Target", ROOT_S);
    });

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe("single-target");
    });
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: ROOT_S, name: MY_DRIVE_TAB },
    ]);
  });
});
