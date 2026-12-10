import { normalizeText } from "../utils/normalizeText";
import { DRIVE_FILES_URL } from "../utils/driveFiles";
import { FOLDER_MIME } from "../utils/driveTypes";
import { isPlayableMediaFile } from "../utils/mediaKind";
import { stripExtension } from "../utils/metadata/pipelineHelpers";
import { toSize } from "../workers/driveMapping";
import type { SearchHit } from "./searchEngine";

// Pure request/response layer for the server-side half of hybrid search (S2).
// NOTHING here touches the network: the remote-search hook owns the fetch, the
// abort handling and the retry (driveFetch). Splitting it out keeps the wire
// format and the untrusted-response narrowing testable without a token.
//
// Docs (read before writing this module):
// - Search query syntax, escaping of `\` and `'`, `name contains` = SUBSTRING,
//   and "no recursive descendant query":
//   developers.google.com/workspace/drive/api/guides/search-files
// - files.list parameters (pageSize max 1000, no default orderBy,
//   nextPageToken / incompleteSearch, corpora default `user`, shared drives need
//   includeItemsFromAllDrives + supportsAllDrives):
//   developers.google.com/workspace/drive/api/reference/rest/v3/files/list
// - Quota (files.list = 100 units, 325,000 units/min/user): the rate limit is
//   NOT enforced at this layer.
//   developers.google.com/workspace/drive/api/guides/limits

// One request per settled query, at the documented maximum page size. The UI
// cap is a separate constant below; `nextPageToken` is still returned so a later
// slice can decide to page without touching the wire contract.
export const DRIVE_SEARCH_PAGE_SIZE = 1000;

// How many remote hits may enter the merged result list. Kept separate from the
// page size on purpose: we fetch wide (cheap, one request) and show narrow.
export const DRIVE_SEARCH_REMOTE_LIMIT = 100;

// Only the fields the merge + sort actually read. `parents` is needed for the
// scope proof, `size`/`modifiedTime` for the sort model, `nextPageToken` and
// `incompleteSearch` for honest UI/state reporting.
export const DRIVE_SEARCH_FIELDS =
  "nextPageToken,incompleteSearch,files(id,name,mimeType,size,modifiedTime,parents)";

// No default order is guaranteed by Drive; `modifiedTime desc` is the ordering
// Google recommends for time-based sorting on large collections.
export const DRIVE_SEARCH_ORDER_BY = "modifiedTime desc";

// Search everywhere the user can read, not just My Drive: the browse path
// already lists Shared Drives, so a server-side search that omitted them would
// reproduce the "browse to see it" symptom this feature exists to fix.
const DRIVE_SEARCH_CORPORA = "allDrives";

/** A Drive file resource narrowed to the fields this feature consumes. */
export interface DriveSearchRow {
  id: string;
  name: string;
  mimeType: string;
  /** Already converted from Drive's int64-as-string. */
  size?: number | undefined;
  modifiedTime?: string | undefined;
  parents?: string[] | undefined;
}

/** One parsed `files.list` page. */
export interface DriveSearchPage {
  rows: DriveSearchRow[];
  nextPageToken: string | null;
  incompleteSearch: boolean;
}

/**
 * Escape a value for a single-quoted Drive query literal. The backslash pass
 * MUST run first, otherwise the backslashes this function inserts for quotes
 * would be doubled again (docs: `name contains 'quinn\'s paper\\essay'`).
 */
export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Build the `name contains …` half of `q` from a raw user query.
 *
 * Each whitespace-separated token becomes its own substring clause ANDed with
 * the others — the same "all words must match" semantics the local MiniSearch
 * index uses (`combineWith: "AND"`). A token that carries diacritics also gets
 * a diacritic-free variant, because Drive matches the literal stored name and
 * users type unaccented Vietnamese far more often than accented.
 *
 * @returns the clause, or null when the query has no usable token (query stays
 * local-only in that case — never send an unbounded `files.list`).
 */
export function buildDriveSearchNameClause(query: string): string | null {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;

  const clauses = tokens.map((token): string => {
    const raw = `name contains '${escapeDriveQueryLiteral(token)}'`;
    const normalized = normalizeText(token);
    // normalizeText also lowercases, so an ASCII token normalizes to its own
    // lowercase form — no second clause is worth 100 quota units then.
    if (normalized === token.toLowerCase()) return raw;
    return `(${raw} or name contains '${escapeDriveQueryLiteral(normalized)}')`;
  });
  return clauses.join(" and ");
}

