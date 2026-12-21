import type { DriveFileItem } from "../driveTypes";

export const FOLDER = "application/vnd.google-apps.folder";
export const SHORTCUT = "application/vnd.google-apps.shortcut";
export const DOC = "application/vnd.google-apps.document";

export function item(
  overrides: Partial<DriveFileItem> & { id: string; name: string },
): DriveFileItem {
  return { mimeType: "audio/mpeg", ...overrides };
}
