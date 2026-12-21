// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db } from "../../db/db";
import { useAuthStore } from "../../store/authStore";
import { captureError } from "../../utils/errorLog";
import { resetSearchWorkerState } from "../../search/search.worker";
import type { SearchWorkerResponse } from "../../search/search.worker";
import { createSearchExecutor, setSearchExecutorFactoryForTests, useSearchWorker } from "./index";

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
import { FAKE_TIMERS_TOFAKE, DEFAULT_CTX, makeFile, makeHit, createFakeExecutor, respond, installFakeWorker, flush } from "./testUtils";

describe("useSearchWorker", () => {
  beforeEach(async () => {
    await db.files.clear();
    await db.telegramTracks.clear();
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


  it("10. debounces: rapid query changes collapse to the last one only", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "a" },
    });
    act(() => {
      view.rerender({ q: "ab" });
    });
    await flush(100); // 'ab' debounce (150ms) not yet elapsed
    act(() => {
      view.rerender({ q: "abc" });
    });
    await flush(200); // 'abc' debounce elapses
    expect(fake.posted).toHaveLength(1);
    // The requestId is bumped the moment an identity changes (B1.4), so the
    // surviving 'abc' frame carries the 3rd id; the ONE-post assertion above
    // is what proves the debounce collapsed 'a'/'ab'/'abc'.
    expect(fake.posted[0]).toMatchObject({
      type: "query",
      query: "abc",
      requestId: 3,
      // Owner rides on every query frame so the worker can scope its index.
      userEmail: "default",
    });
    view.unmount();
  });

  it("11. empty query clears hits immediately and never touches the executor", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "" },
    });
    expect(view.result.current.hits).toEqual([]);
    await flush(200);
    expect(fake.posted).toHaveLength(0);

    act(() => {
      view.rerender({ q: "abc" });
    });
    await flush(200);
    expect(fake.posted).toHaveLength(1);

    act(() => {
      view.rerender({ q: "" });
    });
    expect(view.result.current.hits).toEqual([]);
    await flush(200);
    expect(fake.posted).toHaveLength(1); // no second query sent
    view.unmount();
  });

  it("12. diacritics end-to-end through the real inline path", async () => {
    await db.files.bulkPut([makeFile("f1", "Đổi thay.mp3")]);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "doi" },
    });
    await flush(250); // debounce + rebuild + query
    expect(view.result.current.hits.map((h) => h.id)).toContain("f1");
    view.unmount();
  });

  it("13. invalidation: a new db.files write marks the index stale and the next query rebuilds", async () => {
    await db.files.bulkPut([makeFile("f1", "Anh dong vien - Yeu em.mp3")]);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "anh" },
    });
    await flush(250);
    expect(view.result.current.hits.map((h) => h.id)).toContain("f1");

    // Write outside the hook triggers the main-thread Dexie hook.
    await db.files.put(makeFile("f2", "Anh yeu em.mp3"));
    await flush(320); // invalidation throttle (300ms) elapses -> stale

    act(() => {
      view.rerender({ q: "anh yeu" });
    });
    await flush(250); // debounce + rebuild with the fresh index
    expect(view.result.current.hits.map((h) => h.id)).toContain("f2");
    view.unmount();
  });

  it("14. race guard: an older response arriving after a newer one is dropped", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "old" },
    });
    await flush(200); // requestId 1 sent
    act(() => {
      view.rerender({ q: "new" });
    });
    await flush(200); // requestId 2 sent
    expect(fake.posted).toHaveLength(2);

    const hitNew = makeHit("n", "new.mp3", 2);
    const hitOld = makeHit("o", "old.mp3", 1);
    act(() => {
      respond(fake, { type: "results", requestId: 2, hits: [hitNew] });
    });
    expect(view.result.current.hits).toEqual([hitNew]);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hitOld] });
    });
    expect(view.result.current.hits).toEqual([hitNew]); // stale response ignored
    view.unmount();
  });

  it("15. unmount terminates the executor and clears pending timers", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "x" },
    });
    view.unmount();
    expect(fake.terminateSpy).toHaveBeenCalledTimes(1);
    await flush(1000); // a leaked debounce timer would have posted by now
    expect(fake.posted).toHaveLength(0);
  });

  it("16. error response for the current request clears the hits and logs", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "x" },
    });
    await flush(200);
    const hitA = makeHit("a", "Anh.mp3", 1);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hitA] });
    });
    expect(view.result.current.hits).toEqual([hitA]);

    act(() => {
      respond(fake, {
        type: "error",
        requestId: 1,
        message: "rebuild-failed: index boom",
      });
    });
    // A failed current request exposes NO hits: the previous ones do not prove
    // anything about the query that just failed.
    expect(view.result.current.hits).toEqual([]);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "useSearchWorker" }),
    );
    view.unmount();
  });

  it("16b. a STALE error response (older requestId) is not logged; only the latest one is", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "old" },
    });
    await flush(200); // requestId 1 in flight
    act(() => {
      view.rerender({ q: "new" });
    });
    await flush(200); // requestId 2 is the latest

    act(() => {
      respond(fake, {
        type: "error",
        requestId: 1,
        message: "rebuild-failed: stale context",
      });
    });
    // A late error from an older request must not log against the new one.
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();

    act(() => {
      respond(fake, {
        type: "error",
        requestId: 2,
        message: "rebuild-failed: current",
      });
    });
    expect(vi.mocked(captureError)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("current") as unknown as string,
      }),
    );

    // Errors with NO requestId (worker crash) still log.
    act(() => {
      respond(fake, { type: "error", message: "worker-crashed" });
    });
    expect(vi.mocked(captureError)).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  describe("createWorkerExecutor resilience (B15-4)", () => {
    it("17. surfaces a synthetic error response and logs at error level when the worker crashes", () => {
      const { instances } = installFakeWorker();
      const executor = createSearchExecutor();
      const responses: SearchWorkerResponse[] = [];
      executor.onResponse((r) => responses.push(r));

      instances[0]?.onerror?.({ message: "boom" } as ErrorEvent);

      expect(responses).toEqual([{ type: "error", message: "worker-crashed" }]);
      expect(vi.mocked(captureError)).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          source: "searchWorker",
          message: expect.stringContaining(
            "worker-error: boom",
          ) as unknown as string,
        }),
      );
      executor.terminate();
    });

    it("18. post() after a crash recreates the worker (rebound handlers) and routes the message to the fresh instance", () => {
      const { instances, WorkerCtor } = installFakeWorker();
      const executor = createSearchExecutor();

      instances[0]?.onerror?.({ message: "boom" } as ErrorEvent);
      executor.post({ type: "init" });

      expect(WorkerCtor).toHaveBeenCalledTimes(2);
      expect(instances).toHaveLength(2);
      expect(instances[1]?.postMessage).toHaveBeenCalledWith({ type: "init" });

      // The fresh instance must be rebound: its responses still reach the
      // listener registered BEFORE the crash.
      const responses: SearchWorkerResponse[] = [];
      executor.onResponse((r) => responses.push(r));
      instances[1]?.onmessage?.({ data: { type: "ready" } } as MessageEvent);
      expect(responses).toEqual([{ type: "ready" }]);

      executor.terminate();
    });

    it("19. falls back to the inline executor when `new Worker` throws synchronously", async () => {
      const WorkerCtor = vi.fn(() => {
        throw new DOMException("bad url", "SyntaxError");
      });
      vi.stubGlobal("Worker", WorkerCtor);

      const executor = createSearchExecutor();
      const responses: SearchWorkerResponse[] = [];
      executor.onResponse((r) => responses.push(r));
      executor.post({
        type: "query",
        requestId: 1,
        query: "anything",
        limit: 10,
        userEmail: "default",
        context: DEFAULT_CTX,
      });

      await flush(250);
      // S-05 added `totalMatches`/`truncated` to real result frames, so the
      // assertion pins the frame's MEANING (a correlated empty answer) rather
      // than its exact key set.
      expect(responses).toHaveLength(1);
      expect(responses[0]).toMatchObject({
        type: "results",
        requestId: 1,
        hits: [],
      });
      expect(WorkerCtor).toHaveBeenCalledTimes(1);
      executor.terminate();
    });

    it("20b. a failing recreate answers the pending QUERY with one correlated error (never dropped silently)", () => {
      const { instances, WorkerCtor } = installFakeWorker();
      const executor = createSearchExecutor();
      const responses: SearchWorkerResponse[] = [];
      executor.onResponse((r) => responses.push(r));
      WorkerCtor.mockImplementation(() => {
        throw new DOMException("bad url", "SyntaxError");
      });
      instances[0]?.onerror?.({ message: "boom" } as ErrorEvent);
      responses.length = 0; // drop the synthetic crash error

      // dead stays true, so the next post retries the create and fails again.
      executor.post({
        type: "query",
        requestId: 7,
        query: "x",
        limit: 10,
        userEmail: "default",
        context: DEFAULT_CTX,
      });
      expect(responses).toEqual([
        {
          type: "error",
          requestId: 7,
          message: "worker-recreate-failed",
        },
      ]);

      executor.post({
        type: "query",
        requestId: 8,
        query: "x",
        limit: 10,
        userEmail: "default",
        context: DEFAULT_CTX,
      });
      // Exactly one correlated error per failed post — no duplicates, no hang.
      expect(responses).toHaveLength(2);
      expect(responses[1]).toEqual({
        type: "error",
        requestId: 8,
        message: "worker-recreate-failed",
      });
      // initial create + 2 retried creates (the failed one is not cached).
      expect(WorkerCtor).toHaveBeenCalledTimes(3);
      executor.terminate();
    });

    it("20c. a failing recreate drops non-query messages silently (invalidate has no response contract)", () => {
      const { instances, WorkerCtor } = installFakeWorker();
      const executor = createSearchExecutor();
      const responses: SearchWorkerResponse[] = [];
      executor.onResponse((r) => responses.push(r));
      WorkerCtor.mockImplementation(() => {
        throw new DOMException("bad url", "SyntaxError");
      });
      instances[0]?.onerror?.({ message: "boom" } as ErrorEvent);
      responses.length = 0;

      executor.post({ type: "invalidate" });
      expect(responses).toEqual([]);
      executor.terminate();
    });

    it("20. a failing recreate is logged and the post is dropped instead of crash-looping", () => {
      const { instances, WorkerCtor } = installFakeWorker();
      const executor = createSearchExecutor();
      WorkerCtor.mockImplementation(() => {
        throw new DOMException("bad url", "SyntaxError");
      });
      instances[0]?.onerror?.({ message: "boom" } as ErrorEvent);

      expect(() => {
        executor.post({ type: "init" });
      }).not.toThrow();
      expect(instances[0]?.postMessage).not.toHaveBeenCalled();
      expect(vi.mocked(captureError)).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          source: "searchWorker",
          message: expect.stringContaining(
            "worker-create-failed",
          ) as unknown as string,
        }),
      );
      expect(WorkerCtor).toHaveBeenCalledTimes(2);
      executor.terminate();
    });
  });
});
