import { invoke } from "@tauri-apps/api/core";

import { captureError } from "./errorLog";
import { getValidToken } from "./tokenRefresh";
import type { UploadJob, UploadJobError } from "./uploadJobTypes";

// Per-job preflight for the upload queue (P4): the two things every upload
// needs BEFORE `start_file_upload` may run.
//
// 1. The fs scope. Tauri only lets the Rust side read paths the user picked, so
//    each source path is registered once per session. The promise itself is the
//    cache: two files with the same path share one call instead of racing two.
// 2. The access token. A missing/broken session must fail THAT job with `auth`
//    and leave the rest of the queue running, so the error value is returned
//    instead of thrown.
//
// Both are deliberately non-fatal: the start command re-checks the scope and
// the token server-side and reports a precise error, so a failure here is a
// warning, never a reason to stop the pool.

const LOG_SOURCE = "uploadPathGate";

/** Outcome of a token read: the scheduler folds `error` into the job. */
export type TokenOutcome =
  { ok: true; token: string } | { ok: false; error: UploadJobError };

/** filePath -> registration promise, one `register_upload_path` per path per
 *  session, shared by concurrent uploads of the same file. Resolves `true` when
 *  the scope was extended (or already was), `false` when it could not be. */
const pathGates = new Map<string, Promise<boolean>>();

/**
 * Extends the fs scope for a source path, once per path per session, and reports
 * whether it worked. The Rust `register_upload_path` canonicalises the path
 * first, so `false` is also the answer to "this file no longer exists / is not
 * accessible" — which is exactly what the restore path needs (P5b) before it
 * re-queues a persisted session.
 *
 * A failure is logged but NOT cached: the start command re-checks the scope
 * itself and reports a precise error, so blocking here would only hide it, while
 * a retry lets a transient scope problem recover.
 */
export async function registerUploadPath(filePath: string): Promise<boolean> {
  const cached = pathGates.get(filePath);
  if (cached) return cached;
  const gate = (async (): Promise<boolean> => {
    try {
      await invoke("register_upload_path", { path: filePath });
      return true;
    } catch (err: unknown) {
      pathGates.delete(filePath);
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `register-upload-path-failed:${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }
  })();
  pathGates.set(filePath, gate);
  return gate;
}

/** Pre-flight for one job: the outcome does not matter here, the start command
 *  re-checks the scope and reports the precise error. */
export async function ensurePathRegistered(job: UploadJob): Promise<void> {
  await registerUploadPath(job.filePath);
}

/** Token read that never throws: a missing or broken session fails THIS job
 *  with `auth` instead of killing the queue. */
export async function resolveToken(): Promise<TokenOutcome> {
  try {
    const token = await getValidToken(false);
    if (!token) {
      return {
        ok: false,
        error: { code: "auth", message: "auth: no valid access token" },
      };
    }
    return { ok: true, token };
  } catch (err: unknown) {
    return {
      ok: false,
      error: {
        code: "auth",
        message: `auth: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

/** Test hook: forgets the per-path registration cache. */
export function resetPathGatesForTests(): void {
  pathGates.clear();
}
