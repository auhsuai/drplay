// @vitest-environment jsdom
import "./useDriveListingTestUtils";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useDriveListing } from "./useDriveListing";
import { db, type DriveFile } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { USER_EMAIL_KEY } from "../utils/storageKeys";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../utils/driveConstants";



describe("useDriveListing pin ordering (integration)", () => {
  const EMAIL = "pins-listing@example.com";
  const FOLDER_ID = "folder-pins";

  function makeRow(
    id: string,
    name: string,
    opts: { isFolder?: boolean; parentId?: string } = {},
  ): DriveFile {
    return {
      id,
      name,
      mimeType: opts.isFolder
        ? "application/vnd.google-apps.folder"
        : "audio/mpeg",
      parentId: opts.parentId ?? FOLDER_ID,
      trashed: false,
      isFolder: opts.isFolder ?? false,
      modifiedTime: "2024-01-01T00:00:00.000Z",
      size: 100,
      userEmail: EMAIL,
    };
  }

  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    await db.pins.clear();
    localStorage.setItem(USER_EMAIL_KEY, EMAIL);
    act(() => {
      useAuthStore.setState({
        userProfile: { name: EMAIL, email: EMAIL, picture: "" },
      });
      useDriveStore.setState({ rootFolders: [] });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    await db.pins.clear();
    localStorage.clear();
    act(() => {
      useAuthStore.setState({ userProfile: null });
      useDriveStore.setState({ rootFolders: [] });
    });
  });

  it("moves a pinned file to its pin group and back when unpinned", async () => {
    await db.files.bulkPut([
      makeRow("folder-z", "Zeta Folder", { isFolder: true }),
      makeRow("file-a", "Alpha.mp3"),
      makeRow("file-z", "Zeta.mp3"),
    ]);
    await db.pins.put({
      id: "file-z",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: 1,
    });

    const view = renderHook(() =>
      useDriveListing({
        currentFolderId: FOLDER_ID,
        currentFolderName: "Pins",
        sortOption: "name",
      }),
    );

    await waitFor(() => {
      expect(view.result.current.items.map((i) => i.id)).toEqual([
        "folder-z",
        "file-z",
        "file-a",
      ]);
    });

    await act(async () => {
      await db.pins.delete([EMAIL, "file-z"]);
    });
    await waitFor(() => {
      expect(view.result.current.items.map((i) => i.id)).toEqual([
        "folder-z",
        "file-a",
        "file-z",
      ]);
    });
    view.unmount();
  });

  it("pins a configured root folder in the virtual root and restores it after unpin", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "root-Z", name: "Zeta" },
        { id: "root-A", name: "Alpha" },
      ],
    });
    await db.pins.put({
      id: "root-Z",
      userEmail: EMAIL,
      createdAt: 1,
      updatedAt: 1,
    });

    const view = renderHook(() =>
      useDriveListing({
        currentFolderId: VIRTUAL_ROOT_ID,
        currentFolderName: VIRTUAL_ROOT_NAME,
        sortOption: "name",
      }),
    );

    await waitFor(() => {
      expect(view.result.current.items.map((i) => i.id)).toEqual([
        "root-Z",
        "root-A",
      ]);
    });

    await act(async () => {
      await db.pins.delete([EMAIL, "root-Z"]);
    });
    await waitFor(() => {
      expect(view.result.current.items.map((i) => i.id)).toEqual([
        "root-A",
        "root-Z",
      ]);
    });
    view.unmount();
  });
});
