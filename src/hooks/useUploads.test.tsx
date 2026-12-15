// @vitest-environment jsdom
// useUploads is the only React seam onto the upload queue.
//
// `getUploadJobs()` mints a NEW array (and new job objects) on every call, so a
// naive `useSyncExternalStore(subscribeUploads, getUploadJobs)` re-renders
// forever: React compares the snapshot by identity on every pass and logs
// "The result of getSnapshot should be cached to avoid an infinite loop".
// These tests pin that cache, the notify path and the one-shot restore.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UploadJob } from "../utils/uploadQueue";

const store = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  jobs: [] as unknown[],
  /** How many times the hook actually asked the queue for a snapshot. */
  getCalls: 0,
  restoreCalls: 0,
}));

vi.mock("../utils/uploadQueue", () => ({
  subscribeUploads: (listener: () => void) => {
    store.listeners.add(listener);
    return () => {
      store.listeners.delete(listener);
    };
  },
  // Deliberately allocates a new array AND new job objects, exactly like the
  // real queue: the hook must cache, not the store.
  getUploadJobs: () => {
    store.getCalls += 1;
    return store.jobs.map((job) => ({ ...(job as UploadJob) }));
  },
}));

vi.mock("../utils/uploadRestore", () => ({
  restorePendingUploads: () => {
    store.restoreCalls += 1;
    return Promise.resolve(0);
  },
}));

vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

import { resetUploadsForTests, useUploads } from "./useUploads";

function job(over: Partial<UploadJob>): UploadJob {
  return {
    id: "job-1",
    filePath: "C:\\music\\a.mp3",
    parentId: "FOLDER-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 1000,
    status: "uploading",
    uploaded: 250,
    total: 1000,
    batchId: "batch-1",
    relativePath: "a.mp3",
    ...over,
  };
}

beforeEach(() => {
  store.jobs = [];
  store.getCalls = 0;
  store.restoreCalls = 0;
  resetUploadsForTests();
});

afterEach(() => {
  cleanup();
  store.listeners.clear();
  vi.restoreAllMocks();
});

describe("useUploads", () => {
  it("caches the snapshot so getSnapshot cannot loop", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, rerender } = renderHook(() => useUploads());

    rerender();
    rerender();

    // One read for the first render, then the cache answers every later pass.
    expect(store.getCalls).toBe(1);
    expect(result.current.jobs).toEqual([]);
    const warnings = errorSpy.mock.calls.flat().join(" ");
    expect(warnings).not.toContain("getSnapshot");
    expect(warnings).not.toContain("infinite loop");
  });

  it("re-reads the queue when the store notifies", () => {
    const { result } = renderHook(() => useUploads());
    expect(result.current.jobs).toHaveLength(0);

    act(() => {
      store.jobs = [job({ id: "job-1" })];
      for (const listener of [...store.listeners]) listener();
    });

    expect(result.current.jobs).toHaveLength(1);
    expect(result.current.jobs[0]?.id).toBe("job-1");
  });

  it("re-reads the queue once per notify, not once per render", () => {
    const { result, rerender } = renderHook(() => useUploads());
    expect(store.getCalls).toBe(1);

    act(() => {
      for (const listener of [...store.listeners]) listener();
    });
    // The notify drops the cached array: exactly one new snapshot is built.
    expect(store.getCalls).toBe(2);

    rerender();
    rerender();
    expect(store.getCalls).toBe(2);
    expect(result.current.activeCount).toBe(0);
  });

  it("calls restorePendingUploads exactly once per app session", () => {
    const first = renderHook(() => useUploads());
    expect(store.restoreCalls).toBe(1);

    // A tab switch unmounts/remounts the host — the restore must not re-run.
    first.unmount();
    renderHook(() => useUploads());
    expect(store.restoreCalls).toBe(1);
  });

  it("reports the non-terminal count and the summed engine speed", () => {
    store.jobs = [
      job({
        id: "a",
        status: "uploading",
        speedBytesPerSec: 100,
        uploaded: 500,
      }),
      job({ id: "b", status: "paused", speedBytesPerSec: undefined }),
      job({ id: "c", status: "queued", uploaded: 0 }),
      job({
        id: "d",
        status: "succeeded",
        speedBytesPerSec: 50,
        uploaded: 1000,
      }),
      job({ id: "e", status: "failed", uploaded: 0 }),
      job({
        id: "f",
        status: "skipped",
        speedBytesPerSec: 999,
        uploaded: 0,
      }),
    ];

    const { result } = renderHook(() => useUploads());

    // queued + uploading + paused are still work in flight.
    expect(result.current.activeCount).toBe(3);
    // Terminal jobs never contribute, so a finished transfer cannot keep the
    // header's speed claim alive.
    expect(result.current.aggregateBytesPerSec).toBe(100);
  });

  it("reports zero speed when the engine has not measured one yet", () => {
    store.jobs = [job({ status: "uploading", speedBytesPerSec: undefined })];
    const { result } = renderHook(() => useUploads());
    expect(result.current.aggregateBytesPerSec).toBe(0);
  });
});
