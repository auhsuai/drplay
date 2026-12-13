/**
 * "Is there anything on the cloud worth restoring?" — the read-only probe behind
 * the post-reinstall prompt (`ui/SyncRestorePrompt`).
 *
 * Why a probe instead of running a cycle to find out: a cycle WRITES. Asking
 * "does this account have data?" must not publish this fresh install's defaults
 * over documents the user cannot see yet, so the question is answered with three
 * plain GETs and nothing else.
 *
 * Why every document and not just `settings`: an account can hold history and
 * collections while the settings document is still missing (or was deleted), and
 * the prompt promises to restore all three.
 *
 * Nothing here throws: a signed-out session, an unconfigured Worker and a
 * network failure all resolve to `failure`, which the UI treats as "ask again
 * next launch". Failures are logged once, with the classified reason only —
 * never the token, the account or any document content.
 */

import { captureError } from "../errorLog";
import { getDoc, isSyncWorkerConfigured } from "./syncClient";
import type { SyncDocKind, SyncGetResult } from "./syncClient";

const SOURCE = "sync/restore";

/** Every document the Worker exposes: one GET each, in parallel. */
const DOC_KINDS: readonly SyncDocKind[] = [
  "settings",
  "history-watch",
  "history-collections",
];

export type RestoreProbe =
  /** At least one document exists; `latestUpdatedAt` is the newest usable stamp. */
  | { status: "found"; latestUpdatedAt: string | null }
  /** The account has no document at all: nothing to offer. */
  | { status: "empty" }
  /** Could not ask (no token, no Worker, network, auth, odd response). */
  | { status: "failure" };

/**
 * One log line per failed probe.
 *
 * Deliberately NOT called for "no token" / "Worker not configured": those are
 * normal states on a boot path (signed out, a build without sync), and a warn
 * per launch would bury the failures that are worth seeing.
 */
async function logProbeFailure(reason: string): Promise<void> {
  await captureError({
    level: "warn",
    source: SOURCE,
    message: `sync-restore-probe-failed: reason=${reason}`,
  });
}

/** `Date.parse` behind a finite check: a bad stamp must not win a comparison. */
function parseStamp(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Ask the cloud whether this account holds any synced document.
 *
 * No ETag is sent: a conditional GET would answer 304 with an empty body, and
 * the probe always needs the document's own `updatedAt`.
 */
export async function probeCloudForRestore(
  token: string | null,
): Promise<RestoreProbe> {
  if (typeof token !== "string" || token === "") return { status: "failure" };
  if (!isSyncWorkerConfigured()) return { status: "failure" };

  let results: SyncGetResult<Record<string, unknown>>[];
  try {
    results = await Promise.all(
      DOC_KINDS.map((kind) => getDoc<Record<string, unknown>>(kind, token)),
    );
  } catch (err: unknown) {
    // `getDoc` is documented never to reject; this is the belt-and-braces path
    // so one impossible bug cannot reject the caller's effect chain.
    await logProbeFailure(
      `rejected error=${err instanceof Error ? err.name : "unknown"}`,
    );
    return { status: "failure" };
  }

  // `missing` (404) is the only "no document" answer. Anything else that is not
  // `ok` is a failure: an `unchanged` (304) would mean a body we never sent a
  // condition for, i.e. a response we cannot read.
  const problem = results.find(
    (result) => result.status !== "ok" && result.status !== "missing",
  );
  if (problem !== undefined) {
    await logProbeFailure(
      problem.status === "failure" ? problem.reason : "unexpected-unchanged",
    );
    return { status: "failure" };
  }

  let found = false;
  let latestMs: number | null = null;
  let latestUpdatedAt: string | null = null;

  for (const result of results) {
    if (result.status !== "ok") continue;
    found = true;
    // The document is parsed only for its envelope stamp: an unchecked cast
    // proves nothing about what the Worker sent back.
    const document: unknown = result.data;
    if (typeof document !== "object" || document === null) continue;
    const stamp = (document as Record<string, unknown>)["updatedAt"];
    if (typeof stamp !== "string") continue;
    const ms = parseStamp(stamp);
    if (ms === null) continue;
    if (latestMs === null || ms > latestMs) {
      latestMs = ms;
      latestUpdatedAt = stamp;
    }
  }

  if (!found) return { status: "empty" };
  return { status: "found", latestUpdatedAt };
}
