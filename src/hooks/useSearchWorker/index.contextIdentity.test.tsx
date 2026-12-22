// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db } from "../../db/db";
import { useAuthStore } from "../../store/authStore";
import { captureError } from "../../utils/errorLog";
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
  makeContext,
} from "./testUtils";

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

  // ---- Phase A: root context frames + metadata invalidation (B4/I1) ------

  it("21. inline path indexes only the active account's rows (cross-account isolation)", async () => {
    await db.files.bulkPut([
      makeFile("mine", "My Song.mp3"),
      { ...makeFile("theirs", "Other Song.mp3"), userEmail: "other@x" },
    ]);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "song" },
    });
    await flush(250);
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["mine"]);
    view.unmount();
  });

  it("22. context rides on the query frame (mode/roots/sort reach the worker)", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const context = makeContext({
      mode: "recursive",
      rootIds: ["folder-A"],
      currentFolderId: "folder-A",
      sortField: "name",
      sortDir: "asc",
      filterLanguage: "vi",
    });
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: { q: "song", ctx: context },
    });
    await flush(200);
    expect(fake.posted).toHaveLength(1);
    expect(fake.posted[0]).toMatchObject({
      type: "query",
      query: "song",
      userEmail: "default",
      context: {
        mode: "recursive",
        rootIds: ["folder-A"],
        currentFolderId: "folder-A",
        sortField: "name",
        sortDir: "asc",
        filterLanguage: "vi",
      },
    });
    view.unmount();
  });

  it("23. changing mode/sort re-queries immediately (query unchanged, new requestId)", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: {
        q: "song",
        ctx: makeContext({ mode: "global", sortField: "relevance" }),
      },
    });
    await flush(200);
    expect(fake.posted).toHaveLength(1);

    act(() => {
      view.rerender({
        q: "song",
        ctx: makeContext({ mode: "recursive", sortField: "relevance" }),
      });
    });
    await flush(200);
    expect(fake.posted).toHaveLength(2);
    expect(fake.posted[1]).toMatchObject({
      type: "query",
      query: "song",
      context: { mode: "recursive" },
    });

    act(() => {
      view.rerender({
        q: "song",
        ctx: makeContext({ mode: "recursive", sortField: "name" }),
      });
    });
    await flush(200);
    expect(fake.posted).toHaveLength(3);
    expect(fake.posted[2]).toMatchObject({
      context: { mode: "recursive", sortField: "name" },
    });
    view.unmount();
  });

  // ---- Stale results / request identity (FIX 1) ---------------------------

  it("28. context change hides the previous hits IMMEDIATELY (before debounce)", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const hitOld = makeHit("old", "old.mp3", 1);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: { q: "song", ctx: makeContext({ mode: "global" }) },
    });
    await flush(200);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hitOld] });
    });
    expect(view.result.current.hits).toEqual([hitOld]);

    act(() => {
      view.rerender({
        q: "song",
        ctx: makeContext({ mode: "recursive", currentFolderId: "folder-A" }),
      });
    });
    // No timer advance: the identity changed, so the old scoped hits must be
    // gone in the SAME render (render-derived, not effect-derived).
    expect(view.result.current.hits).toEqual([]);
    view.unmount();
  });

  it("29. an in-flight response from the OLD identity is dropped even before the new debounce fires", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: { q: "song", ctx: makeContext({ rootIds: ["root"] }) },
    });
    await flush(200); // requestId 1 in flight
    act(() => {
      view.rerender({ q: "song", ctx: makeContext({ rootIds: ["other"] }) });
    });
    act(() => {
      // The stale request answers inside the debounce window.
      respond(fake, {
        type: "results",
        requestId: 1,
        hits: [makeHit("stale", "stale.mp3", 1)],
      });
    });
    expect(view.result.current.hits).toEqual([]);
    view.unmount();
  });

  it("30. a late response from an old identity never overwrites the new identity's hits", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: { q: "song", ctx: makeContext({ mode: "global" }) },
    });
    await flush(200);
    act(() => {
      view.rerender({ q: "song", ctx: makeContext({ mode: "recursive" }) });
    });
    await flush(200); // requestId 2 in flight for the NEW identity
    const hitNew = makeHit("new", "new.mp3", 2);
    act(() => {
      respond(fake, { type: "results", requestId: 2, hits: [hitNew] });
    });
    expect(view.result.current.hits).toEqual([hitNew]);
    act(() => {
      respond(fake, {
        type: "results",
        requestId: 1,
        hits: [makeHit("stale", "stale.mp3", 1)],
      });
    });
    expect(view.result.current.hits).toEqual([hitNew]);
    view.unmount();
  });

  it("31. account switch (reactive store) clears hits immediately and sends the new owner", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    act(() => {
      useAuthStore.setState({
        userProfile: { name: "Me", email: "me@x", picture: "" },
        activeAccountId: "me@x",
      });
    });
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "song" },
    });
    await flush(200);
    expect(fake.posted[0]).toMatchObject({ userEmail: "me@x" });
    act(() => {
      respond(fake, {
        type: "results",
        requestId: 1,
        hits: [makeHit("mine", "mine.mp3", 1)],
      });
    });
    expect(view.result.current.hits).toHaveLength(1);

    act(() => {
      useAuthStore.setState({
        userProfile: { name: "Other", email: "other@x", picture: "" },
        activeAccountId: "other@x",
      });
    });
    // Different account = different identity: the previous owner's hits are
    // never exposed while the new query is in flight.
    expect(view.result.current.hits).toEqual([]);
    await flush(200);
    expect(fake.posted[1]).toMatchObject({ userEmail: "other@x" });
    view.unmount();
  });

  it("32. query/folder/roots/sort changes each invalidate immediately", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const hit = makeHit("h", "h.mp3", 1);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: {
        q: "song",
        ctx: makeContext({ sortField: "relevance" }),
      },
    });
    await flush(200);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hit] });
    });
    expect(view.result.current.hits).toEqual([hit]);

    const changes: Array<{
      q: string;
      ctx: Parameters<typeof useSearchWorker>[2];
    }> = [
      { q: "songs", ctx: makeContext({ sortField: "relevance" }) },
      { q: "songs", ctx: makeContext({ sortField: "name" }) },
      { q: "songs", ctx: makeContext({ sortField: "name", rootIds: ["r2"] }) },
      {
        q: "songs",
        ctx: makeContext({
          sortField: "name",
          rootIds: ["r2"],
          currentFolderId: "f1",
        }),
      },
    ];
    let prev = view.result.current.hits;
    for (const change of changes) {
      act(() => {
        view.rerender({ q: change.q, ctx: change.ctx });
      });
      expect(view.result.current.hits).toEqual([]);
      expect(prev).not.toBe(view.result.current.hits);
      prev = view.result.current.hits;
    }
    view.unmount();
  });
});
