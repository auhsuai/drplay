import { invoke } from "@tauri-apps/api/core";
import { DRIVE_FILES_URL, authHeaders } from "../../utils/driveFiles";
import { driveFetch } from "../../utils/driveHttp";
import { captureError } from "../../utils/errorLog";
import { parseProjectDocument } from "./document";
import {
  PROJECT_LOAD_COMMAND,
  PROJECT_SAVE_COMMAND,
  ProjectStoreError,
  type ProjectDocument,
  type ProjectLoadOutcome,
  type ProjectSourceMeta,
  type SourceDriveCheck,
} from "./types";

export {
  PROJECT_LOAD_COMMAND,
  PROJECT_SAVE_COMMAND,
  PROJECT_SCHEMA_VERSION,
  ProjectStoreError,
} from "./types";
export type {
  CreateProjectDocumentInput,
  ProjectDocument,
  ProjectLoadOutcome,
  ProjectSelection,
  ProjectSourceMeta,
  ProjectState,
  ProjectViewState,
  SerializedClip,
  SerializedEdl,
  SerializedFormatInfo,
  SerializedTrack,
  SourceDriveCheck,
} from "./types";
export {
  createProjectDocument,
  parseProjectDocument,
  projectDocumentToState,
} from "./document";

// Local project persistence: the Rust side writes the primary document with
// temp-file + fsync + rename and keeps one rotating backup. Drive source files
// are never modified by saving/restoring a project.

interface ProjectLoadResponse {
  content: string | null;
  source: "main" | "backup" | "none";
  recovered: boolean;
  mainCorrupted: boolean;
  error: string | null;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null) {
    const record = err as { message?: unknown; code?: unknown };
    if (typeof record.message === "string") return record.message;
    if (typeof record.code === "string") return record.code;
  }
  return "unknown";
}

export async function saveProjectDocument(doc: ProjectDocument): Promise<void> {
  const projectJson = JSON.stringify(doc);
  try {
    await invoke(PROJECT_SAVE_COMMAND, { projectJson });
  } catch (err) {
    throw new ProjectStoreError(
      "project_save_failed",
      `save project failed: ${errorMessage(err)}`,
    );
  }
}

export async function loadProjectDocument(): Promise<ProjectLoadOutcome> {
  let raw: unknown;
  try {
    raw = await invoke(PROJECT_LOAD_COMMAND);
  } catch (err) {
    const message = errorMessage(err);
    const code =
      /__TAURI_INTERNALS__|Cannot read properties of undefined|invoke is not a function/i.test(
        message,
      )
        ? "project_unavailable"
        : "project_load_failed";
    throw new ProjectStoreError(code, `load project failed: ${message}`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new ProjectStoreError("project_load_failed", "invalid load result");
  }
  const result = raw as Partial<ProjectLoadResponse>;
  if (typeof result.content !== "string") {
    return { status: "none" };
  }
  const doc = parseProjectDocument(result.content);
  return {
    status: "loaded",
    doc,
    recoveredFromBackup:
      result.recovered === true || result.source === "backup",
    mainCorrupted: result.mainCorrupted === true,
  };
}

type DriveFetchLike = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<Response>;

/**
 * Verify a saved source against the current Drive metadata (id + md5 + size)
 * before using the local cache, so an old cached copy is never silently used
 * after the Drive file changed or was deleted.
 */
export async function checkSourceOnDrive(
  saved: ProjectSourceMeta,
  token: string | null,
  fetchImpl: DriveFetchLike = driveFetch,
): Promise<SourceDriveCheck> {
  if (!token) {
    return {
      status: "unverified",
      reason: "no-token",
      message: "Sign in to Google Drive to reload sources",
    };
  }
  const fields = encodeURIComponent("id,name,size,md5Checksum,trashed");
  const url = `${DRIVE_FILES_URL}/${encodeURIComponent(saved.id)}?fields=${fields}`;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: authHeaders(token) });
  } catch (err) {
    const message = errorMessage(err);
    void captureError({
      level: "warn",
      source: "audioEditorProject",
      message: `source-check-failed (${saved.id}): ${message}`,
    });
    return {
      status: "unverified",
      reason: "network",
      message: "Could not reach Google Drive",
    };
  }
  if (response.status === 404) return { status: "missing" };
  if (response.status === 401 || response.status === 403) {
    return {
      status: "unverified",
      reason: "auth",
      message: "Google Drive sign-in expired",
    };
  }
  if (!response.ok) {
    return {
      status: "unverified",
      reason: response.status >= 500 ? "network" : "error",
      message: `Google Drive check failed (${String(response.status)})`,
    };
  }
  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch {
    return {
      status: "unverified",
      reason: "error",
      message: "Google Drive returned an invalid response",
    };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      status: "unverified",
      reason: "error",
      message: "Google Drive returned an invalid response",
    };
  }
  const item = body as Record<string, unknown>;
  if (item.trashed === true) return { status: "missing" };
  const currentSizeRaw =
    typeof item.size === "string"
      ? Number(item.size)
      : typeof item.size === "number"
        ? item.size
        : Number.NaN;
  const currentSize = Number.isFinite(currentSizeRaw) ? currentSizeRaw : null;
  const currentMd5 =
    typeof item.md5Checksum === "string" && item.md5Checksum.length > 0
      ? item.md5Checksum
      : null;
  const sizeChanged = currentSize !== null && currentSize !== saved.sizeBytes;
  const md5Changed =
    saved.md5.length > 0 &&
    currentMd5 !== null &&
    saved.md5.toLowerCase() !== currentMd5.toLowerCase();
  if (sizeChanged || md5Changed) {
    return { status: "changed", currentMd5, currentSize };
  }
  if (saved.md5.length > 0 && currentMd5 === null) {
    return {
      status: "unverified",
      reason: "error",
      message: "Google Drive did not report a checksum",
    };
  }
  return { status: "ok" };
}
