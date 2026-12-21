import { buildSearchIndex, loadRealMetadata } from ".";
import type { DriveFile, MetadataCacheRow } from "../../db/db";

export const ROOT_ID = "root";

export const FOLDER_MIME = "application/vnd.google-apps.folder";

export const DEFAULT_OWNER = "default";

export function makeFile(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    mimeType?: string;
    parentId?: string;
    size?: number;
    modifiedTime?: string;
  } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: opts.mimeType ?? "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    size: opts.size,
    modifiedTime: opts.modifiedTime,
    userEmail: "default", // compound PK part (schema v10)
  };
}

export function buildIndex(
  files: DriveFile[],
  rows: MetadataCacheRow[] = [],
): ReturnType<typeof buildSearchIndex> {
  return buildSearchIndex(files, loadRealMetadata(rows, DEFAULT_OWNER));
}
