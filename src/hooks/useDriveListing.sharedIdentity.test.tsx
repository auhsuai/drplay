// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { mapSearchHitToDriveItem } from "./useDriveSearch";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { trackIdentityKey } from "../utils/trackIdentity";
import { USER_EMAIL_KEY } from "../utils/storageKeys";

const ACCOUNT = "me@example.com";
const SHARED_ROOT_ID = "shared-root";
const NESTED_FOLDER_ID = "nested-folder";
const FILE_ID = "shared-file";

function makeRow(id: string, parentId: string, isFolder = false): DriveFile {
  return {
    id,
    name: isFolder ? id : `${id}.mp3`,
    mimeType: isFolder ? "application/vnd.google-apps.folder" : "audio/mpeg",
    parentId,
    trashed: false,
    isFolder,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: ACCOUNT,
  };
}

describe("shared Drive identity across search, root listing and nested listing", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: SHARED_ROOT_ID, name: "Shared", source: "shared" }],
        folderHistory: [],
      });
      useAuthStore.setState({
        userProfile: { name: ACCOUNT, email: ACCOUNT, picture: "" },
        activeAccountId: ACCOUNT,
      });
    });
    localStorage.setItem(USER_EMAIL_KEY, ACCOUNT);
  });

  afterEach(async () => {
    await db.files.clear();
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [], folderHistory: [] });
      useAuthStore.setState({ userProfile: null, activeAccountId: null });
    });
  });

  it("produces the same raw-id identity for search, shared-root listing and nested listing", async () => {
    await db.files.bulkPut([
      makeRow(FILE_ID, SHARED_ROOT_ID),
      makeRow(NESTED_FOLDER_ID, SHARED_ROOT_ID, true),
    ]);

    const rootView = renderHook(() =>
      useDriveListing({
        currentFolderId: SHARED_ROOT_ID,
        currentFolderName: "Shared",
        sortOption: "name",
      }),
    );
    await waitFor(() => {
      expect(rootView.result.current.items).toHaveLength(2);
    });
    const rootTrack = rootView.result.current.items.find(
      (item) => item.id === FILE_ID,
    )?.trackInfo;
    expect(rootTrack?.source).toBe("shared");
    expect(trackIdentityKey(rootTrack ?? { id: "" })).toBe("shared-file");

    const searchItem = mapSearchHitToDriveItem(
      {
        id: FILE_ID,
        score: 1,
        name: "shared-file.mp3",
        isFolder: false,
        title: "shared-file",
        artist: null,
        parentId: SHARED_ROOT_ID,
        mimeType: "audio/mpeg",
        sourceKind: "shared",
        source: "shared",
      },
      "search result",
    );
    expect(searchItem.trackInfo).toBeDefined();
    expect(trackIdentityKey(searchItem.trackInfo ?? { id: "" })).toBe(
      "shared-file",
    );
    rootView.unmount();

    await db.files.update([ACCOUNT, FILE_ID], { parentId: NESTED_FOLDER_ID });
    act(() => {
      useDriveStore.setState({
        folderHistory: [
          { id: SHARED_ROOT_ID, name: "Shared" },
          { id: NESTED_FOLDER_ID, name: "nested-folder" },
        ],
      });
    });

    const nestedView = renderHook(() =>
      useDriveListing({
        currentFolderId: NESTED_FOLDER_ID,
        currentFolderName: "nested-folder",
        sortOption: "name",
      }),
    );
    await waitFor(() => {
      expect(nestedView.result.current.items).toHaveLength(1);
    });
    const nestedTrack = nestedView.result.current.items.find(
      (item) => item.id === FILE_ID,
    )?.trackInfo;
    expect(trackIdentityKey(nestedTrack ?? { id: "" })).toBe("shared-file");
    expect(nestedTrack?.source).toBe("shared");
    nestedView.unmount();
  });
});
