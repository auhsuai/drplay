import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  TABS,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import type { TabKey } from "../types";

export interface MyDriveRelanding {
  folderId: string;
  folderName: string;
}

/**
 * Re-clicking the active My Drive tab lands on the configured root view
 * (multi-root -> virtual list; single-root -> app root, legacy). A tab switch
 * keeps the currently open folder.
 */
export function resolveMyDriveRelanding(params: {
  activeTab: TabKey;
  nextTab: TabKey;
  rootFolders: readonly unknown[];
  appRootFolder: string | null;
}): MyDriveRelanding | null {
  if (params.activeTab !== params.nextTab || params.nextTab !== TABS.myDrive) {
    return null;
  }
  const isMultiRoot = params.rootFolders.length > 1;
  return {
    folderId: isMultiRoot
      ? VIRTUAL_ROOT_ID
      : params.appRootFolder || ROOT_FOLDER_ID,
    folderName: isMultiRoot ? VIRTUAL_ROOT_NAME : MY_DRIVE_TAB,
  };
}
