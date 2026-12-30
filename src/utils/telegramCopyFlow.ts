import { captureError } from "./errorLog";
import {
  nextKeepBothFileName,
  type UploadConflictEntry,
} from "./uploadConflictRules";
import {
  submitUploadConflictBatch,
  withdrawUploadConflicts,
  type UploadConflictChoice,
} from "./uploadConflictCoordinator";
import {
  inspectTelegramCopy,
  telegramCopyErrorToJobError,
  type TelegramCopyConflictInfo,
} from "./telegramCopy";
import { failJob, markSkipped } from "./uploadJobState";
import { notifyUploadsNow, subscribeUploads } from "./uploadEvents";
import { isTerminalStatus, type UploadJob } from "./uploadJobTypes";
import { resolveToken } from "./uploadPathGate";
import { getUploadConflictMode } from "./uploadSettings";

// Duplicate-name preflight for Telegram -> Google copy jobs. Reuses the same
// upload conflict coordinator/dialog and keep-both naming rules; the backend
// inspect command supplies the existing Drive candidate + `identical` label.

const LOG_SOURCE = "telegramCopyFlow";

export interface TelegramCopyPreflightHost {
  release(job: UploadJob): void;
  isCurrent(job: UploadJob): boolean;
}

type PreflightKind = "skip" | "ready" | "lookup";

interface CopyEntry {
  job: UploadJob;
  host: TelegramCopyPreflightHost;
  session: CopySession;
  withdrawn: boolean;
}

interface CopySession {
  batchId: string;
  aborted: boolean;
}

const activeEntries = new Map<string, CopyEntry>();
const sessions = new Set<CopySession>();

export function classifyTelegramCopyPreflight(job: UploadJob): PreflightKind {
  if (isTerminalStatus(job.status)) return "ready";
  if (job.resumeSessionUri !== undefined && job.resumeSessionUri.length > 0) {
    return "ready";
  }
  if (job.conflictAction === "skip") return "skip";
  if (
    job.conflictAction !== undefined ||
    job.replaceFileId !== undefined ||
    job.effectiveFileName !== undefined
  ) {
    return "ready";
  }
  return "lookup";
}

function isCurrentJob(
  host: TelegramCopyPreflightHost,
  job: UploadJob,
): boolean {
  return host.isCurrent(job);
}

function isSessionAborted(session: CopySession): boolean {
  return session.aborted;
}

function isAlive(entry: CopyEntry): boolean {
  return (
    !entry.withdrawn &&
    !entry.session.aborted &&
    entry.host.isCurrent(entry.job) &&
    !isTerminalStatus(entry.job.status)
  );
}

function cleanupEntry(entry: CopyEntry): void {
  if (activeEntries.get(entry.job.id) === entry) {
    activeEntries.delete(entry.job.id);
  }
}

function applySkip(entry: CopyEntry): void {
  const { job } = entry;
  if (isAlive(entry)) {
    if (job.status === "paused") {
      job.conflictAction = "skip";
      notifyUploadsNow();
    } else {
      markSkipped(job);
    }
  }
}

function applyReplace(entry: CopyEntry, fileId: string): void {
  const { job } = entry;
  if (!isAlive(entry)) return;
  job.conflictAction = "replace";
  job.replaceFileId = fileId;
  job.effectiveFileName = undefined;
  notifyUploadsNow();
}

function applyKeepBoth(entry: CopyEntry, info: TelegramCopyConflictInfo): void {
  const { job } = entry;
  if (!isAlive(entry)) return;
  const existing: UploadConflictEntry | null =
    info.conflict !== null
      ? {
          id: info.conflict.fileId,
          name: info.conflict.name,
          mimeType: info.conflict.mimeType,
        }
      : null;
  const fallbackName = nextKeepBothFileName(
    job.fileName,
    new Set(existing !== null ? [existing.name] : []),
  );
  job.conflictAction = "keepBoth";
  job.effectiveFileName = info.keepBothName.trim() || fallbackName;
  notifyUploadsNow();
}

function applyChoice(
  entry: CopyEntry,
  choice: UploadConflictChoice,
  info: TelegramCopyConflictInfo,
): void {
  if (choice === "skip") {
    applySkip(entry);
    return;
  }
  if (choice === "replace") {
    const fileId = info.conflict?.fileId;
    if (fileId !== undefined && fileId !== "") {
      applyReplace(entry, fileId);
    } else {
      applySkip(entry);
    }
    return;
  }
  applyKeepBoth(entry, info);
}

function waitForTerminal(
  previous: UploadJob,
  current: UploadJob,
  host: TelegramCopyPreflightHost,
  session: CopySession,
): Promise<void> {
  if (isTerminalStatus(previous.status)) return Promise.resolve();
  if (session.aborted || !host.isCurrent(current)) return Promise.resolve();
  if (isTerminalStatus(current.status)) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (
        session.aborted ||
        isTerminalStatus(previous.status) ||
        isTerminalStatus(current.status) ||
        !host.isCurrent(current)
      ) {
        unsubscribe();
        resolve();
      }
    };
    const unsubscribe = subscribeUploads(check);
  });
}

