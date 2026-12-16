import { Channel, invoke } from "@tauri-apps/api/core";

import type { ExportArtifact } from "./native";
import { sanitizeFileName } from "./settings";
import { captureError } from "../utils/errorLog";
import { backoffDelay } from "../utils/retryDelay";
import { getValidToken } from "../utils/tokenRefresh";
import {
  findFileConflict,
  isFolderEntry,
  isIdenticalFile,
  nextKeepBothFileName,
  type UploadConflictEntry,
} from "../utils/uploadConflictRules";
import {
  submitUploadConflictBatch,
  type UploadConflictChoice,
  type UploadConflictPromptItem,
} from "../utils/uploadConflictCoordinator";
import { listDriveChildEntries } from "../utils/uploadDriveLookup";
import {
  getUploadConflictMode,
  type UploadConflictMode,
} from "../utils/uploadSettings";
import {
  toUploadJobError,
  type UploadProgressEvent,
  type UploadResultEvent,
} from "../utils/uploadJobTypes";

export const EXPORT_UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;
export const MAX_EXPORT_UPLOAD_ATTEMPTS = 3;
const RETRYABLE_UPLOAD_CODES = new Set([
  "network",
  "rate_limited",
  "server",
  "session_expired",
]);
const LOG_SOURCE = "audioEditorExport";

export class ExportFlowError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ExportFlowError";
    this.code = code;
  }
}

export interface ExportUploadRequest {
  uploadId: string;
  filePath: string;
  parentId: string;
  fileName: string;
  mimeType: string;
  totalSize: number;
  chunkSize: number;
  token: string;
  resumeSessionUri?: string | undefined;
  clientGeneratedId?: string | undefined;
  replaceFileId?: string | undefined;
  effectiveFileName?: string | undefined;
}

export interface ExportUploadDeps {
  getToken?: (force: boolean) => Promise<string | null>;
  listChildren?: (
    token: string,
    folderId: string,
  ) => Promise<UploadConflictEntry[]>;
  getConflictMode?: () => UploadConflictMode;
  askConflict?: (
    batchId: string,
    item: UploadConflictPromptItem,
  ) => Promise<UploadConflictChoice>;
  upload?: (
    request: ExportUploadRequest,
    onEvent: (event: UploadProgressEvent) => void,
  ) => Promise<UploadResultEvent>;
  sleep?: (ms: number) => Promise<void>;
  newUploadId?: () => string;
  newBatchId?: () => string;
}

export interface ExportUploadInput {
  artifact: ExportArtifact;
  fileName: string;
  parentId: string;
}

export type ExportUploadOutcome =
  | {
      status: "uploaded";
      fileId: string;
      name: string;
      sizeBytes: number;
      md5: string;
    }
  | { status: "skipped"; reason: "duplicate-name" };

function randomId(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function exportMimeType(format: string): string {
  switch (format.toLowerCase()) {
    case "wav":
      return "audio/wav";
    case "flac":
      return "audio/flac";
    case "mp3":
      return "audio/mpeg";
    case "m4a":
      return "audio/mp4";
    default:
      return "application/octet-stream";
  }
}

async function defaultUpload(
  request: ExportUploadRequest,
  onEvent: (event: UploadProgressEvent) => void,
): Promise<UploadResultEvent> {
  const channel = new Channel<UploadProgressEvent>((event) => {
    onEvent(event);
  });
  return invoke<UploadResultEvent>("start_file_upload", {
    request,
    onProgress: channel,
  });
}

async function defaultAskConflict(
  batchId: string,
  item: UploadConflictPromptItem,
): Promise<UploadConflictChoice> {
  const decisions = submitUploadConflictBatch(batchId, [item]);
  const decision = decisions.get(item.uploadId);
  if (!decision) return "skip";
  return decision;
}

function normalizeSize(size: number | string | undefined): number | undefined {
  if (typeof size === "number") {
    return Number.isFinite(size) ? size : undefined;
  }
  if (typeof size !== "string" || size.trim() === "") return undefined;
  const parsed = Number(size);
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface ConflictResolution {
  skipped: boolean;
  effectiveFileName: string;
  replaceFileId?: string | undefined;
}

async function resolveConflict(
  deps: Required<
    Pick<
      ExportUploadDeps,
      | "listChildren"
      | "getConflictMode"
      | "askConflict"
      | "newUploadId"
      | "newBatchId"
    >
  >,
  token: string,
  input: ExportUploadInput,
  fileName: string,
  uploadId: string,
): Promise<ConflictResolution> {
  let entries: UploadConflictEntry[];
  try {
    entries = await deps.listChildren(token, input.parentId);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Drive lookup failed";
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `conflict-lookup-failed: ${message}`,
    });
    throw new ExportFlowError("drive_lookup", message);
  }
  const conflict = findFileConflict(entries, fileName);
  if (!conflict) {
    return { skipped: false, effectiveFileName: fileName };
  }
  const mode = deps.getConflictMode();
  if (mode === "skip") {
    return { skipped: true, effectiveFileName: fileName };
  }
  if (mode === "replace") {
    return {
      skipped: false,
      effectiveFileName: fileName,
      replaceFileId: conflict.id,
    };
  }
  const existingNames = new Set(
    entries.filter((entry) => !isFolderEntry(entry)).map((entry) => entry.name),
  );
  if (mode === "keepBoth") {
    return {
      skipped: false,
      effectiveFileName: nextKeepBothFileName(fileName, existingNames),
    };
  }
  const item: UploadConflictPromptItem = {
    uploadId,
    fileName,
    existingName: conflict.name,
    existingId: conflict.id,
    existingSize: normalizeSize(conflict.size),
    identical: isIdenticalFile(conflict, {
      totalSize: input.artifact.sizeBytes,
      md5: input.artifact.md5,
    }),
  };
  const choice = await deps.askConflict(deps.newBatchId(), item);
  if (choice === "skip") {
    return { skipped: true, effectiveFileName: fileName };
  }
  if (choice === "replace") {
    return {
      skipped: false,
      effectiveFileName: fileName,
      replaceFileId: conflict.id,
    };
  }
  return {
    skipped: false,
    effectiveFileName: nextKeepBothFileName(fileName, existingNames),
  };
}

