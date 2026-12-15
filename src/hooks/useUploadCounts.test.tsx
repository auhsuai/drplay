// @vitest-environment jsdom
// useUploadCounts is the LIGHT seam the header badge uses.
//
// `useUploads` re-renders on every progress notify (~2/s per file) because it
// hands the whole job list to the UI. The header is in the listing's render
// path, so the badge must not do that: this hook caches two numbers and only
// wakes React when one of them actually changes. A byte tick is not a change.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UploadJob } from "../utils/uploadQueue";

const store = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  jobs: [] as UploadJob[],
  /** Every snapshot read, so "no notify" can be told apart from "no render". */
  getCalls: 0,
}));

vi.mock("../utils/uploadQueue", () => ({
  subscribeUploads: (listener: () => void) => {
    store.listeners.add(listener);
    return () => {
      store.listeners.delete(listener);
    };
  },
  // Allocates fresh objects every call, exactly like the real queue.
  getUploadJobs: () => {
    store.getCalls += 1;
    return store.jobs.map((job) => ({ ...job }));
  },
}));

import { resetUploadCountsForTests, useUploadCounts } from "./useUploadCounts";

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

/** Delivers one queue notify to every subscriber (what the real bus does). */
function notify(): void {
  act(() => {
    for (const listener of [...store.listeners]) listener();
  });
}

beforeEach(() => {
  store.jobs = [];
  store.getCalls = 0;
  resetUploadCountsForTests();
});

afterEach(() => {
  cleanup();
  store.listeners.clear();
  resetUploadCountsForTests();
});

describe("useUploadCounts", () => {
  it("counts in-flight and failed jobs apart", () => {
    store.jobs = [
      job({ id: "run", status: "uploading" }),
      job({ id: "wait", status: "queued" }),
      job({ id: "hold", status: "paused" }),
      job({ id: "bad", status: "failed" }),
      job({ id: "ok", status: "succeeded" }),
      job({ id: "gone", status: "cancelled" }),
      job({ id: "dup", status: "skipped" }),
    ];

    const { result } = renderHook(() => useUploadCounts());

    expect(result.current).toEqual({ activeCount: 3, failedCount: 1 });
  });

  it("treats skipped as finished, never as failed or active", () => {
    store.jobs = [job({ id: "run", status: "uploading" })];
    const { result } = renderHook(() => useUploadCounts());
    expect(result.current).toEqual({ activeCount: 1, failedCount: 0 });

    store.jobs = [job({ id: "run", status: "skipped" })];
    notify();

    expect(result.current).toEqual({ activeCount: 0, failedCount: 0 });
  });

  it("does NOT notify on a byte tick (progress without a status change)", () => {
    store.jobs = [job({ id: "run", status: "uploading", uploaded: 100 })];
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useUploadCounts();
    });
    expect(renders).toBe(1);

    // Ten progress ticks: bytes move, the counts do not.
    for (let i = 1; i <= 10; i += 1) {
      store.jobs = [job({ id: "run", status: "uploading", uploaded: i * 60 })];
      notify();
    }

    expect(renders).toBe(1);
    expect(result.current.activeCount).toBe(1);
  });

  it("notifies as soon as a status changes the counts", () => {
    store.jobs = [job({ id: "run", status: "uploading" })];
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useUploadCounts();
    });

    // uploading -> failed: active 1->0, failed 0->1
    store.jobs = [job({ id: "run", status: "failed" })];
    notify();

    expect(renders).toBe(2);
    expect(result.current).toEqual({ activeCount: 0, failedCount: 1 });

    // failed -> succeeded: the failure count drops.
    store.jobs = [job({ id: "run", status: "succeeded" })];
    notify();

    expect(renders).toBe(3);
    expect(result.current).toEqual({ activeCount: 0, failedCount: 0 });
  });

  it("keeps the snapshot identity between notifies so React cannot loop", () => {
    store.jobs = [job({ id: "run" })];
    const { result, rerender } = renderHook(() => useUploadCounts());
    const first = result.current;

    rerender();
    expect(result.current).toBe(first);

    // A byte tick that reaches the subscriber must also keep the identity.
    store.jobs = [job({ id: "run", uploaded: 999 })];
    notify();
    expect(result.current).toBe(first);
  });
});
