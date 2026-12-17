import { fetchWithAuth } from "../utils/apiClient";
import { authHeaders } from "../utils/authHeaders";
import {
  DRIVE_FILES_URL,
  FOLDER_MIME,
  classifyDriveError,
  isRateLimit403Response,
} from "../utils/driveApi";
import { captureError } from "../utils/errorLog";
import { FolderResolveError, parseFolderInput } from "./folderInput";

const RESOLVER_SOURCE = "audioEditorFolderResolver";
const VALIDATION_TIMEOUT_MS = 10_000;
const MAX_FOLDER_PATH_DEPTH = 20;

export interface ResolvedFolder {
  kind: "path" | "id";
  id: string;
  path: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function logValidationFailure(operation: string, reason: string): void {
  void captureError({
    level: "warn",
    source: RESOLVER_SOURCE,
    message: `folder-validate-failed op=${operation} reason=${reason}`,
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
}

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function requestDrive(
  url: string,
  token: string,
  operation: "files.list" | "files.get",
  signal?: AbortSignal,
): Promise<Response> {
  try {
    return await fetchWithAuth(url, {
      headers: authHeaders(token),
      ...(signal ? { signal } : {}),
      timeoutMs: VALIDATION_TIMEOUT_MS,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    logValidationFailure(operation, classifyDriveError(err));
    throw new FolderResolveError("network");
  }
}

async function readJsonBody(
  response: Response,
  operation: string,
): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    logValidationFailure(operation, "malformed-response");
    throw new FolderResolveError("network");
  }
}

async function assertResponseOk(
  response: Response,
  operation: string,
  kind: "path" | "id",
): Promise<void> {
  if (response.ok) return;
  const status = response.status;
  if (status === 401) throw new FolderResolveError("unauthenticated");
  if (status === 429 || status >= 500) {
    logValidationFailure(operation, `http-${String(status)}`);
    throw new FolderResolveError("network");
  }
  if (status === 403) {
    if (await isRateLimit403Response(response)) {
      logValidationFailure(operation, "http-403-rate-limit");
      throw new FolderResolveError("network");
    }
    throw new FolderResolveError(kind === "id" ? "idNotFound" : "pathNotFound");
  }
  if (kind === "id") {
    logValidationFailure(operation, `http-${String(status)}`);
    throw new FolderResolveError("idNotFound");
  }
  throw new FolderResolveError("pathNotFound");
}

interface FolderChild {
  id: string;
  name: string;
}

async function findChildFolder(
  token: string,
  parentId: string,
  segment: string,
  signal?: AbortSignal,
): Promise<FolderChild> {
  const normalizedName = segment.normalize("NFC");
  const params = new URLSearchParams({
    q: `name = '${escapeDriveQueryValue(normalizedName)}' and '${escapeDriveQueryValue(parentId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
    fields: "files(id,name,mimeType,parents)",
    spaces: "drive",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  const response = await requestDrive(
    `${DRIVE_FILES_URL}?${params.toString()}`,
    token,
    "files.list",
    signal,
  );
  await assertResponseOk(response, "files.list", "path");
  const data = await readJsonBody(response, "files.list");
  const rawFiles =
    isRecord(data) && Array.isArray(data.files) ? data.files : [];
  const matches = rawFiles.filter(
    (item): item is Record<string, unknown> =>
      isRecord(item) &&
      typeof item.id === "string" &&
      typeof item.name === "string" &&
      item.mimeType === FOLDER_MIME &&
      item.trashed !== true &&
      item.name.normalize("NFC") === normalizedName,
  );
  if (matches.length > 1) throw new FolderResolveError("ambiguous");
  const match = matches[0];
  if (!match) throw new FolderResolveError("pathNotFound");
  return { id: match.id as string, name: match.name as string };
}

async function resolvePath(
  segments: string[],
  token: string,
  signal?: AbortSignal,
): Promise<ResolvedFolder> {
  const path: string[] = [];
  let parentId = "root";
  for (const segment of segments) {
    throwIfAborted(signal);
    const child = await findChildFolder(token, parentId, segment, signal);
    path.push(child.name.normalize("NFC"));
    parentId = child.id;
  }
  return { kind: "path", id: parentId, path };
}

function folderGetUrl(fileId: string, fields: string): string {
  const url = new URL(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`);
  url.searchParams.set("fields", fields);
  url.searchParams.set("supportsAllDrives", "true");
  return url.toString();
}

async function fetchParentFolder(
  token: string,
  parentId: string,
  signal?: AbortSignal,
): Promise<{ name: string; parentId: string | null } | null> {
  const response = await requestDrive(
    folderGetUrl(parentId, "id,name,parents"),
    token,
    "files.get",
    signal,
  );
  if (!response.ok) {
    const status = response.status;
    if (status === 401) throw new FolderResolveError("unauthenticated");
    if (
      status === 429 ||
      status >= 500 ||
      (status === 403 && (await isRateLimit403Response(response)))
    ) {
      logValidationFailure("files.get", `http-${String(status)}`);
      throw new FolderResolveError("network");
    }
    // Parent is gone or inaccessible: keep the partial path instead of failing
    // the already-validated folder.
    return null;
  }
  const data = await readJsonBody(response, "files.get");
  if (!isRecord(data) || typeof data.name !== "string") {
    logValidationFailure("files.get", "malformed-parent");
    throw new FolderResolveError("network");
  }
  const parents = Array.isArray(data.parents)
    ? data.parents.filter(
        (parent): parent is string => typeof parent === "string",
      )
    : [];
  return {
    name: data.name.normalize("NFC"),
    parentId: parents[0] ?? null,
  };
}

async function resolveId(
  id: string,
  token: string,
  signal?: AbortSignal,
): Promise<ResolvedFolder> {
  throwIfAborted(signal);
  const response = await requestDrive(
    folderGetUrl(id, "id,name,mimeType,parents,trashed"),
    token,
    "files.get",
    signal,
  );
  await assertResponseOk(response, "files.get", "id");
  const data = await readJsonBody(response, "files.get");
  if (
    !isRecord(data) ||
    typeof data.id !== "string" ||
    typeof data.name !== "string" ||
    typeof data.mimeType !== "string"
  ) {
    logValidationFailure("files.get", "malformed-folder");
    throw new FolderResolveError("network");
  }
  if (data.mimeType !== FOLDER_MIME) throw new FolderResolveError("notFolder");
  if (data.trashed === true) throw new FolderResolveError("trashed");

  const folderId = data.id;
  const path = [data.name.normalize("NFC")];
  const visited = new Set<string>([folderId]);
  const parents = Array.isArray(data.parents)
    ? data.parents.filter(
        (parent): parent is string => typeof parent === "string",
      )
    : [];
  let parentId: string | null = parents[0] ?? null;
  while (
    parentId !== null &&
    parentId !== "root" &&
    path.length < MAX_FOLDER_PATH_DEPTH
  ) {
    if (visited.has(parentId)) break;
    visited.add(parentId);
    throwIfAborted(signal);
    const parent = await fetchParentFolder(token, parentId, signal);
    if (!parent) break;
    path.push(parent.name);
    parentId = parent.parentId;
  }
  path.reverse();
  return { kind: "id", id: folderId, path };
}

export async function resolveFolderInput(
  raw: string,
  token: string | null | undefined,
  signal?: AbortSignal,
): Promise<ResolvedFolder> {
  if (!token) throw new FolderResolveError("unauthenticated");
  const parsed = parseFolderInput(raw);
  if (!parsed.ok) {
    throw new FolderResolveError(
      parsed.reason === "invalidLink" ? "idNotFound" : "pathNotFound",
    );
  }
  if (parsed.kind === "path") {
    return resolvePath(parsed.segments, token, signal);
  }
  return resolveId(parsed.id, token, signal);
}
