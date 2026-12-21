import { driveFetch, FOLDER_MIME, withDriveResourceKeys } from "./driveApi";
import type {
  DriveFileItem,
  DriveFolderItem,
  DriveResourceKeyRef,
} from "./driveApi";
import { authHeaders, DRIVE_FILES_URL } from "./driveFiles";
import { PAGINATION_PAGE_SIZE } from "./driveConstants";
import { getFolderMediaQuery, getFolderVideoQuery } from "./audioQuery";

// Worst-case safety cap: 10 pages = up to 10,000 results per call. Guards
// against a misbehaving server that keeps issuing nextPageToken forever.
const MAX_PAGINATION_PAGES = 10;

// Aggregate ALL pages of a Drive files.list query. Drive caps each request at
// PAGINATION_PAGE_SIZE and signals more results via nextPageToken
// (developers.google.com/workspace/drive/api/reference/rest/v3/files/list).
// The official samples always include nextPageToken in the `fields` mask — a
// partial-response mask without it silently drops the token, so the caller
// MUST pass a fields string that contains it. Break (not throw) if the caller
// aborts between pages; per-request aborts still reject via driveFetch.
// Generic over the item type so the folder listers and the trash lister share
// one loop instead of two copy-pasted copies. orderBy defaults to name; the
// trash lister overrides it with folder,name (its screen sorts folders first).
async function fetchAllPages<T>(
  token: string,
  query: string,
  fields: string,
  failureLabel: string,
  signal?: AbortSignal,
  orderBy: string = "name",
  resourceRefs: readonly DriveResourceKeyRef[] = [],
): Promise<T[]> {
  const baseUrl = `${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=${fields}&orderBy=${orderBy}&pageSize=${String(PAGINATION_PAGE_SIZE)}`;
  const all: T[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
    if (signal?.aborted) break;
    const url = pageToken
      ? `${baseUrl}&pageToken=${encodeURIComponent(pageToken)}`
      : baseUrl;
    const response = await driveFetch(url, {
      headers: withDriveResourceKeys(authHeaders(token), resourceRefs),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new Error(`Failed to ${failureLabel} (${String(response.status)})`);
    }
    let data: { files?: T[]; nextPageToken?: string };
    try {
      data = (await response.json()) as { files?: T[]; nextPageToken?: string };
    } catch {
      // A 200 body that is not JSON (proxy/truncated response) would otherwise
      // surface as a raw SyntaxError from json(); classify it so callers can
      // show a meaningful message. Never log the raw body (may be huge/opaque).
      throw new Error(`Failed to ${failureLabel} (malformed response)`);
    }
    if (Array.isArray(data.files)) all.push(...data.files);
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return all;
}

// Folder-typed wrapper around the generic paginator; keeps the folder listers
// reading at the DriveFolderItem level (behavior and signature unchanged).
async function fetchAllFolderPages(
  token: string,
  query: string,
  fields: string,
  failureLabel: string,
  signal?: AbortSignal,
  resourceRefs: readonly DriveResourceKeyRef[] = [],
): Promise<DriveFolderItem[]> {
  return fetchAllPages<DriveFolderItem>(
    token,
    query,
    fields,
    failureLabel,
    signal,
    "name",
    resourceRefs,
  );
}

// Search for folders matching a fully-built Drive query string.
// `query` must already be a valid Drive q-expression (e.g. escaped/quoted).
export async function searchFolders(
  token: string,
  query: string,
  signal?: AbortSignal,
): Promise<DriveFolderItem[]> {
  return fetchAllFolderPages(
    token,
    query,
    "nextPageToken,files(id,name,parents)",
    "search folders",
    signal,
  );
}

// List immediate folder children (subfolders only, not trashed).
export async function listFolderChildren(
  token: string,
  folderId: string,
  signal?: AbortSignal,
  resourceKey?: string,
): Promise<DriveFolderItem[]> {
  const q = `'${folderId}' in parents and trashed=false and mimeType='${FOLDER_MIME}'`;
  // Link-shared folders need their resourceKey echoed in the Drive header
  // (same contract normal browsing uses via withDriveResourceKeys), otherwise
  // files.list answers 404 for a folder the app can actually browse.
  const resourceRefs: DriveResourceKeyRef[] =
    resourceKey !== undefined ? [{ id: folderId, resourceKey }] : [];
  return fetchAllFolderPages(
    token,
    q,
    "nextPageToken,files(id,name)",
    "list folder children",
    signal,
    resourceRefs,
  );
}

// Fetch trashed items matching a fully-built Drive query string.
// Drive caps each request at PAGINATION_PAGE_SIZE results, so a trash list
// larger than one page was silently truncated without a nextPageToken loop
// (same pagination pattern as fetchAllFolderPages). nextPageToken MUST stay in
// the fields mask — Drive's partial response drops it otherwise. Keep
// orderBy=folder,name so folders sort before files in the trash screen.
// size/modifiedTime/trashedTime/appProperties feed the trash screen's size
// and deleted-date columns. The date shown follows the fallback chain
// appProperties.deletedByDrPlayAt (exact, written by deleteFile) →
// trashedTime (only populated for shared-drive items) → modifiedTime — which
// is ONLY AN APPROXIMATION: no official Drive doc states trashing bumps
// modifiedTime, so it is the last-resort tier and may not reflect the
// deletion date at all. appProperties is the app's private metadata (REST
// reference, File resource:
// developers.google.com/workspace/drive/api/reference/rest/v3/files).
export async function getTrashedFiles(
  token: string,
  query: string,
  signal?: AbortSignal,
): Promise<DriveFileItem[]> {
  return fetchAllPages<DriveFileItem>(
    token,
    query,
    "nextPageToken,files(id,name,mimeType,size,modifiedTime,trashedTime,appProperties)",
    "fetch trashed files",
    signal,
    "folder,name",
  );
}

// List a folder's immediate children that are playable audio/video files or
// subfolders (getFolderMediaQuery builds that condition), with every page
// aggregated. The recursive add-to-queue collector walks the tree one folder
// per call.
//
// `size` and `modifiedTime` are both in the fields mask because they are the
// two components of the chapter-cache key `[userEmail+trackId+fileSize+
// modifiedTime]`: the Track built from each row carries both, so a track played
// straight out of the queue keys its chapters on THIS version of the file
// instead of collapsing onto the "unknown" key.
//
// Carrying `modifiedTime` costs ZERO extra Drive requests. `files.list` returns
// every field named in the mask inside the SAME response, so adding one only
// adds a few bytes to each file object — it does not buy a second call per file
// (a `files.get` per row would, and that is NOT what happens here). The sibling
// `listFolderVideoFiles` below asks for the same two fields for the same reason.
export async function listFolderAudioFiles(
  token: string,
  folderId: string,
  signal?: AbortSignal,
): Promise<DriveFileItem[]> {
  return fetchAllPages<DriveFileItem>(
    token,
    // Phase A: audio|video union — "add folder to queue" must reach movies
    // too, or a movie folder queues nothing at all.
    getFolderMediaQuery(folderId),
    "nextPageToken,files(id,name,mimeType,size,modifiedTime,resourceKey)",
    "list folder audio files",
    signal,
  );
}

// List a folder's immediate VIDEO files (getFolderVideoQuery builds that
// condition), with every page aggregated.
//
// Separate from `listFolderAudioFiles` on purpose: that one is the audio|video
// union with subfolders included, which is the right shape for "add folder to
// queue" but the WRONG shape for a chapter scan — the scan wants exactly the
// video files of THIS folder, no subfolders to walk, and no audio file it would
// have to skip again after paying for the listing.
//
// `size` and `modifiedTime` are both in the fields mask because they ARE the
// cache key the scan checks against: without them every file would look
// version-less (size 0 / time "") and a re-encode could never invalidate its own
// row. Both come straight from the listing, so no `Track` field is needed.
export async function listFolderVideoFiles(
  token: string,
  folderId: string,
  signal?: AbortSignal,
): Promise<DriveFileItem[]> {
  const files = await fetchAllPages<DriveFileItem>(
    token,
    getFolderVideoQuery(folderId),
    "nextPageToken,files(id,name,mimeType,size,modifiedTime)",
    "list folder video files",
    signal,
  );
  // The query includes FOLDER_MIME so a folder-shaped row can legitimately come
  // back; the scan only ever wants files.
  return files.filter((file) => file.mimeType !== FOLDER_MIME);
}

// List EVERY immediate child of a folder (files, subfolders, shortcuts) —
// the folder-download scan needs the full tree, not just playable media.
// `trashed=false` is explicit: files.list returns trashed items by default.
// `shortcutDetails(targetId)` + `capabilities/canDownload` feed the scan's
// shortcut resolution and no-download skip; `md5Checksum` feeds the Rust
// verification gate for each downloaded file.
export async function listFolderAllEntries(
  token: string,
  folderId: string,
  signal?: AbortSignal,
): Promise<DriveFileItem[]> {
  return fetchAllPages<DriveFileItem>(
    token,
    `'${folderId}' in parents and trashed=false`,
    "nextPageToken,files(id,name,mimeType,size,md5Checksum,shortcutDetails(targetId),capabilities/canDownload,resourceKey)",
    "list folder entries",
    signal,
  );
}

// Fetch one file's metadata by id (files.get) — the folder-download scan
// uses it to resolve a shortcut's targetId into a real file/folder record.
// A 404/410 surfaces as a thrown error, which the caller treats as an
// unresolvable shortcut (skip + report), never as a download attempt.
export async function fetchDriveFileById(
  token: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<DriveFileItem> {
  const url = `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,md5Checksum,shortcutDetails(targetId),capabilities/canDownload,resourceKey`;
  const response = await driveFetch(url, {
    headers: authHeaders(token),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch file ${fileId} (${String(response.status)})`,
    );
  }
  return (await response.json()) as DriveFileItem;
}
