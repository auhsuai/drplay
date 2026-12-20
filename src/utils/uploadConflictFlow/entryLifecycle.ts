import { captureError } from "../errorLog";
import { isIdenticalFile, type UploadConflictEntry } from "../uploadConflictRules";
import { hashUploadFile } from "../uploadHash";
import { failJob } from "../uploadJobState";
import { isTerminalStatus, type UploadJob, type UploadJobError } from "../uploadJobTypes";
import { ensurePathRegistered } from "../uploadPathGate";
import {
  LOG_SOURCE,
  type BatchSession,
  type ParentGroup,
  type PreflightEntry,
} from "./types";

export const activeEntries = new Map<string, PreflightEntry>();
export const sessions = new Set<BatchSession>();

export function describeError(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

export function isEntryAlive(entry: PreflightEntry): boolean {
  return (
    !entry.withdrawn &&
    entry.host.isCurrent(entry.job) &&
    !isTerminalStatus(entry.job.status)
  );
}

export function finishEntry(entry: PreflightEntry): void {
  if (entry.finished) return;
  entry.finished = true;
  if (activeEntries.get(entry.job.id) === entry) {
    activeEntries.delete(entry.job.id);
  }
  const session = entry.session;
  session.unfinished -= 1;
  if (session.unfinished <= 0) sessions.delete(session);
}

export function releaseAndFinish(entry: PreflightEntry): void {
  entry.host.release(entry.job);
  finishEntry(entry);
}

export function logUnexpected(entry: PreflightEntry, err: unknown): void {
  void captureError({
    level: "error",
    source: LOG_SOURCE,
    message: `upload-conflict-preflight-failed:${entry.job.fileName}:${describeError(err)}`,
  });
}

export function failEntriesWith(group: ParentGroup, error: UploadJobError): void {
  for (const entry of group.entries) {
    if (entry.finished) continue;
    if (isEntryAlive(entry)) {
      failJob(entry.job, error);
    }
    releaseAndFinish(entry);
  }
}

export function collectExistingNames(group: ParentGroup): Set<string> {
  const names = new Set<string>(group.driveNames);
  for (const record of group.records) {
    names.add(record.originalName);
    if (record.effectiveName !== undefined) names.add(record.effectiveName);
  }
  return names;
}

export function normalizeSize(size: number | string | undefined): number | undefined {
  if (typeof size === "number") {
    return Number.isFinite(size) ? size : undefined;
  }
  if (typeof size !== "string" || size.trim() === "") return undefined;
  const parsed = Number(size);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function needsIdenticalHash(
  job: UploadJob,
  driveCandidate: UploadConflictEntry | null,
): boolean {
  if (driveCandidate === null) return false;
  const driveMd5 =
    typeof driveCandidate.md5Checksum === "string"
      ? driveCandidate.md5Checksum.trim()
      : "";
  if (driveMd5 === "") return false;
  const driveSize = normalizeSize(driveCandidate.size);
  return driveSize !== undefined && driveSize === job.totalSize;
}

export async function computeIdentical(
  job: UploadJob,
  driveCandidate: UploadConflictEntry | null,
): Promise<boolean> {
  if (!needsIdenticalHash(job, driveCandidate)) return false;
  if (driveCandidate === null) return false;
  try {
    await ensurePathRegistered(job);
    const localMd5 = await hashUploadFile(job.filePath);
    return isIdenticalFile(driveCandidate, {
      totalSize: job.totalSize,
      md5: localMd5,
    });
  } catch (err: unknown) {
    // Only a dialog label: never fail the upload because hashing failed.
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-conflict-hash-failed:${job.fileName}:${describeError(err)}`,
    });
    return false;
  }
}
