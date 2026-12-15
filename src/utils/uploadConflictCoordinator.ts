import { captureError } from "./errorLog";

// Upload duplicate-name conflict coordinator (Slice 4b).
//
// The queue preflight detects conflicts; this module is the ONLY place that
// asks the user what to do with them (Slice 5 renders the dialog from the
// snapshot below). It knows nothing about Drive or the queue: a batch submits
// its prompt items once, receives one promise per upload id, and the UI resolves
// them item-by-item, apply-to-all, or dismiss (Esc = skip all remaining).
//
// - Batches are sequential: while one batch is active a newly submitted batch
//   waits in FIFO order, so two picks never fight over one dialog.
// - Every promise resolves with an UploadConflictChoice (never rejects, never
//   hangs): withdraw/reset resolve outstanding items with "skip" so awaiting
//   queue preflights can always finish safely.
// - The snapshot is cached and only rebuilt on mutation, which is what
//   `useSyncExternalStore` needs (stable identity between notifications).

export type UploadConflictChoice = "skip" | "replace" | "keepBoth";

const CHOICES: ReadonlySet<string> = new Set(["skip", "replace", "keepBoth"]);

/** One conflict row shown in the dialog. */
export interface UploadConflictPromptItem {
  uploadId: string;
  fileName: string;
  existingName: string;
  existingId?: string | undefined;
  existingSize?: number | undefined;
  identical: boolean;
}

export interface UploadConflictBatchSnapshot {
  batchId: string;
  /** Every item of the batch, in queue order. */
  items: readonly UploadConflictPromptItem[];
  /** Choices already made in this batch (by upload id). */
  resolved: Readonly<Record<string, UploadConflictChoice>>;
  /** First item still waiting for an answer, or null. */
  currentUploadId: string | null;
  /** Items still waiting for an answer, in order. */
  remaining: readonly UploadConflictPromptItem[];
  pendingCount: number;
}

export interface UploadConflictCoordinatorSnapshot {
  activeBatch: UploadConflictBatchSnapshot | null;
  queuedBatchCount: number;
  /** Unresolved conflicts across the active batch and every queued batch. */
  pendingCount: number;
}

type Listener = () => void;

interface PendingItem {
  item: UploadConflictPromptItem;
  resolved: boolean;
  resolve: (choice: UploadConflictChoice) => void;
}

interface InternalBatch {
  batchId: string;
  items: PendingItem[];
  resolvedChoices: Record<string, UploadConflictChoice>;
}

let active: InternalBatch | null = null;
const waiting: InternalBatch[] = [];
const listeners = new Set<Listener>();
let cachedSnapshot: UploadConflictCoordinatorSnapshot | null = null;

const LOG_SOURCE = "uploadConflictCoordinator";

function isChoice(value: string): value is UploadConflictChoice {
  return CHOICES.has(value);
}

function unresolvedOf(batch: InternalBatch): PendingItem[] {
  return batch.items.filter((pending) => !pending.resolved);
}

function pendingInBatch(batch: InternalBatch): number {
  return unresolvedOf(batch).length;
}