/**
 * Full `files.list` URL for a search query.
 *
 * The extension allowlist is deliberately NOT part of `q`: the query string has
 * no documented length limit, the letter-case/spacing of a download name is
 * unpredictable, and the media predicate would then exist twice (plan decision
 * 4). Rows are filtered client-side by `driveRowToSearchHit`.
 *
 * Parameters are encoded by URLSearchParams, not by hand — a single encoding
 * pass keeps a literal `'` or `\` out of the URL while the value the server
 * decodes is exactly the escaped query literal.
 *
 * @returns the URL, or null for a query with no usable token.
 */
export function buildDriveSearchUrl(query: string): string | null {
  const nameClause = buildDriveSearchNameClause(query);
  if (nameClause === null) return null;

  const params = new URLSearchParams({
    q: `(${nameClause}) and trashed=false`,
    fields: DRIVE_SEARCH_FIELDS,
    orderBy: DRIVE_SEARCH_ORDER_BY,
    pageSize: String(DRIVE_SEARCH_PAGE_SIZE),
    corpora: DRIVE_SEARCH_CORPORA,
    includeItemsFromAllDrives: "true",
    supportsAllDrives: "true",
  });
  return `${DRIVE_FILES_URL}?${params.toString()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// An absent/malformed `parents` is "unknown parent", not "no parent": keeping it
// undefined lets the scope proof (S3) tell the two apart. Non-string elements
// are dropped rather than rejecting the whole row.
function readParents(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((parent): parent is string => typeof parent === "string");
}

function readRow(value: unknown): DriveSearchRow | null {
  if (!isRecord(value)) return null;
  const id = readNonEmptyString(value.id);
  const name = readNonEmptyString(value.name);
  const mimeType = readNonEmptyString(value.mimeType);
  if (id === undefined || name === undefined || mimeType === undefined) {
    return null;
  }

  const row: DriveSearchRow = { id, name, mimeType };
  // Drive returns int64 as a STRING; the conversion is shared with the sync
  // mapper so both paths cannot disagree about what a size is.
  if (typeof value.size === "string") {
    const size = toSize(value.size);
    if (size !== undefined) row.size = size;
  }
  const modifiedTime = readNonEmptyString(value.modifiedTime);
  if (modifiedTime !== undefined) row.modifiedTime = modifiedTime;
  const parents = readParents(value.parents);
  if (parents !== undefined) row.parents = parents;
  return row;
}

/**
 * Narrow an untrusted `files.list` body. Malformed rows are dropped one by one
 * (never throw): a single bad resource must not blank the whole remote section.
 * Nothing is logged — the body is user data.
 */
export function parseDriveSearchResponse(data: unknown): DriveSearchPage {
  if (!isRecord(data)) {
    return { rows: [], nextPageToken: null, incompleteSearch: false };
  }

  const rows: DriveSearchRow[] = [];
  if (Array.isArray(data.files)) {
    for (const file of data.files) {
      const row = readRow(file);
      if (row !== null) rows.push(row);
    }
  }

  return {
    rows,
    nextPageToken: readNonEmptyString(data.nextPageToken) ?? null,
    incompleteSearch: data.incompleteSearch === true,
  };
}

/**
 * Map a parsed Drive row to the shared hit shape. Folders always pass; files
 * must satisfy the SAME media predicate the sync/browse ingest uses, so remote
 * results can never show something the library itself would refuse to hold.
 *
 * @returns the hit, or null for a non-folder row that is not playable media.
 */
export function driveRowToSearchHit(row: DriveSearchRow): SearchHit | null {
  const isFolder = row.mimeType === FOLDER_MIME;
  if (!isFolder && !isPlayableMediaFile(row.name)) return null;

  const hit: SearchHit = {
    id: row.id,
    // No relevance signal from Drive: the merged list keeps local relevance
    // ordering and appends remote hits after it (plan decision 7).
    score: 0,
    name: row.name,
    isFolder,
    // A folder's name is its label; a file's extension is not part of a title.
    title: isFolder ? row.name : stripExtension(row.name),
    artist: null,
    parentId: row.parents?.[0] ?? "",
    mimeType: row.mimeType,
  };
  // exactOptionalPropertyTypes: only write the optional fields when present.
  if (row.size !== undefined) hit.size = row.size;
  if (row.modifiedTime !== undefined) hit.modifiedTime = row.modifiedTime;
  return hit;
}
