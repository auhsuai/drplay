/**
 * Drive web-link builders for the "Copy link" menu row.
 *
 * A `Track.id` (and `DriveItem.id`) IS the Google Drive file id — the stream
 * URL is built from it directly (see `buildStreamUrl`), and the service worker
 * rewrites that path to `files/{id}?alt=media`. So the only thing a copyable
 * link needs is the id; there is no `webViewLink` to read and no local path.
 *
 * Some ids still carry the legacy `drive_` prefix that the locate flow strips
 * (`useLocateFile`), so every builder normalizes first. An id that normalizes
 * to nothing yields "" — the caller must not render a dead row instead of
 * copying a garbage URL.
 */

/** Legacy id prefix some call sites still attach (stripped by useLocateFile). */
export const DRIVE_LEGACY_ID_PREFIX = "drive_";

const DRIVE_WEB_BASE = "https://drive.google.com";
const FILE_PATH = "/file/d";
const FOLDER_PATH = "/drive/folders";
const FILE_VIEW_SUFFIX = "/view";

/**
 * Strip the legacy prefix and surrounding whitespace. Returns "" when nothing
 * useful is left, so callers can treat "" as "no link to copy".
 */
export function normalizeDriveId(rawId: string): string {
  let id = rawId.trim();
  if (id.startsWith(DRIVE_LEGACY_ID_PREFIX)) {
    id = id.slice(DRIVE_LEGACY_ID_PREFIX.length).trim();
  }
  return id;
}

/** `https://drive.google.com/file/d/<id>/view`, or "" for an empty id. */
export function buildDriveFileUrl(fileId: string): string {
  const id = normalizeDriveId(fileId);
  if (!id) return "";
  return `${DRIVE_WEB_BASE}${FILE_PATH}/${encodeURIComponent(id)}${FILE_VIEW_SUFFIX}`;
}

/** `https://drive.google.com/drive/folders/<id>`, or "" for an empty id. */
export function buildDriveFolderUrl(folderId: string): string {
  const id = normalizeDriveId(folderId);
  if (!id) return "";
  return `${DRIVE_WEB_BASE}${FOLDER_PATH}/${encodeURIComponent(id)}`;
}

/** Folder ids get the folder URL, everything else the file URL. */
export function buildDriveItemUrl(item: {
  id: string;
  isFolder?: boolean | undefined;
}): string {
  return item.isFolder === true
    ? buildDriveFolderUrl(item.id)
    : buildDriveFileUrl(item.id);
}
