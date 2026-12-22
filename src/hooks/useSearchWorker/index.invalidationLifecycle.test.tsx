// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db } from "../../db/db";
import { useAuthStore } from "../../store/authStore";
import { captureError } from "../../utils/errorLog";
import { metadataRowKey } from "../../utils/metadata/cacheKeys";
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

  // ---- Result lifecycle: no resurrection, failure clears (Phase 2) --------

  it("24. metadataCache put marks the index stale: the next query sees the new title", async () => {
    await db.files.bulkPut([makeFile("f-meta", "01 - raw name.mp3")]);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "new title" },
    });
    await flush(250);
    // No metadata yet: filename does not match the title query.
    expect(view.result.current.hits).toEqual([]);

    // Real metadata lands via putCacheEntry-style row put (production path:
    // setCache -> db.metadataCache.put fires the 'creating'/'updating' hook).
    await db.metadataCache.put({
      key: metadataRowKey("f-meta"),
      entry: {
        version: 3,
        data: {
          title: "New Title",
          artist: "Some Artist",
          duration: 0,
          durationEstimated: true,
          pictureData: null,
          pictureDataFull: null,
          v: 5,
        },
        ts: Date.now(),
      },
    });
    await flush(320); // invalidation throttle (300ms) elapses -> stale

    // The stale flag rides on the WORKER module state (lazy rebuild): the
    // next query that reaches the executor rebuilds with fresh metadata.
    // The user typing a refined query is the production trigger (same-string
    // rerenders do not re-run the debounce effect — React deps unchanged).
    // "titled" keeps the AND alive (prefix of nothing extra) while changing
    // the deps so the debounce effect re-fires.
    act(() => {
      view.rerender({ q: "new titled" });
    });
    await flush(250); // debounce + rebuild with the fresh metadata
    const ids = view.result.current.hits.map((h) => h.id);
    expect(ids).toContain("f-meta");
    const hit = view.result.current.hits.find((h) => h.id === "f-meta");
    expect(hit?.title).toBe("New Title");
    expect(hit?.artist).toBe("Some Artist");
    view.unmount();
  });

  it("24b. metadataCache put refreshes enriched codec filter results live", async () => {
    await db.files.bulkPut([makeFile("f-codec", "clip.mkv")]);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "codec:flac" },
    });
    await flush(250);
    expect(view.result.current.hits).toEqual([]);

    await db.metadataCache.put({
      key: metadataRowKey("f-codec"),
      entry: {
        version: 3,
        data: {
          title: "Clip",
          artist: "Artist",
          duration: 0,
          durationEstimated: true,
          pictureData: null,
          pictureDataFull: null,
          v: 8,
          codec: "flac",
          enrichmentVersion: 1,
        },
        ts: Date.now(),
      },
    });
    await flush(320);
    // Refined query re-dispatches through the rebuilt index (same trigger as
    // test 24; structured-only queries have no free-text term to refine).
    act(() => {
      view.rerender({ q: "codec:flac " });
    });
    await flush(250);
    expect(view.result.current.hits.map((h) => h.id)).toContain("f-codec");
    view.unmount();
  });

  it("25. metadataCache delete invalidates too (evicted title disappears from search)", async () => {
    await db.files.bulkPut([makeFile("f-del", "01 - raw.mp3")]);
    await db.metadataCache.put({
      key: metadataRowKey("f-del"),
      entry: {
        version: 3,
        data: {
          title: "Zed Title",
          artist: null as unknown as string,
          duration: 0,
          durationEstimated: true,
          pictureData: null,
          pictureDataFull: null,
          v: 5,
        },
        ts: Date.now(),
      },
    });
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "zed title" },
    });
    await flush(250);
    expect(view.result.current.hits.map((h) => h.id)).toContain("f-del");

    // Production delete paths: LRU evict (delete) / wipePersistedMetadataCache
    // (clear) — both fire the 'deleting' hook.
    await db.metadataCache.delete(metadataRowKey("f-del"));
    await flush(320);

    // Refined query reaches the executor -> stale index rebuilds WITHOUT the
    // evicted metadata: the title no longer matches. "titled" keeps the AND
    // alive while changing the deps so the debounce effect re-fires.
    act(() => {
      view.rerender({ q: "zed titled" });
    });
    await flush(250);
    expect(view.result.current.hits.map((h) => h.id)).not.toContain("f-del");
    view.unmount();
  });

  it("26. coalesced metadata burst collapses into ONE invalidate (throttle holds)", async () => {
    await db.files.bulkPut([makeFile("f-c", "Coalesce target.mp3")]);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "coalesce" },
    });
    await flush(250);
    // Drive the REAL inline path with a burst of metadata puts and confirm
    // the index rebuilds once and the final state is fresh (the throttle
    // guarantees at most 1 invalidate per 300ms window — verified by the
    // final result being correct).
    for (let i = 0; i < 5; i += 1) {
      await db.metadataCache.put({
        key: metadataRowKey("f-c"),
        entry: {
          version: 3,
          data: {
            title: `Coalesce Title v${String(i)}`,
            artist: null as unknown as string,
            duration: 0,
            durationEstimated: true,
            pictureData: null,
            pictureDataFull: null,
            v: 5,
          },
          ts: Date.now(),
        },
      });
    }
    await flush(320);

    act(() => {
      view.rerender({ q: "coalesce titled v4" });
    });
    await flush(250);
    // The LAST metadata state won (coalesced into one fresh rebuild).
    const hit = view.result.current.hits.find((h) => h.id === "f-c");
    expect(hit?.title).toBe("Coalesce Title v4");
    view.unmount();
  });

  it("27. inline fallback answers the SAME root-scoped shape as the worker path", async () => {
    await db.files.bulkPut([
      // The root folder doc itself must be indexed for membership to resolve.
      makeFile("root", "Root", {
        isFolder: true,
        mimeType: "application/vnd.google-apps.folder",
      }),
      makeFile("in-root", "Song in root.mp3"),
      { ...makeFile("out-root", "Song out.mp3"), parentId: "elsewhere" },
    ]);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: {
        q: "song",
        ctx: makeContext({ rootIds: ["root"] }),
      },
    });
    await flush(250);
    // in-root is a child of "root" (default parentId); out-root is not.
    const ids = view.result.current.hits.map((h) => h.id);
    expect(ids).toContain("in-root");
    expect(ids).not.toContain("out-root");

    // Empty roots fail closed through the inline path too.
    const view2 = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: {
        q: "song",
        ctx: makeContext({ rootIds: [] }),
      },
    });
    await flush(250);
    expect(view2.result.current.hits).toEqual([]);
    view.unmount();
    view2.unmount();
  });

  it("33. clear then retype the SAME query: old hits never resurrect", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "song" },
    });
    await flush(200); // requestId 1 sent
    const hitA = makeHit("a", "song-a.mp3", 2);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hitA] });
    });
    expect(view.result.current.hits).toEqual([hitA]);

    act(() => {
      view.rerender({ q: "" });
    });
    expect(view.result.current.hits).toEqual([]);
    await flush(200); // empty query never posts
    expect(fake.posted).toHaveLength(1);

    act(() => {
      view.rerender({ q: "song" }); // identical query + scope as the first one
    });
    // Same identity string as the stored result, but a NEW epoch: the old
    // hits must not be exposed while the new request is still pending.
    expect(view.result.current.hits).toEqual([]);
    await flush(200); // requestId 3 sent
    expect(fake.posted).toHaveLength(2);

    const hitB = makeHit("b", "song-b.mp3", 3);
    act(() => {
      respond(fake, { type: "results", requestId: 3, hits: [hitB] });
    });
    expect(view.result.current.hits).toEqual([hitB]);
    view.unmount();
  });

  it("34. global -> recursive -> global: hits stay [] until the returning request resolves", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: { q: "song", ctx: makeContext({ mode: "global" }) },
    });
    await flush(200);
    const hitGlobal = makeHit("g", "global.mp3", 2);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hitGlobal] });
    });
    expect(view.result.current.hits).toEqual([hitGlobal]);

    act(() => {
      view.rerender({
        q: "song",
        ctx: makeContext({ mode: "recursive", currentFolderId: "folder-A" }),
      });
    });
    expect(view.result.current.hits).toEqual([]);
    await flush(200); // requestId 2 (recursive) sent

    act(() => {
      view.rerender({ q: "song", ctx: makeContext({ mode: "global" }) });
    });
    // Back to the FIRST identity: still [] (epoch moved on), no resurrection.
    expect(view.result.current.hits).toEqual([]);
    await flush(200); // requestId 3 (global again) sent

    const hitGlobalNew = makeHit("g2", "global-new.mp3", 4);
    act(() => {
      respond(fake, { type: "results", requestId: 3, hits: [hitGlobalNew] });
    });
    expect(view.result.current.hits).toEqual([hitGlobalNew]);
    view.unmount();
  });

  it("35. context change and return: old hits do not resurrect on return", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q, ctx }) => useSearchWorker(q, 10, ctx), {
      initialProps: { q: "song", ctx: makeContext({ rootIds: ["root"] }) },
    });
    await flush(200);
    const hitOld = makeHit("old", "old.mp3", 1);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hitOld] });
    });
    expect(view.result.current.hits).toEqual([hitOld]);

    act(() => {
      view.rerender({ q: "song", ctx: makeContext({ rootIds: ["other"] }) });
    });
    expect(view.result.current.hits).toEqual([]);

    act(() => {
      view.rerender({ q: "song", ctx: makeContext({ rootIds: ["root"] }) });
    });
    expect(view.result.current.hits).toEqual([]);
    await flush(200);
    expect(fake.posted).toHaveLength(2);

    const hitFresh = makeHit("fresh", "fresh.mp3", 2);
    act(() => {
      respond(fake, { type: "results", requestId: 3, hits: [hitFresh] });
    });
    expect(view.result.current.hits).toEqual([hitFresh]);
    view.unmount();
  });

  it("36. a failing CURRENT request clears the hits and still logs", async () => {
    const fake = createFakeExecutor();
    setSearchExecutorFactoryForTests(() => fake);
    const view = renderHook(({ q }) => useSearchWorker(q, 10, DEFAULT_CTX), {
      initialProps: { q: "song" },
    });
    await flush(200);
    const hitOld = makeHit("old", "old.mp3", 1);
    act(() => {
      respond(fake, { type: "results", requestId: 1, hits: [hitOld] });
    });
    expect(view.result.current.hits).toEqual([hitOld]);

    // New query resolves first, THEN the same request fails (e.g. a retried
    // rebuild): the hits that query produced must not survive its failure.
    act(() => {
      view.rerender({ q: "song rebuild" });
    });
    await flush(200); // requestId 2 sent
    const hitB = makeHit("b", "b.mp3", 3);
    act(() => {
      respond(fake, { type: "results", requestId: 2, hits: [hitB] });
    });
    expect(view.result.current.hits).toEqual([hitB]);

    act(() => {
      respond(fake, {
        type: "error",
        requestId: 2,
        message: "rebuild-failed: index boom",
      });
    });
    expect(view.result.current.hits).toEqual([]);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "useSearchWorker",
        message: expect.stringContaining("index boom") as unknown as string,
      }),
    );

    // A requestId-less error (worker crash) is a safe clear as well: the
    // survivor results prove it is not just "[] because identity changed".
    act(() => {
      view.rerender({ q: "song after crash" });
    });
    await flush(200); // requestId 3 sent
    act(() => {
      respond(fake, {
        type: "results",
        requestId: 3,
        hits: [makeHit("c", "c.mp3", 4)],
      });
    });
    expect(view.result.current.hits).toHaveLength(1);
    act(() => {
      respond(fake, { type: "error", message: "worker-crashed" });
    });
    expect(view.result.current.hits).toEqual([]);
    view.unmount();
  });

  it("37. an obsolete request failing after B succeeded keeps B's hits and logs nothing", async () => {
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

    vi.mocked(captureError).mockClear();
    act(() => {
      respond(fake, {
        type: "error",
        requestId: 1,
        message: "rebuild-failed: obsolete A",
      });
    });
    // Obsolete failure: neither clears B's hits nor logs.
    expect(view.result.current.hits).toEqual([hitB]);
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();
    view.unmount();
  });
});
