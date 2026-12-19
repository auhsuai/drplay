import { authHeaders, DRIVE_FILES_URL } from "./driveFiles";
import {
  classifyDriveError,
  driveFetch,
  FOLDER_MIME,
  isRateLimit403Response,
} from "./driveApi";
import { captureError } from "./errorLog";
import { parseRootCapabilities, type RootCapabilities } from "./rootFolders";

const SHARED_WITH_ME_SOURCE = "sharedWithMe";
// Drive's documented maximum pageSize for files.list is 1000 (larger values
// are coerced); one named constant keeps the request explicit.
export const SHARED_WITH_ME_PAGE_SIZE = 1000;
// Safety cap against a misbehaving server that keeps issuing unique
// nextPageTokens; exceeding it is an error, never a silent truncation.
const MAX_SHARED_WITH_ME_PAGES = 100;

export const SHARED_WITH_ME_QUERY = `sharedWithMe = true and mimeType = '${FOLDER_MIME}' and trashed = false`;
export const SHARED_WITH_ME_FIELDS =
  "nextPageToken,files(id,name,mimeType,resourceKey,capabilities(canDownload,canEdit,canAddChildren,canDelete))";

export type SharedWithMeErrorCode =
  "unauthenticated" | "permission" | "network" | "unknown";

export class SharedWithMeError extends Error {
  readonly code: SharedWithMeErrorCode;

  constructor(code: SharedWithMeErrorCode) {
    super(code);
    this.name = "SharedWithMeError";
    this.code = code;
  }
}

export interface SharedWithMeFolder {
  id: string;
  name: string;
  resourceKey?: string;
  capabilities?: RootCapabilities;
}

function logListFailure(reason: string): void {
  void captureError({
    level: "warn",
    source: SHARED_WITH_ME_SOURCE,
    message: `shared-with-me-list-failed: ${reason}`,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function classifyHttpError(
  response: Response,
): Promise<SharedWithMeErrorCode> {
  if (response.status === 401) return "unauthenticated";
  if (response.status === 403) {
    return (await isRateLimit403Response(response)) ? "network" : "permission";
  }
  if (response.status === 429 || response.status >= 500) return "network";
  return "unknown";
}

function parseSharedFolder(raw: unknown): SharedWithMeFolder | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim() === "") return null;
  if (typeof raw.name !== "string" || raw.name.trim() === "") return null;
  const resourceKey =
    typeof raw.resourceKey === "string" && raw.resourceKey.trim() !== ""
      ? raw.resourceKey.trim()
      : undefined;
  const capabilities = parseRootCapabilities(raw.capabilities);
  return {
    id: raw.id,
    name: raw.name,
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
}

export async function listSharedWithMeFolders(
  token: string,
  signal?: AbortSignal,
): Promise<SharedWithMeFolder[]> {
  if (!token) {
    logListFailure("unauthenticated: missing-token");
    throw new SharedWithMeError("unauthenticated");
  }
  const folders: SharedWithMeFolder[] = [];
  const seenTokens = new Set<string>();
  const isAborted = (): boolean => signal?.aborted === true;
  let pageToken: string | undefined;
  let pageCount = 0;

  for (;;) {
    if (isAborted()) {
      throw new DOMException("aborted", "AbortError");
    }
    if (pageCount >= MAX_SHARED_WITH_ME_PAGES) {
      logListFailure(`pagination-cap-reached pages=${String(pageCount)}`);
      throw new SharedWithMeError("unknown");
    }
    pageCount += 1;

    const url = new URL(DRIVE_FILES_URL);
    url.searchParams.set("q", SHARED_WITH_ME_QUERY);
    url.searchParams.set("fields", SHARED_WITH_ME_FIELDS);
    url.searchParams.set("spaces", "drive");
    url.searchParams.set("supportsAllDrives", "true");
    url.searchParams.set("includeItemsFromAllDrives", "true");
    url.searchParams.set("pageSize", String(SHARED_WITH_ME_PAGE_SIZE));
    if (pageToken !== undefined) {
      url.searchParams.set("pageToken", pageToken);
    }

    let response: Response;
    try {
      response = await driveFetch(url.toString(), {
        headers: authHeaders(token),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (isAborted()) throw err;
      const tag = classifyDriveError(err);
      logListFailure(`request-failed err=${tag}`);
      throw new SharedWithMeError(
        tag === "timeout" || tag === "network" ? "network" : "unknown",
      );
    }

    if (!response.ok) {
      const code = await classifyHttpError(response);
      logListFailure(`http-${String(response.status)} code=${code}`);
      throw new SharedWithMeError(code);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      logListFailure("malformed-response");
      throw new SharedWithMeError("unknown");
    }
    if (!isRecord(data) || !Array.isArray(data.files)) {
      logListFailure("malformed-shape");
      throw new SharedWithMeError("unknown");
    }

    for (const raw of data.files) {
      const folder = parseSharedFolder(raw);
      if (folder !== null) folders.push(folder);
    }

    const nextToken = data.nextPageToken;
    if (nextToken === undefined || nextToken === "") break;
    if (typeof nextToken !== "string") {
      logListFailure("malformed-next-page-token");
      throw new SharedWithMeError("unknown");
    }
    if (seenTokens.has(nextToken)) {
      logListFailure("repeated-next-page-token");
      throw new SharedWithMeError("unknown");
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  return folders;
}
