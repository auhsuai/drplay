import { describe, expect, it } from "vitest";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  TABS,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import type { TabKey } from "../types";
import { resolveMyDriveRelanding } from "./appTabNavigation";

describe("resolveMyDriveRelanding", () => {
  it.each<{
    name: string;
    activeTab: TabKey;
    nextTab: TabKey;
    rootFolders: readonly unknown[];
    appRootFolder: string | null;
    expected: { folderId: string; folderName: string } | null;
  }>([
    {
      name: "switching to My Drive from another tab keeps the current folder",
      activeTab: TABS.home,
      nextTab: TABS.myDrive,
      rootFolders: [{ id: "root" }],
      appRootFolder: "configured-root",
      expected: null,
    },
    {
      name: "switching away from My Drive keeps the current folder",
      activeTab: TABS.myDrive,
      nextTab: TABS.likedSongs,
      rootFolders: [{ id: "root" }],
      appRootFolder: "configured-root",
      expected: null,
    },
    {
      name: "re-clicking a non-My-Drive tab is not a relanding",
      activeTab: TABS.settings,
      nextTab: TABS.settings,
      rootFolders: [{ id: "root" }],
      appRootFolder: "configured-root",
      expected: null,
    },
    {
      name: "re-clicking My Drive with a single root lands on the app root",
      activeTab: TABS.myDrive,
      nextTab: TABS.myDrive,
      rootFolders: [{ id: "root" }],
      appRootFolder: "configured-root",
      expected: { folderId: "configured-root", folderName: MY_DRIVE_TAB },
    },
    {
      name: "re-clicking My Drive with no configured root falls back to ROOT_FOLDER_ID",
      activeTab: TABS.myDrive,
      nextTab: TABS.myDrive,
      rootFolders: [{ id: "root" }],
      appRootFolder: null,
      expected: { folderId: ROOT_FOLDER_ID, folderName: MY_DRIVE_TAB },
    },
    {
      name: "re-clicking My Drive with multiple roots lands on the virtual root",
      activeTab: TABS.myDrive,
      nextTab: TABS.myDrive,
      rootFolders: [{ id: "root" }, { id: "other" }],
      appRootFolder: "configured-root",
      expected: {
        folderId: VIRTUAL_ROOT_ID,
        folderName: VIRTUAL_ROOT_NAME,
      },
    },
  ])(
    "$name",
    ({ activeTab, nextTab, rootFolders, appRootFolder, expected }) => {
      expect(
        resolveMyDriveRelanding({
          activeTab,
          nextTab,
          rootFolders,
          appRootFolder,
        }),
      ).toEqual(expected);
    },
  );
});
