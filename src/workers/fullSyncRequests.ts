import { DRIVE_FILES_URL, FILES_FIELDS } from "./syncState";

const FILES_PAGE_SIZE = "1000";

// Only the fields the sweep's verdict needs.
const SWEEP_CONFIRM_FIELDS = "id,name,mimeType,trashed";

export function buildFilesUrl(query: string, pageToken: string): URL {
  const url = new URL(DRIVE_FILES_URL);
  url.searchParams.append("q", query);
  url.searchParams.append("fields", `nextPageToken,files(${FILES_FIELDS})`);
  url.searchParams.append("pageSize", FILES_PAGE_SIZE);
  if (pageToken) url.searchParams.append("pageToken", pageToken);
  return url;
}

export function buildSweepConfirmUrl(fileId: string): URL {
  const url = new URL(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`);
  url.searchParams.append("fields", SWEEP_CONFIRM_FIELDS);
  return url;
}
