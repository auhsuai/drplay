// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_EVENT_COALESCE_MS,
  notifyUploads,
  notifyUploadsNow,
  resetUploadEventsForTests,
  subscribeUploads,
} from "./uploadEvents";

beforeEach(() => {
  vi.useFakeTimers();
  resetUploadEventsForTests();
});

afterEach(() => {
  resetUploadEventsForTests();
  vi.useRealTimers();
});

describe("uploadEvents — coalescing", () => {
  it("collapses a burst of updates for the SAME job into one notify", () => {
    const listener = vi.fn();
    subscribeUploads(listener);

    for (let i = 0; i < 5; i += 1) notifyUploads("job-a");
    expect(listener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(UPLOAD_EVENT_COALESCE_MS);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("keeps one tick per job: 3 jobs never lose their notify", () => {
    const listener = vi.fn();
    subscribeUploads(listener);

    notifyUploads("job-a");
    notifyUploads("job-b");
    notifyUploads("job-c");

    vi.advanceTimersByTime(UPLOAD_EVENT_COALESCE_MS);
    // One notify per dirty entry — a shared timer that only fires once would
    // silently drop two files' updates.
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("coalesces per job independently (A's burst does not swallow B's tick)", () => {
    const listener = vi.fn();
    subscribeUploads(listener);

    notifyUploads("job-b");
    notifyUploads("job-a");
    vi.advanceTimersByTime(UPLOAD_EVENT_COALESCE_MS / 2);
    // Two more updates for A: they fold into A's pending tick and must leave
    // B's own tick — and its own timer — untouched.
    notifyUploads("job-a");
    notifyUploads("job-a");
    vi.advanceTimersByTime(UPLOAD_EVENT_COALESCE_MS);

    // Exactly two: one for A (all its updates folded) and one for B.
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("notifyUploadsNow flushes immediately and drops the pending ticks", () => {
    const listener = vi.fn();
    subscribeUploads(listener);

    notifyUploads("job-a");
    notifyUploadsNow();
    expect(listener).toHaveBeenCalledTimes(1);

    // The pending coalesced tick was superseded, not fired twice.
    vi.advanceTimersByTime(UPLOAD_EVENT_COALESCE_MS * 2);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes cleanly", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeUploads(listener);
    unsubscribe();
    notifyUploads("job-a");
    vi.advanceTimersByTime(UPLOAD_EVENT_COALESCE_MS);
    expect(listener).not.toHaveBeenCalled();
  });
});
