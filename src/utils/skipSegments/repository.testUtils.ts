import "fake-indexeddb/auto";
import { db } from "../../db/db";
import type { DriveFile } from "../../db/db";
import { USER_EMAIL_KEY } from "../storageKeys";
import type { SkipSegment } from "./types";

export const EMAIL = "listener@example.com";

export function setUser(email: string | null): void {
  if (email === null) localStorage.removeItem(USER_EMAIL_KEY);
  else localStorage.setItem(USER_EMAIL_KEY, email);
}

export function folderRow(id: string, parentId: string): DriveFile {
  return {
    id,
    name: `folder-${id}`,
    mimeType: "application/vnd.google-apps.folder",
    parentId,
    trashed: false,
    isFolder: true,
    userEmail: EMAIL,
  };
}

export function idsOf(segments: readonly SkipSegment[]): string[] {
  return segments.map((segment) => segment.id);
}

export async function seedFolders(rows: DriveFile[]): Promise<void> {
  await db.files.bulkPut(rows);
}
