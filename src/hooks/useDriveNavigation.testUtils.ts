import { act } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_ID } from "../utils/driveConstants";

// Hierarchy under the Drive root:
//   root / Trữ Tình-Bolero (folder-C)
//     ├── Ngọc Lan (folder-A, the currently open sibling)
//     └── Lệ Quyên (folder-B, the folder clicked from global search)
export const FOLDER_C = "folder-C";
export const FOLDER_A = "folder-A";
export const FOLDER_B = "folder-B";

export function seedHierarchy() {
  return db.files.bulkPut([
    {
      id: FOLDER_C,
      name: "Trữ Tình-Bolero",
      mimeType: "application/vnd.google-apps.folder",
      parentId: ROOT_FOLDER_ID,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    },
    {
      id: FOLDER_A,
      name: "Ngọc Lan",
      mimeType: "application/vnd.google-apps.folder",
      parentId: FOLDER_C,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    },
    {
      id: FOLDER_B,
      name: "Lệ Quyên",
      mimeType: "application/vnd.google-apps.folder",
      parentId: FOLDER_C,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    },
  ]);
}

export function openAt(
  folderId: string,
  folderName: string,
  history: { id: string; name: string }[],
) {
  act(() => {
    useDriveStore.setState({
      currentFolderId: folderId,
      currentFolderName: folderName,
      folderHistory: history,
    });
  });
}
export const ROOT_A = "multi-root-A";
export const ROOT_B = "multi-root-B";
export const NAV_B = "nav-B";
export const NAV_C = "nav-C";
export const NAV_SUB_B = "nav-sub-B";
export const NAV_DEEP_B = "nav-deep-B";

export function seedMultiRootHierarchy() {
  return db.files.bulkPut([
    {
      id: NAV_B,
      name: "B",
      mimeType: "application/vnd.google-apps.folder",
      parentId: ROOT_A,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    },
    {
      id: NAV_C,
      name: "C",
      mimeType: "application/vnd.google-apps.folder",
      parentId: NAV_B,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    },
    {
      id: NAV_SUB_B,
      name: "Sub B",
      mimeType: "application/vnd.google-apps.folder",
      parentId: ROOT_B,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    },
    {
      id: NAV_DEEP_B,
      name: "Deep B",
      mimeType: "application/vnd.google-apps.folder",
      parentId: NAV_SUB_B,
      trashed: false,
      isFolder: true,
      userEmail: "default",
    },
  ]);
}