async function inspectOne(entry: CopyEntry): Promise<void> {
  const { job, host, session } = entry;
  const tokenOutcome = await resolveToken();
  if (!isAlive(entry)) {
    host.release(job);
    return;
  }
  if (!tokenOutcome.ok) {
    failJob(job, tokenOutcome.error);
    host.release(job);
    return;
  }
  if (job.copy === undefined) {
    failJob(job, { code: "server", message: "missing copy job metadata" });
    host.release(job);
    return;
  }
  let info: TelegramCopyConflictInfo;
  try {
    info = await inspectTelegramCopy({
      peerId: job.copy.peerId,
      messageId: job.copy.messageId,
      ...(job.copy.manifest === true
        ? { manifestMessageId: job.copy.messageId }
        : {}),
      parentId: job.parentId,
      token: tokenOutcome.token,
    });
  } catch (err: unknown) {
    if (isAlive(entry)) failJob(job, telegramCopyErrorToJobError(err));
    host.release(job);
    return;
  }
  if (!isAlive(entry)) {
    host.release(job);
    return;
  }
  if (info.fileName.trim() !== "") job.fileName = info.fileName;
  if (info.mimeType !== "") job.mimeType = info.mimeType;
  if (info.size > 0) {
    job.totalSize = info.size;
    job.total = info.size;
  }
  if (info.conflict === null) {
    notifyUploadsNow();
    host.release(job);
    return;
  }
  const mode = getUploadConflictMode();
  if (mode === "skip") {
    applySkip(entry);
    host.release(job);
    return;
  }
  if (mode === "replace") {
    applyReplace(entry, info.conflict.fileId);
    host.release(job);
    return;
  }
  if (mode === "keepBoth") {
    applyKeepBoth(entry, info);
    host.release(job);
    return;
  }
  // Ask mode: submit one conflict prompt through the shared coordinator/dialog.
  const decisions = submitUploadConflictBatch(session.batchId, [
    {
      uploadId: job.id,
      fileName: info.fileName || job.fileName,
      existingName: info.conflict.name,
      existingId: info.conflict.fileId,
      existingSize:
        info.conflict.size !== null ? info.conflict.size : undefined,
      identical: info.conflict.identical,
    },
  ]);
  const decision = decisions.get(job.id);
  if (decision === undefined) {
    applySkip(entry);
    host.release(job);
    return;
  }
  let choice: UploadConflictChoice;
  try {
    choice = await decision;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `conflict-decision-failed:${
        err instanceof Error ? err.name : "unknown"
      }`,
    });
    choice = "skip";
  }
  applyChoice(entry, choice, info);
  host.release(job);
}

async function processChain(
  chain: UploadJob[],
  host: TelegramCopyPreflightHost,
  session: CopySession,
): Promise<void> {
  for (let index = 0; index < chain.length; index += 1) {
    const job = chain[index];
    if (job === undefined) continue;
    if (session.aborted) return;
    if (!host.isCurrent(job)) return;
    const previous = index > 0 ? chain[index - 1] : undefined;
    if (previous !== undefined) {
      await waitForTerminal(previous, job, host, session);
    }
    if (isSessionAborted(session) || !isCurrentJob(host, job)) return;
    if (isTerminalStatus(job.status)) {
      host.release(job);
      continue;
    }
    const entry: CopyEntry = { job, host, session, withdrawn: false };
    activeEntries.set(job.id, entry);
    try {
      await inspectOne(entry);
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: LOG_SOURCE,
        message: `copy-preflight-failed:${
          err instanceof Error ? err.name : "unknown"
        }`,
      });
      if (isAlive(entry)) {
        failJob(job, telegramCopyErrorToJobError(err));
      }
      host.release(job);
    } finally {
      cleanupEntry(entry);
    }
  }
}

export function startTelegramCopyPreflight(
  jobs: UploadJob[],
  host: TelegramCopyPreflightHost,
): void {
  if (jobs.length === 0) return;
  const session: CopySession = {
    batchId: jobs[0]?.batchId ?? "",
    aborted: false,
  };
  sessions.add(session);
  const chains = new Map<string, UploadJob[]>();
  for (const job of jobs) {
    const key = `${job.parentId}\u0000${job.fileName}`;
    const chain = chains.get(key);
    if (chain === undefined) chains.set(key, [job]);
    else chain.push(job);
  }
  let remainingChains = chains.size;
  for (const chain of chains.values()) {
    void processChain(chain, host, session).finally(() => {
      remainingChains -= 1;
      if (remainingChains === 0 && !session.aborted) {
        sessions.delete(session);
      }
    });
  }
}

export function cancelTelegramCopyPreflight(copyId: string): void {
  const entry = activeEntries.get(copyId);
  if (entry === undefined) return;
  entry.withdrawn = true;
  withdrawUploadConflicts([copyId]);
}

export function resetTelegramCopyFlowForTests(): void {
  for (const session of sessions) session.aborted = true;
  for (const entry of activeEntries.values()) entry.withdrawn = true;
  activeEntries.clear();
  sessions.clear();
}
