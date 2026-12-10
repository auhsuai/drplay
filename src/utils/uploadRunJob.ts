import { Channel, invoke } from "@tauri-apps/api/core";

import {
  applyUploadProgress,
  failJob,
  markCancelled,
  markSucceeded,
} from "./uploadJobState";
import {
  buildUploadRequest,
  isJobCancelled,
  toUploadJobError,
  type UploadJob,
  type UploadProgressEvent,
  type UploadResultEvent,
} from "./uploadJobTypes";
import { ensurePathRegistered, resolveToken } from "./uploadPathGate";
import {
  effectiveChunkBytes,
  getUploadChunkMib,
  getUploadStreams,
} from "./uploadSettings";

// The body of ONE upload (P10), moved out of `uploadQueue.ts` verbatim so the
// queue keeps room for its public API inside the 350-line budget.
//
// Nothing about the flow changed: this is still the function the pool hands a
// slot to, it still never throws (every outcome is folded into the job), and it
// still consults `isJobCancelled` at each await boundary. It takes the job as an
// argument and owns no module state, which is exactly why it could leave.

/** Runs ONE upload to completion. Never throws: every outcome is folded into
 *  the job, so the pool can always move on. */
export async function runUploadJob(job: UploadJob): Promise<void> {
  try {
    await ensurePathRegistered(job);
    if (isJobCancelled(job)) return;

    const tokenOutcome = await resolveToken();
    if (isJobCancelled(job)) return;
    if (!tokenOutcome.ok) {
      failJob(job, tokenOutcome.error);
      return;
    }

    // One Channel per job: a stale event from a previous upload can never
    // update this one (same contract as the download hooks).
    const channel = new Channel<UploadProgressEvent>((event) => {
      applyUploadProgress(job, event);
    });

    // chunk x streams is the queue's RAM ceiling; effectiveChunkBytes lowers
    // the chunk when the user's combination would exceed it. A restored session
    // keeps the chunk size it was persisted with (0/undefined = decide now).
    const chunkSize =
      job.chunkSize && job.chunkSize > 0
        ? job.chunkSize
        : effectiveChunkBytes(getUploadStreams(), getUploadChunkMib());
    job.chunkSize = chunkSize;

    // Status is already "uploading": `pump` set it before handing the job
    // over, so a re-entrant pass can never pick the same file twice. The
    // invoke lasts for the whole transfer, not just the start.
    await invoke<UploadResultEvent>("start_file_upload", {
      request: buildUploadRequest(job, tokenOutcome.token, chunkSize),
      onProgress: channel,
    });

    if (isJobCancelled(job)) return;
    markSucceeded(job);
  } catch (err: unknown) {
    const error = toUploadJobError(err);
    if (isJobCancelled(job) || error.code === "cancelled") {
      // A cancelled upload is not a failure: the user asked for it, and the
      // Rust command reports the cancellation through this same error path.
      markCancelled(job);
      return;
    }
    failJob(job, error);
  }
}
