import { escapeDriveQueryLiteral } from "../search/driveSearchQuery";
import { PAGINATION_PAGE_SIZE } from "./driveConstants";
import { authHeaders, DRIVE_FILES_URL } from "./driveFiles";
import { classifyDriveError, driveFetch } from "./driveHttp";
import { FOLDER_MIME } from "./driveTypes";

// Drive folder-child lookup used by upload conflict detection (Slice 4a).
//
// One normalized shape (`DriveLookupEntry`) so callers (folder merge now,
// queue conflict detection in Slice 4b) do not re-parse untrusted JSON. Every
// request uses the same auth header + retry/timeout path as the rest of the
// Drive client (`driveFetch`), excludes trashed items and asks for shared-drive
// items too (files.list defaults to My Drive otherwise).
//
// Wire format docs:
// - files.list q/fields/pageToken/pageSize, shared drive flags:
//   https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list
// - shared-drive query parameters (`corpora=allDrives`,
//   `includeItemsFromAllDrives=true`, `supportsAllDrives=true`):
//   https://developers.google.com/workspace/drive/api/guides/enable-shareddrives
// - escaping `\` and `'` in single-quoted query literals:
//   https://developers.google.com/workspace/drive/api/guides/ref-search-terms

/** Fields requested from files.list; nextPageToken MUST stay in the mask. */
export const DRIVE_LOOKUP_FIELDS =
  "nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime)";

// Include My Drive and every shared drive the user belongs to.
export const DRIVE_LOOKUP_CORPORA = "allDrives";

// Safety cap against a server that keeps returning nextPageToken forever.
// Hitting it fails loudly instead of silently truncating the listing (a missed
// folder would cause a duplicate create).
export const MAX_LOOKUP_PAGES = 100;

const FAILURE_PREFIX = "Failed to list drive children";

/** A Drive child entry normalized for conflict rules. */
export interface DriveLookupEntry {
  id: string;
  name: string;
  mimeType: string;
  /** Drive int64-as-string converted to a number; absent when not reported. */
  size?: number;
  md5Checksum?: string;
  modifiedTime?: string;
}

export interface DriveLookupOptions {
  /** Exact child name clause (optional). */
  name?: string;
  /** Restrict the query to folders (optional). */
  folderOnly?: boolean;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function lookupError(detail: string): Error {
  return new Error(`${FAILURE_PREFIX} (${detail})`);
}

/**
 * Drive q expression for direct children of `parentId`: trashed items are
 * excluded, literals are escaped (`\` then `'`), and optional exact-name /
 * folder-only clauses are appended.
 */
export function buildDriveChildQuery(
  parentId: string,
  options: Pick<DriveLookupOptions, "name" | "folderOnly"> = {},
): string {
  const clauses = [
    `'${escapeDriveQueryLiteral(parentId)}' in parents`,
    "trashed=false",
  ];
  if (options.name !== undefined) {
    clauses.push(`name='${escapeDriveQueryLiteral(options.name)}'`);
  }
  if (options.folderOnly === true) {
    clauses.push(`mimeType='${FOLDER_MIME}'`);
  }
  return clauses.join(" and ");
}

function buildLookupUrl(query: string, pageToken?: string): string {
  const params = new URLSearchParams({
    q: query,
    fields: DRIVE_LOOKUP_FIELDS,
    pageSize: String(PAGINATION_PAGE_SIZE),
    corpora: DRIVE_LOOKUP_CORPORA,
    includeItemsFromAllDrives: "true",
    supportsAllDrives: "true",
  });
  if (pageToken !== undefined) params.set("pageToken", pageToken);
  return `${DRIVE_FILES_URL}?${params.toString()}`;
}

async function fetchLookupPage(
  url: string,
  token: string,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await driveFetch(url, {
      headers: authHeaders(token),
      ...(signal ? { signal } : {}),
    });
  } catch (err: unknown) {
    // Caller cancellation is not an error to wrap: propagate untouched.
    if (signal?.aborted === true) throw err;
    throw lookupError(classifyDriveError(err));
  }
  if (!response.ok) {
    throw lookupError(String(response.status));
  }
  try {
    return await response.json();
  } catch {
    // Never log the raw body (may be huge/opaque user data).
    throw lookupError("malformed response");
  }
}

function parseSize(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseLookupEntry(raw: unknown): DriveLookupEntry {
  if (!isRecord(raw)) throw lookupError("invalid item");
  const id = nonEmptyString(raw.id);
  const name = nonEmptyString(raw.name);
  const mimeType = nonEmptyString(raw.mimeType);
  if (id === undefined || name === undefined || mimeType === undefined) {
    throw lookupError("invalid item");
  }
  const entry: DriveLookupEntry = { id, name, mimeType };
  const size = parseSize(raw.size);
  if (size !== undefined) entry.size = size;
  const md5 = nonEmptyString(raw.md5Checksum);
  if (md5 !== undefined) entry.md5Checksum = md5;
  const modifiedTime = nonEmptyString(raw.modifiedTime);
  if (modifiedTime !== undefined) entry.modifiedTime = modifiedTime;
  return entry;
}

/**
 * List every non-trashed immediate child of `parentId`, following
 * nextPageToken to the last page. Network/HTTP/JSON/shape failures throw an
 * error carrying context (never the token or response body).
 */
export async function listDriveChildEntries(
  token: string,
  parentId: string,
  options: DriveLookupOptions = {},
): Promise<DriveLookupEntry[]> {
  const query = buildDriveChildQuery(parentId, options);
  const entries: DriveLookupEntry[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_LOOKUP_PAGES; page += 1) {
    const body = await fetchLookupPage(
      buildLookupUrl(query, pageToken),
      token,
      options.signal,
    );
    if (!isRecord(body)) throw lookupError("invalid response");
    if (body.files !== undefined) {
      if (!Array.isArray(body.files)) throw lookupError("invalid response");
      for (const file of body.files) {
        entries.push(parseLookupEntry(file));
      }
    }
    const next = nonEmptyString(body.nextPageToken);
    if (next === undefined) return entries;
    pageToken = next;
  }

  throw lookupError("pagination limit");
}
