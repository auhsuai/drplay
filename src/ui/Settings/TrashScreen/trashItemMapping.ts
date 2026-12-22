import { FOLDER_MIME } from "../../../utils/driveApi";
import type { DriveItem } from "../../../types";
import type { TrashedItem } from "../useTrashedFiles";

// Maps trashed Drive files to the display shape consumed by the shared
// display-filter hook. Missing/invalid size and absent modifiedTime are
// omitted rather than written as undefined (exactOptionalPropertyTypes).
export function toDisplayDriveItems(items: TrashedItem[]): DriveItem[] {
  return items.map((item) => {
    const bytes =
      item.size !== undefined && item.size !== ""
        ? Number(item.size)
        : undefined;
    return {
      id: item.id,
      title: item.name,
      isFolder: item.mimeType === FOLDER_MIME,
      ...(bytes !== undefined && Number.isFinite(bytes) ? { size: bytes } : {}),
      ...(item.modifiedTime !== undefined
        ? { modifiedTime: item.modifiedTime }
        : {}),
      sourceKind: "google",
    };
  });
}