function invalidate(): void {
  cachedSnapshot = null;
}

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `conflict-listener-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
      });
    }
  }
}

function notifyChanged(): void {
  invalidate();
  emit();
}

function finishActiveBatch(): void {
  active = null;
  while (waiting.length > 0) {
    const next = waiting.shift();
    if (next === undefined) break;
    if (pendingInBatch(next) === 0) continue;
    active = next;
    return;
  }
}

function pruneWaitingBatches(): void {
  for (let index = waiting.length - 1; index >= 0; index -= 1) {
    const batch = waiting[index];
    if (batch !== undefined && pendingInBatch(batch) === 0) {
      waiting.splice(index, 1);
    }
  }
}

function settleItem(pending: PendingItem, choice: UploadConflictChoice): void {
  pending.resolved = true;
  pending.resolve(choice);
}

function buildActiveSnapshot(
  batch: InternalBatch,
): UploadConflictBatchSnapshot {
  const remaining = unresolvedOf(batch).map((pending) => pending.item);
  return {
    batchId: batch.batchId,
    items: batch.items.map((pending) => pending.item),
    resolved: { ...batch.resolvedChoices },
    currentUploadId: remaining[0]?.uploadId ?? null,
    remaining,
    pendingCount: remaining.length,
  };
}

/** Stable snapshot for `useSyncExternalStore` (new identity only on change). */
export function getUploadConflictSnapshot(): UploadConflictCoordinatorSnapshot {
  if (cachedSnapshot === null) {
    const activePending = active === null ? 0 : pendingInBatch(active);
    let queuedPending = 0;
    for (const batch of waiting) queuedPending += pendingInBatch(batch);
    cachedSnapshot = {
      activeBatch: active === null ? null : buildActiveSnapshot(active),
      queuedBatchCount: waiting.length,
      pendingCount: activePending + queuedPending,
    };
  }
  return cachedSnapshot;
}

export function subscribeUploadConflictPrompts(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPendingConflictCount(): number {
  return getUploadConflictSnapshot().pendingCount;
}

/**
 * Submits one batch's conflicts and returns the decision promise per upload
 * id. The first batch becomes active immediately; later batches wait in FIFO
 * order until the active one is fully resolved/withdrawn.
 */
export function submitUploadConflictBatch(
  batchId: string,
  items: readonly UploadConflictPromptItem[],
): Map<string, Promise<UploadConflictChoice>> {
  const decisions = new Map<string, Promise<UploadConflictChoice>>();
  if (items.length === 0) return decisions;

  const pendingItems: PendingItem[] = items.map((item) => {
    let resolveFn!: (choice: UploadConflictChoice) => void;
    const promise = new Promise<UploadConflictChoice>((resolve) => {
      resolveFn = resolve;
    });
    decisions.set(item.uploadId, promise);
    return {
      item: { ...item },
      resolved: false,
      resolve: resolveFn,
    };
  });

  const batch: InternalBatch = {
    batchId,
    items: pendingItems,
    resolvedChoices: {},
  };
  if (active === null) {
    active = batch;
  } else {
    waiting.push(batch);
  }
  notifyChanged();
  return decisions;
}

/** Resolves one pending item of the active batch. */
export function resolveUploadConflict(
  uploadId: string,
  choice: UploadConflictChoice,
): boolean {
  if (active === null || !isChoice(choice)) return false;
  const pending = active.items.find(
    (candidate) => !candidate.resolved && candidate.item.uploadId === uploadId,
  );
  if (pending === undefined) return false;

  active.resolvedChoices[uploadId] = choice;
  settleItem(pending, choice);
  if (pendingInBatch(active) === 0) finishActiveBatch();
  notifyChanged();
  return true;
}

/** Applies one choice to every still-pending item of the active batch. */
export function applyChoiceToAllRemaining(
  choice: UploadConflictChoice,
): boolean {
  if (active === null || !isChoice(choice)) return false;
  const pending = unresolvedOf(active);
  if (pending.length === 0) return false;

  for (const item of pending) {
    active.resolvedChoices[item.item.uploadId] = choice;
    settleItem(item, choice);
  }
  finishActiveBatch();
  notifyChanged();
  return true;
}

/** Dismiss / Esc: skips every conflict still pending in the active batch. */
export function dismissActiveBatch(): boolean {
  return applyChoiceToAllRemaining("skip");
}

/**
 * Drops specific upload ids from every batch (cancelled/cleared jobs) and
 * resolves their promises with "skip", so no awaiting preflight hangs.
 */
export function withdrawUploadConflicts(uploadIds: Iterable<string>): number {
  const ids = new Set(uploadIds);
  if (ids.size === 0) return 0;

  let removed = 0;
  const removeFrom = (batch: InternalBatch): void => {
    for (const pending of batch.items) {
      if (pending.resolved) continue;
      const uploadId = pending.item.uploadId;
      if (!ids.has(uploadId)) continue;
      batch.resolvedChoices[uploadId] = "skip";
      settleItem(pending, "skip");
      removed += 1;
    }
  };

  if (active !== null) removeFrom(active);
  for (const batch of waiting) removeFrom(batch);
  if (removed === 0) return 0;

  if (active !== null && pendingInBatch(active) === 0) finishActiveBatch();
  pruneWaitingBatches();
  notifyChanged();
  return removed;
}

/**
 * Logout/test reset: resolves every outstanding prompt with "skip" (never
 * leaves a dangling promise), clears both active and waiting batches, and
 * notifies subscribers once before dropping them.
 */
export function resetUploadConflictCoordinatorForTests(): void {
  const batches: InternalBatch[] = [];
  if (active !== null) batches.push(active);
  batches.push(...waiting);
  for (const batch of batches) {
    for (const pending of batch.items) {
      if (pending.resolved) continue;
      batch.resolvedChoices[pending.item.uploadId] = "skip";
      settleItem(pending, "skip");
    }
  }
  active = null;
  waiting.length = 0;
  invalidate();
  emit();
  listeners.clear();
}
