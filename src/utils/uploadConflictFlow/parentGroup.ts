import { captureError } from "../errorLog";
import { isFolderEntry } from "../uploadConflictRules";
import {
  listDriveChildEntries,
  type DriveLookupEntry,
} from "../uploadDriveLookup";
import { toUploadJobError } from "../uploadJobTypes";
import { resolveToken } from "../uploadPathGate";
import { handleSameBatchReplaceError } from "./actions";
import { completeGroupDetection, detectEntry } from "./askPrompt";
import {
  describeError,
  failEntriesWith,
  isEntryAlive,
  releaseAndFinish,
} from "./entryLifecycle";
import { LOG_SOURCE, type ParentGroup } from "./types";

export async function runParentGroup(group: ParentGroup): Promise<void> {
  try {
    const tokenOutcome = await resolveToken();
    if (!tokenOutcome.ok) {
      failEntriesWith(group, tokenOutcome.error);
      completeGroupDetection(group);
      return;
    }
    let entries: DriveLookupEntry[];
    try {
      entries = await listDriveChildEntries(tokenOutcome.token, group.parentId);
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `upload-conflict-lookup-failed:${group.parentId}:${describeError(err)}`,
      });
      failEntriesWith(group, toUploadJobError(err));
      completeGroupDetection(group);
      return;
    }
    group.driveEntries = entries;
    group.driveNames = new Set(
      entries.filter((item) => !isFolderEntry(item)).map((item) => item.name),
    );

    for (const entry of group.entries) {
      if (entry.finished) continue;
      if (!isEntryAlive(entry)) {
        releaseAndFinish(entry);
        continue;
      }
      try {
        detectEntry(entry, group);
      } catch (err: unknown) {
        handleSameBatchReplaceError(entry, err);
      }
    }
    completeGroupDetection(group);
  } catch (err: unknown) {
    void captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `upload-conflict-group-failed:${group.parentId}:${describeError(err)}`,
    });
    failEntriesWith(group, toUploadJobError(err));
    completeGroupDetection(group);
  }
}
