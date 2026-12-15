import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";

// Slice 2: single TS entry point for the local MD5 of an upload source file.
// The Rust command reuses the download verification hasher (one implementation,
// one chunked reader); this wrapper only normalizes the digest and turns any
// rejection into an error with context instead of swallowing it.

const LOG_SOURCE = "uploadHash";

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

/** Lowercase hex MD5 of `filePath`, or a contextual error on failure. */
export async function hashUploadFile(filePath: string): Promise<string> {
  let digest: unknown;
  try {
    digest = await invoke<unknown>("hash_upload_file", { path: filePath });
  } catch (err: unknown) {
    const detail = describe(err);
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `hash-upload-file-failed:${detail}`,
    });
    throw new Error(`hash_upload_file failed: ${detail}`);
  }
  if (typeof digest !== "string" || digest.trim().length === 0) {
    const detail = "command returned no digest";
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `hash-upload-file-invalid:${detail}`,
    });
    throw new Error(`hash_upload_file failed: ${detail}`);
  }
  return digest.trim().toLowerCase();
}
