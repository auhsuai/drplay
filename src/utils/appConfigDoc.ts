/**
 * The ONE module allowed to write `drplay_config.json`.
 *
 * WHY this file exists: `saveAppConfig` replaces the WHOLE document in Drive's
 * `appDataFolder` (there is no field-level update and no conditional upsert).
 * Two independent features share that document — the root-folder list and the
 * skip segments — so any writer that PUTs its own object alone deletes the
 * other feature's data. Every write therefore goes through `updateAppConfig`,
 * which performs a read-merge-write: read what is there, let the caller patch
 * its OWN keys on top, write the merged result back.
 *
 * The document is round-tripped from what was read (never rebuilt from a
 * schema), so a key added by a future build survives an update made by this
 * one. That forward-compatibility is the whole point: an older install must be
 * able to write root folders without destroying fields it does not know.
 *
 * `updatedAt` is deliberately NOT stamped here. Each writer owns its own
 * timestamp (the root-folder layer reuses the commit marker of the local
 * commit; the segment layer stamps its own doc version), because
 * `rootReconciliation` compares the remote `updatedAt` against the local commit
 * marker to decide which side wins. A timestamp invented here would make that
 * comparison meaningless. EVERY writer must set `updatedAt`.
 *
 * Failures never throw out of an expected path (the same contract as
 * `getAppConfig`/`saveAppConfig`, which report instead of throwing) so a
 * background sync can never take down the UI thread it runs on.
 */

import { captureError } from "./errorLog";
import { getAppConfig, saveAppConfig } from "./driveApi";
import type { AppConfigFailureReason } from "./driveApi";

const SOURCE = "appConfigDoc";

/** Keys this app owns inside `drplay_config.json`. */
export interface AppConfigDoc {
  rootFolderId?: string | undefined;
  rootFolderName?: string | undefined;
  /** Owned by `rootFolders.ts` parsing. */
  rootFolders?: unknown;
  updatedAt?: number | undefined;
  /** Owned by `skipSegments/sync.ts`. */
  skipSegments?: unknown;
  /** Forward-compatible: keys written by other/older builds survive. */
  [key: string]: unknown;
}

export type MergeOutcome =
  | { ok: true; doc: AppConfigDoc }
  | { ok: false; reason: AppConfigFailureReason | "conflict" };

/**
 * FIFO mutex over the READ→WRITE pair.
 *
 * WHY not `withSaveConfigLock`: that lock is NOT reentrant — it awaits its own
 * gate when nested, which deadlocks — and `saveAppConfig` already acquires it
 * for the upload. Wrapping the read and then calling `saveAppConfig` inside it
 * would therefore hang the writer forever. Holding this lock across the
 * read+write pair and letting `saveAppConfig` keep its own lock around the
 * upload gives exactly one serialised critical section per config update.
 *
 * This mutex alone is sufficient because `updateAppConfig` is the only write
 * path (P3 rule: nothing outside this module may call `saveAppConfig`). A
 * caller that bypassed it could still interleave between our read and our
 * write — that is why the rule is enforced by review, not just by convention.
 */
let updateTail: Promise<unknown> = Promise.resolve();

async function withAppConfigDocLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = updateTail;
  updateTail = gate;
  // A rejected predecessor must not leave the lock stuck for everyone after it.
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Name + message only: never the document, a token or an id. */
function classifyError(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/** True for a plain (non-array, non-null) object — the only shape a doc can be. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read the document, apply `mutate` to a COPY, and write it back — all inside
 * one serialised critical section so two writers cannot interleave (writer A
 * reading, writer B reading, then A writing and B writing would lose A's key).
 *
 * A confirmed `missing` file means first run, so the mutation starts from an
 * empty document and the save creates the file. A `failed` read means the
 * remote state is UNKNOWN: writing then is exactly how one writer clobbers the
 * other's field, so the write is skipped and the failure is reported instead.
 *
 * @param token Drive access token.
 * @param mutate Patches the caller's own keys onto the current document. Must
 * be pure and must set `updatedAt` itself.
 * @param signal Optional AbortSignal forwarded to both Drive calls (the lock
 * itself is never aborted).
 * @returns `{ok:true, doc}` with the exact document that landed, or
 * `{ok:false, reason}` when the read failed, the mutation was malformed, or
 * the write did not land.
 */
export async function updateAppConfig(
  token: string,
  mutate: (current: AppConfigDoc) => AppConfigDoc,
  signal?: AbortSignal,
): Promise<MergeOutcome> {
  return withAppConfigDocLock(async (): Promise<MergeOutcome> => {
    const read = await getAppConfig(token, signal);
    if (read.status === "failed") {
      // Unknown remote state: never write on top of it.
      await captureError({
        level: "warn",
        source: SOURCE,
        message: `update-skipped-read-failed: ${read.reason}`,
      });
      return { ok: false, reason: read.reason };
    }

    // `missing` is a CONFIRMED absence (first run); anything else is unknown.
    const current: AppConfigDoc =
      read.status === "found" ? { ...read.config } : {};

    let mutated: unknown;
    try {
      mutated = mutate({ ...current });
    } catch (err: unknown) {
      await captureError({
        level: "error",
        source: SOURCE,
        message: `update-mutate-failed: ${classifyError(err)}`,
      });
      return { ok: false, reason: "malformed" };
    }
    // Checked as `unknown`, not as AppConfigDoc: a callback can violate its
    // declared type at runtime, and a non-object result would corrupt the
    // document for EVERY reader (including the other feature's keys).
    if (!isPlainRecord(mutated)) {
      await captureError({
        level: "error",
        source: SOURCE,
        message: "update-mutate-malformed: mutation did not return a document",
      });
      return { ok: false, reason: "malformed" };
    }
    // Narrow cast only after the shape check above proved it is a plain object.
    const next = mutated as AppConfigDoc;

    // `saveAppConfig` reports a failed upload as `false` and never throws; a
    // throw here means that contract itself broke, which is an unexpected
    // fault and is left to the caller's existing error path (it must not be
    // disguised as a plain "did not land").
    const saved = await saveAppConfig(token, next, signal);
    if (!saved) {
      await captureError({
        level: "warn",
        source: SOURCE,
        message:
          "update-write-not-landed: app config was not persisted to Drive",
      });
      return { ok: false, reason: "network" };
    }
    return { ok: true, doc: next };
  });
}
