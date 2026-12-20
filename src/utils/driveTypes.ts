export const DRIVE_MODULE = "driveApi";
export const FOLDER_MIME = "application/vnd.google-apps.folder";

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  parents?: string[];
  trashed?: boolean;
  createdTime?: string;
  modifiedTime?: string;
  // Output only, only populated for items in shared drives, so My Drive trash
  // falls back to modifiedTime (REST reference, File resource:
  // developers.google.com/workspace/drive/api/reference/rest/v3/files).
  trashedTime?: string;
  // Private key/value pairs of the requesting app. Entries with null values
  // are cleared in update requests (REST reference, File resource). DrPlay
  // stores its trash marker (deletedByDrPlay) and the deletion timestamp
  // (deletedByDrPlayAt) here.
  appProperties?: Record<string, string>;
  md5Checksum?: string;
  capabilities?: Record<string, boolean>;
  // Output only. Key needed to access a link-shared item (REST reference,
  // File resource). Send it back on later requests through the
  // X-Goog-Drive-Resource-Keys header (see withDriveResourceKeys).
  resourceKey?: string;
  // Shortcut target (mimeType application/vnd.google-apps.shortcut only):
  // `targetId` is the Drive id the shortcut points at, `targetMimeType`
  // says whether that target is a folder or a file. Drive does NOT resolve
  // shortcuts in files.list — the folder-download scan fetches the target
  // itself (files.get) and treats a folder target as a folder.
  shortcutDetails?: {
    targetId?: string;
    targetMimeType?: string;
  };
}
export interface DriveFilesListResponse {
  files?: DriveFileItem[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
}
export interface DriveFolderItem {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
}
export interface DriveFoldersListResponse {
  files?: DriveFolderItem[];
  nextPageToken?: string;
}

// Drive v3 passes resource keys for link-shared items in this HTTP header,
// formatted as `fileId/resourceKey` pairs joined by commas — not as a query
// parameter (developers.google.com/workspace/drive/api/guides/resource-keys).
export const DRIVE_RESOURCE_KEYS_HEADER = "X-Goog-Drive-Resource-Keys";

export interface DriveResourceKeyRef {
  id: string;
  resourceKey: string;
}

/** Trimmed non-empty resourceKey, or undefined when absent/blank. */
export function normalizeDriveResourceKey(
  resourceKey: string | undefined,
): string | undefined {
  if (typeof resourceKey !== "string") return undefined;
  const trimmed = resourceKey.trim();
  return trimmed === "" ? undefined : trimmed;
}

// Attach the known id/resourceKey pairs to request headers. Returns the
// original headers unchanged when there is nothing valid to send.
export function withDriveResourceKeys(
  headers: Record<string, string>,
  refs: readonly DriveResourceKeyRef[],
): Record<string, string> {
  const pairs = refs
    .filter((ref) => ref.id.trim() !== "" && ref.resourceKey.trim() !== "")
    .map((ref) => `${ref.id}/${ref.resourceKey}`);
  if (pairs.length === 0) return headers;
  return { ...headers, [DRIVE_RESOURCE_KEYS_HEADER]: pairs.join(",") };
}

export interface DriveStorageQuota {
  limit: number | null;
  usage: number;
  usageInDrive: number;
  usageInDriveTrash: number;
}

// Google Drive reports rate limiting as 403 with these `error.errors[].reason`
// values (usage limits): https://developers.google.com/drive/api/guides/handle-errors.
// Single source shared by the main-thread client (driveHttp) and the proSync
// worker (driveFetch) so the reason set cannot drift between the two.
export const DRIVE_RATE_LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
]);

// Transient HTTP statuses worth retrying: 429 (rate limit) and 5xx server
// errors, per Google API guidance. Other statuses (2xx, 4xx) are not retried.
// A 403 is only transient when its body identifies a Drive rate limit (see
// DRIVE_RATE_LIMIT_REASONS) — the callers decide that, not this predicate.
export const isTransientDriveStatus = (status: number): boolean =>
  status === 429 || (status >= 500 && status < 600);

// Google Drive error responses carry { error: { message, reason } } with the
// failure reason ALSO inside error.errors[].reason (handle-errors docs — real
// API shape). Only the public message/reason are read (never the raw body —
// it can embed file ids).
export interface DriveErrorBody {
  error?: {
    message?: unknown;
    reason?: unknown;
    errors?: Array<{ reason?: unknown }>;
  };
}
