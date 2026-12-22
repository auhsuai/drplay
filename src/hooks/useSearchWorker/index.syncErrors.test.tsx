// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db } from "../../db/db";
import { useAuthStore } from "../../store/authStore";
import { captureError } from "../../utils/errorLog";
import { SYNC_EVENT_NAMES } from "../../utils/proSyncManager";
import { resetSearchWorkerState } from "../../search/search.worker";
import {
  createSearchExecutor,
  setSearchExecutorFactoryForTests,
  useSearchWorker,
} from "./index";

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

// jsdom has no `Worker`, so the hook always takes the inline fallback path in
// these tests (real db + fake-indexeddb). The factory seam swaps in a fake
// executor only where deterministic response ordering is required (debounce /
// race / unmount / error tests).
// Fake ONLY timers (never setImmediate) so Dexie chains progress on the real
// event loop while the debounce/invalidate timers stay controllable — the
// same pattern as uploadManager.test.ts.
import {
  FAKE_TIMERS_TOFAKE,
  DEFAULT_CTX,
  makeFile,
  makeHit,
  createFakeExecutor,
  respond,
  flush,
  flushRefresh,
  postCount,
  createRecordingExecutor,
} from "./testUtils";

describe("useSearchWorker", () => {
  beforeEach(async () => {
    await db.files.clear();
    await db.telegramTracks.clear();
    await db.playCounts.clear();
    await db.recentTracks.clear();
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TOFAKE] });
    setSearchExecutorFactoryForTests(createSearchExecutor);
    resetSearchWorkerState();
    useAuthStore.setState({ userProfile: null, activeAccountId: null });
    vi.mocked(captureError).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // ---- Phase B2: a FAILED pro-sync must release the refresh gate ----------

  it("52. a sync ERROR refreshes the active query and surfaces the pages written before the failure", async () => {
    await db.files.bulkPut([makeFile("f1", "Anh dong vien.mp3")]);
    const fake = createRecordingExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "anh" },
    });
    await flush(250);
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);

    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.progress));
    });
    // A page DID land in IndexedDB before the run died (real write through
    // fake-indexeddb, i.e. the file's existing Dexie-write simulation).
    await db.files.put(makeFile("f2", "Anh yeu em.mp3"));
    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.error));
    });
    await flushRefresh();

    // Error is terminal: the flag clears and the coalesced timer yields exactly
    // one invalidate + one refresh query (plus the mount query).
    expect(postCount(fake, "invalidate")).toBe(1);
    expect(postCount(fake, "query")).toBe(2);
    expect(fake.posted.map((m) => m.type)).toEqual([
      "query",
      "invalidate",
      "query",
    ]);
    // The partial write is visible: the refresh ran against a rebuilt index.
    expect(view.result.current.hits.map((h) => h.id)).toContain("f2");
    view.unmount();
  });

  it("52b. playCounts/recentTracks writes invalidate and refresh filtered search results", async () => {
    await db.files.bulkPut([makeFile("f1", "Anh.mp3")]);
    const fake = createRecordingExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "watched:yes" },
    });
    await flush(250);
    expect(view.result.current.hits).toEqual([]);

    await db.playCounts.put({
      id: "f1",
      count: 1,
      userEmail: "default",
      track: {} as never,
    });
    await flushRefresh();
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);

    await db.recentTracks.put({
      id: "f1",
      userEmail: "default",
      createdAt: Date.now(),
      track: {} as never,
    });
    await flushRefresh();
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);
    view.unmount();
  });

  it("53. the sync-error refresh clears the gate permanently: a later db write still refreshes", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "song" },
    });
    await flush(200);
    expect(postCount(fake, "query")).toBe(1);

    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.progress));
    });
    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.error));
    });
    await flushRefresh();
    expect(postCount(fake, "query")).toBe(2); // the error-triggered refresh

    // If `syncActiveRef` were still true, this write would invalidate only.
    await db.files.put(makeFile("f-after", "song after.mp3"));
    await flushRefresh();
    expect(postCount(fake, "invalidate")).toBe(2);
    expect(postCount(fake, "query")).toBe(3);
    view.unmount();
  });

  it("54. a sync error with an EMPTY query invalidates but never posts a query", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "" },
    });
    await flush(200);
    expect(fake.posted).toEqual([]);

    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.error));
    });
    await flushRefresh();

    // The empty-query guard is unchanged: index goes stale, nothing is queried.
    expect(fake.posted.map((m) => m.type)).toEqual(["invalidate"]);
    view.unmount();
  });

  it("55. progress then error before the timer fires coalesces into ONE invalidate + ONE refresh", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "song" },
    });
    await flush(200);
    expect(postCount(fake, "query")).toBe(1);

    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.progress));
    });
    await flush(100); // timer armed by progress, not yet elapsed
    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.error));
    });
    await flushRefresh();

    // Re-armed (not duplicated): the failure refreshes exactly once.
    expect(postCount(fake, "invalidate")).toBe(1);
    expect(postCount(fake, "query")).toBe(2);
    view.unmount();
  });

  it("56. after unmount a sync error posts nothing (listener removed, no leaked timer)", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "song" },
    });
    await flush(200);
    expect(fake.posted).toHaveLength(1);

    view.unmount();
    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.error));
    });
    await flush(2000);

    // Existing unmount tests (15/48) cover leaked TIMERS; this covers the
    // sync-event LISTENER: an unremoved one would arm a timer post-unmount.
    expect(fake.posted).toHaveLength(1);
    expect(fake.terminateSpy).toHaveBeenCalledTimes(1);
  });

  it("38. an obsolete success after B succeeded does not replace B's hits", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "a" },
    });
    await flush(200); // requestId 1 (A) in flight
    act(() => {
      view.rerender({ q: "b" });
    });
    await flush(200); // requestId 2 (B) in flight

    const hitB = makeHit("b", "b.mp3", 2);
    act(() => {
      respond(fake, { type: "results", requestId: 2, hits: [hitB] });
    });
    expect(view.result.current.hits).toEqual([hitB]);

    act(() => {
      respond(fake, {
        type: "results",
        requestId: 1,
        hits: [makeHit("a", "a.mp3", 1)],
      });
    });
    expect(view.result.current.hits).toEqual([hitB]);
    view.unmount();
  });

  it("52. telegramTracks write invalidates the index and refreshes live hits", async () => {
    const TELEGRAM_CTX = {
      mode: "global" as const,
      rootIds: ["telegram--1001"],
      sortField: "relevance" as const,
      sortDir: "desc" as const,
      filterLanguage: "en" as const,
    };
    const view = renderHook(({ q }) => useSearchWorker(q, 10, TELEGRAM_CTX), {
      initialProps: { q: "tg live" },
    });
    await flush(250);
    expect(view.result.current.hits).toEqual([]);

    await db.telegramTracks.put({
      accountId: "default",
      peerId: "-1001",
      messageId: 5,
      title: "TG Live Song",
      performer: "TG Artist",
      durationSecs: 120,
      fileName: "tg-live.mp3",
      fileSize: 1000,
      indexedAt: 1,
    });
    await flushRefresh();

    expect(view.result.current.hits.map((h) => h.id)).toEqual(["-1001:5"]);
    expect(view.result.current.hits[0]).toMatchObject({
      sourceKind: "telegram",
      title: "TG Live Song",
      artist: "TG Artist",
    });
    view.unmount();
  });
});
