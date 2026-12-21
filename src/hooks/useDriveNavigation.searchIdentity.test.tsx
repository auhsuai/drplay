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
import { useDriveListing } from "./useDriveListing";
import {
  openAt,
} from "./useDriveNavigation.testUtils";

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

describe("useDriveNavigation search folder identity across roots/sources", () => {
  const GOOGLE_ROOT = "root-movie-google";
  const SHARED_ROOT = "root-movie-shared";
  const FOLDER_GOOGLE = "folder-teresa-google";
  const FOLDER_SHARED = "folder-teresa-shared";
  const SONG_SHARED = "song-shared";

  function folderRow(id: string, name: string, parentId: string) {
    return {
      id,
      name,
      mimeType: "application/vnd.google-apps.folder",
      parentId,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    };
  }

  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.files.bulkPut([
      folderRow(GOOGLE_ROOT, "Movie", ROOT_FOLDER_ID),
      folderRow(SHARED_ROOT, "Movie", "owner-parent"),
      {
        id: SONG_SHARED,
        name: "Teresa song.mp3",
        mimeType: "audio/mpeg",
        parentId: FOLDER_SHARED,
        trashed: false,
        isFolder: false,
        userEmail: "default",
      },
    ]);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: GOOGLE_ROOT, name: "Movie", source: "google" },
          { id: SHARED_ROOT, name: "Movie", source: "shared" },
        ],
        currentFolderId: FOLDER_GOOGLE,
        currentFolderName: "Teresa",
        folderHistory: [
          { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
          { id: GOOGLE_ROOT, name: "Movie" },
        ],
      });
    });
  });

  afterEach(async () => {
    await db.files.clear();
  });

  it("opens a same-name folder from another root at its real root (no fake current parent)", async () => {
    // Remote-only shared folder (no mirror row for the folder itself) carrying
    // its real parentId hint; the old path fell back to blind-appending the
    // currently open Google folder, yielding the wrong root trail and source.
    const { result } = renderHook(() => {
      const currentFolderId = useDriveStore((state) => state.currentFolderId);
      const currentFolderName = useDriveStore(
        (state) => state.currentFolderName,
      );
      const nav = useDriveNavigation();
      const listing = useDriveListing({
        currentFolderId,
        currentFolderName,
        sortOption: "name",
      });
      return { nav, listing };
    });

    act(() => {
      result.current.nav.handleOpenFolder(FOLDER_SHARED, "Teresa", SHARED_ROOT);
    });

    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(FOLDER_SHARED);
    });
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: SHARED_ROOT, name: "Movie" },
    ]);
    await waitFor(() => {
      const song = result.current.listing.items.find(
        (item) => item.id === SONG_SHARED,
      );
      expect(song?.trackInfo?.source).toBe("shared");
    });
  });

  it("opens the Google same-name folder under the Google root when clicked", async () => {
    openAt(FOLDER_SHARED, "Teresa", [
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: SHARED_ROOT, name: "Movie" },
    ]);
    const { result } = renderHook(() => useDriveNavigation());
    act(() => {
      result.current.handleOpenFolder(FOLDER_GOOGLE, "Teresa", GOOGLE_ROOT);
    });
    await waitFor(() => {
      expect(useDriveStore.getState().currentFolderId).toBe(FOLDER_GOOGLE);
    });
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: GOOGLE_ROOT, name: "Movie" },
    ]);
  });
});
