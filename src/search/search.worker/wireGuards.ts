import type { RootSource } from "../../utils/rootFolders";
import type { FilterLanguage } from "../filters";
import { assertNever } from "../searchEngine";
import type {
  SearchQueryContext,
  SearchWorkerRequest,
  SearchWorkerResponse,
} from "./types";

// Wire-level mode whitelist. Narrowing happens here (untrusted input), so the
// mode-critical switch below can be EXHAUSTIVE over the union instead of
// quietly accepting/ignoring a value it does not understand.
function isSearchMode(value: unknown): value is SearchQueryContext["mode"] {
  switch (value) {
    case "global":
    case "recursive":
    case "folder":
      return true;
    default:
      return false;
  }
}

// Modes that are meaningless without the folder they are scoped to. Recursive
// and folder-only queries MUST name a non-empty currentFolderId: a frame that
// lost its context is a bug to reject, never a request for a wider scope.
function modeRequiresCurrentFolderId(
  mode: SearchQueryContext["mode"],
): boolean {
  switch (mode) {
    case "global":
      return false;
    case "recursive":
    case "folder":
      return true;
    default:
      return assertNever(mode);
  }
}

function isFilterLanguage(value: unknown): value is FilterLanguage {
  return value === "en" || value === "vi";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

function isRootSource(value: unknown): value is RootSource {
  return (
    value === "google" ||
    value === "telegram" ||
    value === "shared" ||
    value === "hhpanda" ||
    value === "sieutamphim" ||
    value === "sports" ||
    value === "source3"
  );
}

function isRootSourceRecord(
  value: unknown,
): value is Record<string, RootSource> {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every(isRootSource);
}

export function isSearchWorkerRequest(
  data: unknown,
): data is SearchWorkerRequest {
  if (typeof data !== "object" || data === null) return false;
  if (!("type" in data)) return false;
  const type = (data as { type?: unknown }).type;
  if (type === "init" || type === "invalidate") return true;
  if (type === "query") {
    const req = data as {
      requestId?: unknown;
      query?: unknown;
      limit?: unknown;
      userEmail?: unknown;
      context?: unknown;
    };
    if (
      typeof req.requestId !== "number" ||
      typeof req.query !== "string" ||
      typeof req.limit !== "number" ||
      typeof req.userEmail !== "string"
    ) {
      return false;
    }
    // context is REQUIRED (fail-closed): a frame without a valid scope is
    // rejected here and nothing is queried — no unscoped fallback exists.
    if (typeof req.context !== "object" || req.context === null) return false;
    const ctx = req.context as {
      mode?: unknown;
      rootIds?: unknown;
      currentFolderId?: unknown;
      sortField?: unknown;
      sortDir?: unknown;
      filterLanguage?: unknown;
      rootNames?: unknown;
      rootSources?: unknown;
    };
    if (!isSearchMode(ctx.mode)) return false;
    // Recursive AND folder mode MUST name their folder (fail-closed): a frame
    // without a non-empty currentFolderId is a lost-context bug, not a request
    // for the global scope — reject it instead of widening the search.
    if (
      modeRequiresCurrentFolderId(ctx.mode) &&
      (typeof ctx.currentFolderId !== "string" || ctx.currentFolderId === "")
    ) {
      return false;
    }
    return (
      Array.isArray(ctx.rootIds) &&
      ctx.rootIds.every((id) => typeof id === "string" && id.length > 0) &&
      (ctx.currentFolderId === undefined ||
        typeof ctx.currentFolderId === "string") &&
      (ctx.sortField === "relevance" ||
        ctx.sortField === "name" ||
        ctx.sortField === "modifiedTime" ||
        ctx.sortField === "size") &&
      (ctx.sortDir === "asc" || ctx.sortDir === "desc") &&
      isFilterLanguage(ctx.filterLanguage) &&
      (ctx.rootNames === undefined || isStringRecord(ctx.rootNames)) &&
      (ctx.rootSources === undefined || isRootSourceRecord(ctx.rootSources))
    );
  }
  return false;
}

export function isSearchWorkerResponse(
  data: unknown,
): data is SearchWorkerResponse {
  if (typeof data !== "object" || data === null) return false;
  const r = data as {
    type?: unknown;
    requestId?: unknown;
    message?: unknown;
    hits?: unknown;
  };
  if (r.type === "ready") return true;
  if (r.type === "results") {
    return typeof r.requestId === "number" && Array.isArray(r.hits);
  }
  if (r.type === "error") {
    return (
      typeof r.message === "string" &&
      (r.requestId === undefined || typeof r.requestId === "number")
    );
  }
  return false;
}

// A query frame that fails the wire guard still gets an explicit fail-closed
// answer () for its requestId when it carries one, so the UI can never
// wait forever and the pipeline has no silent hole. Frames that are not a
// query at all (or carry no numeric requestId) stay dropped.
export function failClosedQueryRequestId(data: unknown): number | null {
  if (typeof data !== "object" || data === null) return null;
  const frame = data as { type?: unknown; requestId?: unknown };
  if (frame.type !== "query") return null;
  return typeof frame.requestId === "number" ? frame.requestId : null;
}
