import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyChoiceToAllRemaining,
  dismissActiveBatch,
  getPendingConflictCount,
  getUploadConflictSnapshot,
  resetUploadConflictCoordinatorForTests,
  resolveUploadConflict,
  submitUploadConflictBatch,
  subscribeUploadConflictPrompts,
  withdrawUploadConflicts,
  type UploadConflictPromptItem,
} from "./uploadConflictCoordinator";

vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

function item(
  uploadId: string,
  existingName = "a.txt",
): UploadConflictPromptItem {
  return {
    uploadId,
    fileName: existingName,
    existingName,
    existingId: `drive-${uploadId}`,
    existingSize: 2048,
    identical: false,
  };
}

beforeEach(() => {
  resetUploadConflictCoordinatorForTests();
});

afterEach(() => {
  resetUploadConflictCoordinatorForTests();
  vi.restoreAllMocks();
});

describe("uploadConflictCoordinator — batch queue and per-item resolution", () => {
  it("submits one active batch, keeps snapshot identity stable, and resolves items in order", async () => {
    const resolved = submitUploadConflictBatch("batch-1", [
      item("u1"),
      item("u2"),
    ]);
    expect([...resolved.keys()]).toEqual(["u1", "u2"]);

    const p1 = resolved.get("u1");
    const p2 = resolved.get("u2");
    if (!p1 || !p2) throw new Error("missing promises");

    const snapA = getUploadConflictSnapshot();
    const snapB = getUploadConflictSnapshot();
    expect(snapA).toBe(snapB);
    expect(snapA.activeBatch?.batchId).toBe("batch-1");
    expect(snapA.activeBatch?.items.map((it) => it.uploadId)).toEqual([
      "u1",
      "u2",
    ]);
    expect(snapA.activeBatch?.currentUploadId).toBe("u1");
    expect(snapA.activeBatch?.remaining.map((it) => it.uploadId)).toEqual([
      "u1",
      "u2",
    ]);
    expect(snapA.pendingCount).toBe(2);
    expect(snapA.queuedBatchCount).toBe(0);
    expect(getPendingConflictCount()).toBe(2);

    const listener = vi.fn();
    const unsubscribe = subscribeUploadConflictPrompts(listener);

    expect(resolveUploadConflict("u1", "skip")).toBe(true);
    await expect(p1).resolves.toBe("skip");
    const snapC = getUploadConflictSnapshot();
    expect(snapC).not.toBe(snapA);
    expect(snapC.activeBatch?.resolved).toEqual({ u1: "skip" });
    expect(snapC.activeBatch?.currentUploadId).toBe("u2");
    expect(snapC.activeBatch?.remaining.map((it) => it.uploadId)).toEqual([
      "u2",
    ]);
    expect(snapC.pendingCount).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    // Resolving the same item twice is a no-op.
    expect(resolveUploadConflict("u1", "replace")).toBe(false);

    expect(resolveUploadConflict("u2", "keepBoth")).toBe(true);
    await expect(p2).resolves.toBe("keepBoth");
    const snapD = getUploadConflictSnapshot();
    expect(snapD.activeBatch).toBeNull();
    expect(snapD.pendingCount).toBe(0);
    expect(getPendingConflictCount()).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(resolveUploadConflict("missing", "skip")).toBe(false);
    unsubscribe();
  });

  it("apply-to-all resolves every still-pending item with the chosen action", async () => {
    const resolved = submitUploadConflictBatch("batch-1", [
      item("u1"),
      item("u2"),
      item("u3"),
    ]);
    expect(resolveUploadConflict("u1", "replace")).toBe(true);
    expect(applyChoiceToAllRemaining("keepBoth")).toBe(true);
    await expect(resolved.get("u1")).resolves.toBe("replace");
    await expect(resolved.get("u2")).resolves.toBe("keepBoth");
    await expect(resolved.get("u3")).resolves.toBe("keepBoth");
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
    expect(applyChoiceToAllRemaining("skip")).toBe(false);
  });

  it("dismiss skips every remaining item of the active batch (Esc semantics)", async () => {
    const resolved = submitUploadConflictBatch("batch-1", [
      item("u1"),
      item("u2"),
    ]);
    expect(dismissActiveBatch()).toBe(true);
    await expect(resolved.get("u1")).resolves.toBe("skip");
    await expect(resolved.get("u2")).resolves.toBe("skip");
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
    expect(dismissActiveBatch()).toBe(false);
  });

  it("queues multiple batches sequentially and activates the next once the active finishes", async () => {
    const first = submitUploadConflictBatch("batch-1", [item("a1")]);
    const second = submitUploadConflictBatch("batch-2", [
      item("b1"),
      item("b2"),
    ]);

    let snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.batchId).toBe("batch-1");
    expect(snap.queuedBatchCount).toBe(1);
    expect(snap.pendingCount).toBe(3);

    expect(resolveUploadConflict("b1", "skip")).toBe(false);
    expect(resolveUploadConflict("a1", "replace")).toBe(true);
    await expect(first.get("a1")).resolves.toBe("replace");

    snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.batchId).toBe("batch-2");
    expect(snap.queuedBatchCount).toBe(0);
    expect(snap.activeBatch?.currentUploadId).toBe("b1");
    expect(snap.pendingCount).toBe(2);

    expect(applyChoiceToAllRemaining("skip")).toBe(true);
    await expect(second.get("b1")).resolves.toBe("skip");
    await expect(second.get("b2")).resolves.toBe("skip");
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
  });
});

describe("uploadConflictCoordinator — withdraw and reset", () => {
  it("withdraw removes items, resolves them as skip, and advances empty batches", async () => {
    const first = submitUploadConflictBatch("batch-1", [
      item("a1"),
      item("a2"),
    ]);
    const second = submitUploadConflictBatch("batch-2", [item("b1")]);

    expect(withdrawUploadConflicts(["a1", "unknown"])).toBe(1);
    await expect(first.get("a1")).resolves.toBe("skip");
    let snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.currentUploadId).toBe("a2");
    expect(snap.activeBatch?.remaining.map((it) => it.uploadId)).toEqual([
      "a2",
    ]);

    expect(withdrawUploadConflicts(["a2"])).toBe(1);
    await expect(first.get("a2")).resolves.toBe("skip");
    snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.batchId).toBe("batch-2");

    expect(withdrawUploadConflicts(["b1"])).toBe(1);
    await expect(second.get("b1")).resolves.toBe("skip");
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
    expect(getPendingConflictCount()).toBe(0);
  });

  it("reset resolves every pending promise with skip and clears batch state", async () => {
    const first = submitUploadConflictBatch("batch-1", [item("a1")]);
    const second = submitUploadConflictBatch("batch-2", [item("b1")]);
    const listener = vi.fn();
    subscribeUploadConflictPrompts(listener);

    resetUploadConflictCoordinatorForTests();

    await expect(first.get("a1")).resolves.toBe("skip");
    await expect(second.get("b1")).resolves.toBe("skip");
    const snap = getUploadConflictSnapshot();
    expect(snap.activeBatch).toBeNull();
    expect(snap.queuedBatchCount).toBe(0);
    expect(snap.pendingCount).toBe(0);
    expect(getPendingConflictCount()).toBe(0);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
