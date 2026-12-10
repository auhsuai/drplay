import { invoke } from "@tauri-apps/api/core";

import { captureError } from "./errorLog";
import type { UploadTree } from "./uploadFolderPlan";
import { registerUploadPath } from "./uploadPathGate";

// The two IPC seams a folder upload needs, plus the mapping back to disk (P12c1).
//
// Split out of `uploadFolderBatch.ts` for the 350-line budget (same reason
// `uploadJobConstants.ts` exists), and it happens to be the right seam anyway:
// everything here speaks to Rust. The orchestration decides WHAT to do and in
// which order; this module owns the wire shape and the paths:
//
// 1. Scope. `register_upload_path` must be called for the picked root before
//    anything reads it - and `registerUploadPath` (the same gate the per-file
//    uploads use) already caches it per path and canonicalises first, so a
//    folder that no longer exists is rejected there instead of half-walking it.
// 2. Scan. `scan_upload_tree` returns the tree in ONE call. It is `unknown` from
//    the IPC boundary: an older/newer build must not crash the UI, so the shape
//    is checked here and a bad answer is a refusal, not a TypeError.
// 3. Back to disk. The scan reports `/`-separated RELATIVE paths on every OS;
//    the engine needs absolute ones in the OS's own form, so `joinDiskPath` is
//    the inverse of what the scan normalised.
//
// Nothing here throws: the caller decides which error code a failure becomes.

const LOG_SOURCE = "uploadFolderScan";

/** `file_upload::commands::scan_upload_tree` (P12a). */
export const SCAN_TREE_COMMAND = "scan_upload_tree";

/** The scan's answer, or "could not read it" (already logged). */
export type FolderScanResult =
  { ok: true; tree: UploadTree } | { ok: false; read: boolean };

/**
 * Absolute source path of a file of the batch: the picked root plus the
 * `/`-separated relative path the scan reported, joined with the separator the
 * ROOT uses (`\` on Windows, `/` elsewhere). Hardcoding `/` would hand Rust a
 * path Windows cannot open.
 */
export function joinDiskPath(basePath: string, relativePath: string): string {
  const trimmed = basePath.replace(/[\\/]+$/, "");
  // A root with no separator at all is not a path we can classify; `/` is the
  // safer default (Windows accepts it and normalises it).
  const separator = trimmed.includes("\\") ? "\\" : "/";
  return `${trimmed}${separator}${relativePath.split("/").join(separator)}`;
}

/** True for the wire shape `scan_upload_tree` promises (validated, not trusted). */
export function isUploadTree(value: unknown): value is UploadTree {
  if (typeof value !== "object" || value === null) return false;
  const record = value as {
    dirs?: unknown;
    files?: unknown;
    truncated?: unknown;
    skipped?: unknown;
  };
  if (!Array.isArray(record.dirs) || !Array.isArray(record.files)) return false;
  if (!record.dirs.every((dir) => typeof dir === "string")) return false;
  return record.files.every((file: unknown) => {
    if (typeof file !== "object" || file === null) return false;
    const entry = file as { relativePath?: unknown; size?: unknown };
    return (
      typeof entry.relativePath === "string" &&
      typeof entry.size === "number" &&
      Number.isFinite(entry.size)
    );
  });
}

/**
 * Extends the fs scope for the folder and scans it.
 *
 * `read: false` means the path could not be registered or the scan rejected
 * (nothing was walked); `read: true` means it answered with something that is
 * not an `UploadTree`. Both are "cannot use this folder"; the caller turns them
 * into the same user-facing message, and the log keeps them apart.
 */
export async function scanFolderTree(
  folderPath: string,
  folderName: string,
): Promise<FolderScanResult> {
  const inScope = await registerUploadPath(folderPath);
  if (!inScope) {
    return { ok: false, read: false };
  }

  let raw: unknown;
  try {
    raw = await invoke<unknown>(SCAN_TREE_COMMAND, { path: folderPath });
  } catch (err: unknown) {
    void captureError({
      level: "error",
      source: LOG_SOURCE,
      // Name only: the user's absolute disk path is not log material.
      message: `upload-folder-scan-failed:${folderName}:${describeError(err)}`,
    });
    return { ok: false, read: false };
  }
  if (!isUploadTree(raw)) {
    void captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `upload-folder-scan-malformed:${folderName}`,
    });
    return { ok: false, read: true };
  }
  return { ok: true, tree: raw };
}

/** Error NAME only: a rejection can echo a path, never a token. */
export function describeError(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}