async function uploadWithResume(
  deps: Required<Pick<ExportUploadDeps, "getToken" | "upload" | "sleep">>,
  request: ExportUploadRequest,
): Promise<UploadResultEvent> {
  let token = request.token;
  let sessionUri: string | undefined = request.resumeSessionUri;
  let clientFileId: string | undefined = request.clientGeneratedId;
  let refreshed = false;
  let attempt = 0;
  for (;;) {
    const currentRequest: ExportUploadRequest = {
      ...request,
      token,
      ...(sessionUri ? { resumeSessionUri: sessionUri } : {}),
      ...(request.replaceFileId === undefined && clientFileId
        ? { clientGeneratedId: clientFileId }
        : {}),
    };
    try {
      return await deps.upload(currentRequest, (event) => {
        if (event.stage === "session") {
          sessionUri = event.sessionUri;
          if (request.replaceFileId === undefined && event.fileId) {
            clientFileId = event.fileId;
          }
        }
      });
    } catch (raw: unknown) {
      const error = toUploadJobError(raw);
      if (error.code === "auth" && !refreshed) {
        refreshed = true;
        const fresh = await deps.getToken(true);
        if (!fresh) {
          throw new ExportFlowError("auth", error.message);
        }
        token = fresh;
        continue;
      }
      if (
        RETRYABLE_UPLOAD_CODES.has(error.code) &&
        attempt + 1 < MAX_EXPORT_UPLOAD_ATTEMPTS
      ) {
        if (error.code === "session_expired") {
          sessionUri = undefined;
        }
        const delay = backoffDelay(
          attempt,
          error.retryAfterSecs !== undefined
            ? String(error.retryAfterSecs)
            : null,
        );
        attempt += 1;
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `upload-retry (${error.code}) attempt=${String(attempt)} delay=${String(delay)}ms`,
        });
        await deps.sleep(delay);
        continue;
      }
      throw new ExportFlowError(error.code, error.message);
    }
  }
}

export async function exportArtifactToDrive(
  input: ExportUploadInput,
  deps: ExportUploadDeps = {},
): Promise<ExportUploadOutcome> {
  const getToken = deps.getToken ?? ((force: boolean) => getValidToken(force));
  const listChildren = deps.listChildren ?? listDriveChildEntries;
  const getConflictMode = deps.getConflictMode ?? getUploadConflictMode;
  const askConflict = deps.askConflict ?? defaultAskConflict;
  const upload = deps.upload ?? defaultUpload;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const newUploadId = deps.newUploadId ?? (() => randomId("export-upload"));
  const newBatchId = deps.newBatchId ?? (() => randomId("export-conflict"));

  const token = await getToken(false);
  if (!token) {
    throw new ExportFlowError(
      "auth",
      "Sign in to Google Drive to export episodes",
    );
  }
  const fileName = sanitizeFileName(input.fileName);
  if (!fileName) {
    throw new ExportFlowError("invalid_name", "Export file name is empty");
  }
  const uploadId = newUploadId();
  const resolution = await resolveConflict(
    { listChildren, getConflictMode, askConflict, newUploadId, newBatchId },
    token,
    input,
    fileName,
    uploadId,
  );
  if (resolution.skipped) {
    return { status: "skipped", reason: "duplicate-name" };
  }
  const request: ExportUploadRequest = {
    uploadId,
    filePath: input.artifact.path,
    parentId: input.parentId,
    fileName,
    mimeType: exportMimeType(input.artifact.format),
    totalSize: input.artifact.sizeBytes,
    chunkSize: EXPORT_UPLOAD_CHUNK_SIZE,
    token,
    ...(resolution.replaceFileId
      ? { replaceFileId: resolution.replaceFileId }
      : {}),
    ...(resolution.effectiveFileName !== fileName
      ? { effectiveFileName: resolution.effectiveFileName }
      : {}),
  };
  const result = await uploadWithResume(
    {
      getToken: (force: boolean) => getToken(force),
      upload,
      sleep,
    },
    request,
  );
  const expectedMd5 = input.artifact.md5.toLowerCase();
  const confirmedMd5 = (result.md5Checksum ?? "").trim().toLowerCase();
  if (
    result.size !== input.artifact.sizeBytes ||
    confirmedMd5 !== expectedMd5
  ) {
    const detail = `expected size=${String(input.artifact.sizeBytes)} md5=${expectedMd5}, Drive reported size=${String(result.size)} md5=${confirmedMd5 || "missing"}`;
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `drive-confirm-mismatch: ${result.name}: ${detail}`,
    });
    throw new ExportFlowError(
      "drive_verification_failed",
      `Drive confirmation mismatch for ${result.name}: ${detail}`,
    );
  }
  return {
    status: "uploaded",
    fileId: result.fileId,
    name: result.name,
    sizeBytes: result.size,
    md5: confirmedMd5,
  };
}
