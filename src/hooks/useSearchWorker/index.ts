import { useEffect, useMemo, useRef, useState } from "react";
import { db } from "../../db/db";
import { captureError } from "../../utils/errorLog";
import { SYNC_EVENT_NAMES } from "../../utils/proSyncManager";
import { useActiveAccountId } from "../../utils/activeAccount";
import { buildSearchIndex, queryIndexWithStats } from "../../search/searchEngine";
import type { SearchHit } from "../../search/searchEngine";
import {
  handleSearchWorkerMessage,
  isSearchWorkerResponse,
  type SearchQueryContext,
  type SearchWorkerDeps,
  type SearchWorkerRequest,
  type SearchWorkerResponse,
} from "../../search/search.worker";

export type { SearchQueryContext } from "../../search/search.worker";

const DEBOUNCE_MS = 150;
// Trailing window for index invalidation AND for re-running the active query:
// a burst of writes collapses into one invalidate + one refresh.
const INVALIDATE_THROTTLE_MS = 300;
// Identity separator: NUL never occurs in a query/folder/email, so joining
// the identity parts stays unambiguous.
const IDENTITY_SEPARATOR = "\u0000";
// Event names come from proSyncManager so the main->UI protocol never drifts
// from the strings the manager dispatches.
const PRO_SYNC_PROGRESS_EVENT = SYNC_EVENT_NAMES.progress;
const PRO_SYNC_COMPLETE_EVENT = SYNC_EVENT_NAMES.complete;
const PRO_SYNC_ERROR_EVENT = SYNC_EVENT_NAMES.error;
const ERROR_SOURCE = "useSearchWorker";

// A result is only ever exposed for the exact (identity, epoch) lifecycle that
// produced it. The epoch — not just the identity — is what stops a value-based
// identity from resurrecting old hits when the user returns to a previous
// query/scope.
interface StoredResult {
  identity: string;
  epoch: number;
  hits: SearchHit[];
  /** Matches BEFORE the cap, when the frame reported it. Kept with the hits
   * so the SAME identity+epoch predicate decides whether it is visible. */
  totalMatches?: number;
  /** Cap bookkeeping from the answering frame. Absent = not truncated. */
  truncated?: boolean;
}

// Render-visible lifecycle outcome. `hits` alone cannot tell "request in
// flight" from "settled with zero hits" (both are []), so the VIEW needs an
// explicit status. Only terminal outcomes are stored (`success`/`error`):
// `idle` and `pending` are derived at render from the query and the exposure
// predicate, which is what makes a stale response structurally unable to end a
// newer request's pending state.
export type SearchStatus = "idle" | "pending" | "success" | "error";

interface StoredSettlement {
  identity: string;
  epoch: number;
  status: "success" | "error";
}

// The lifecycle captured at dispatch time, so a response is bound to the
// request it answers instead of whatever identity happens to be current when
// the message lands.
interface InFlightRequest {
  requestId: number;
  identity: string;
  epoch: number;
}

// Narrow transport between the hook and the search engine. Worker mode
// wraps a real Worker; inline mode runs the worker's own message handler
// in-process (vitest jsdom has no Worker), so both paths share ONE pipeline
// — no second, divergent implementation.
export interface SearchExecutor {
  post: (msg: SearchWorkerRequest) => void;
  onResponse: (listener: (r: SearchWorkerResponse) => void) => void;
  terminate: () => void;
}

const WORKER_CRASHED_MESSAGE = "worker-crashed";

// Cap bookkeeping off the wire, validated here so a malformed frame can never
// reach the view. Fail closed: an absent, wrong-typed, non-finite or negative
// `totalMatches` is DROPPED (treated as "unknown"), and `truncated` is only
// ever true when the frame explicitly said so for a usable count. Old frames
// therefore read exactly like "not truncated" instead of throwing.
function readTruncation(response: {
  totalMatches?: unknown;
  truncated?: unknown;
}): { totalMatches: number | undefined; truncated: boolean } {
  const raw = response.totalMatches;
  const totalMatches =
    typeof raw === "number" &&
    Number.isFinite(raw) &&
    raw >= 0 &&
    Number.isInteger(raw)
      ? raw
      : undefined;
  return {
    totalMatches,
    truncated: totalMatches !== undefined && response.truncated === true,
  };
}

// `new Worker` can throw synchronously (WHATWG HTML: SyntaxError on a bad URL,
// SecurityError on a blocked script) — log and let the caller fall back to the
// inline executor instead of breaking the whole hook effect.
function createWorkerInstance(): Worker | null {
  try {
    return new Worker(new URL("../../search/search.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (e: unknown) {
    void captureError({
      level: "error",
      source: "searchWorker",
      message: `worker-create-failed: ${e instanceof Error ? e.message : String(e)}`,
    });
    return null;
  }
}

function createWorkerExecutor(): SearchExecutor {
  const listeners = new Set<(r: SearchWorkerResponse) => void>();
  // A crashed/terminated worker has its port message queue emptied (WHATWG
  // HTML "terminate a worker"), so every later postMessage would vanish
  // silently — `dead` forces a recreate on the next post instead.
  let dead = false;

  const bind = (worker: Worker): void => {
    worker.onmessage = (e: MessageEvent) => {
      // typeof-narrow first: MessageEvent.data is `any`; the guard keeps the
      // listener loop strict-typed.
      if (typeof e.data !== "object" || e.data === null) return;
      if (!isSearchWorkerResponse(e.data)) return;
      for (const listener of listeners) listener(e.data);
    };
    worker.onerror = (e: ErrorEvent) => {
      // A crashed worker must not crash the UI: mark it dead, log at error
      // level and surface a synthetic error so the UI can react — without
      // this the search would just hang forever on a dead worker.
      dead = true;
      void captureError({
        level: "error",
        source: "searchWorker",
        message: `worker-error: ${e.message}`,
      });
      for (const listener of listeners)
        listener({ type: "error", message: WORKER_CRASHED_MESSAGE });
    };
    worker.onmessageerror = () => {
      void captureError({
        level: "warn",
        source: "searchWorker",
        message: "worker-messageerror: malformed message from worker",
      });
    };
  };

  const initialWorker = createWorkerInstance();
  if (initialWorker === null) return createInlineExecutor();
  let worker: Worker = initialWorker;
  bind(worker);

  return {
    post: (msg) => {
      if (dead) {
        // Recreate lazily on the next post: the fresh worker rebuilds its
        // index on the first query. One attempt per post bounds the
        // crash -> recreate -> crash cycle; a failing create is logged.
        const recreated = createWorkerInstance();
        if (recreated === null) {
          // The post that triggered the recreate is lost with the old worker
          // (its port queue was already emptied). A dropped QUERY would leave
          // the hook waiting forever, so answer it with a correlated error the
          // listeners can match against their in-flight requestId. `dead`
          // stays true: the next post retries the create (no retry timer).
          if (msg.type === "query") {
            for (const listener of listeners)
              listener({
                type: "error",
                requestId: msg.requestId,
                message: "worker-recreate-failed",
              });
          }
          return;
        }
        worker = recreated;
        dead = false;
        bind(worker);
      }
      worker.postMessage(msg);
    },
    onResponse: (listener) => {
      listeners.add(listener);
    },
    terminate: () => {
      worker.terminate();
    },
  };
}

function createInlineExecutor(): SearchExecutor {
  const listeners = new Set<(r: SearchWorkerResponse) => void>();
  // Scoping (schema v10): the owner email travels on every query frame and
  // performRebuild filters there — ONE filter point shared with the real
  // worker path (no separate main-thread filter).
  const deps: SearchWorkerDeps = {
    db: {
      files: db.files,
      metadataCache: db.metadataCache,
      telegramTracks: db.telegramTracks,
    },
    build: buildSearchIndex,
    query: queryIndexWithStats,
    post: (r) => {
      for (const listener of listeners) listener(r);
    },
  };
  return {
    // The exact handler the worker runs, on the same module-level state.
    post: (msg) => {
      void handleSearchWorkerMessage(msg, deps);
    },
    onResponse: (listener) => {
      listeners.add(listener);
    },
    terminate: () => {
      // Drop every listener so a late inline response after unmount can never
      // reach React (mirrors worker.terminate()).
      listeners.clear();
    },
  };
}

export function createSearchExecutor(): SearchExecutor {
  if (typeof Worker !== "undefined") return createWorkerExecutor();
  return createInlineExecutor();
}

// Test seam: vitest swaps in a fake executor for deterministic response
// ordering; production always uses createSearchExecutor().
let executorFactory: () => SearchExecutor = createSearchExecutor;

export function setSearchExecutorFactoryForTests(
  factory: () => SearchExecutor,
): void {
  executorFactory = factory;
}

export function useSearchWorker(
  query: string,
  limit: number,
  context: SearchQueryContext,
): {
  hits: SearchHit[];
  status: SearchStatus;
  /** Matches BEFORE the cap, for the CURRENT lifecycle only. `undefined`
   * means "the answering frame did not report it" (old frame) — never a
   * fabricated total. */
  totalMatches: number | undefined;
  /** True only when the answering frame said matches were dropped by the cap
   * that the user cannot see. Absent/malformed reads as false (fail closed:
   * the UI shows no notice rather than claiming truncation). */
  truncated: boolean;
} {
  // Request identity = everything a result depends on. Results are only ever
  // exposed when their identity AND lifecycle epoch match the CURRENT ones, so
  // a scope/account/sort switch hides stale hits in the same render instead of
  // waiting for the debounce + a round-trip.
  //
  // The epoch is what defeats resurrection: identity is value-based, so
  // returning to a previous query/scope (clear -> retype, global -> recursive
  // -> global) rebuilds the SAME identity string. Matching identity alone
  // would re-expose the old hits; a bumped epoch does not.
  const [result, setResult] = useState<StoredResult | null>(null);
  // Terminal outcome of the request that produced `result`. Written ONLY from
  // a correlated response, always bound to the same dispatch-time
  // identity+epoch `setResult` uses, and read at render through the same
  // exposure predicate — so an obsolete answer can never end a newer request's
  // pending state. Kept as STATE for the same reason `lifecycle` is.
  const [settled, setSettled] = useState<StoredSettlement | null>(null);
  // Lifecycle = the identity currently being rendered plus a monotonic epoch
  // that moves every time that identity changes. Kept as STATE, not a ref, so
  // the render can compare it directly (React "adjusting state during render"
  // pattern, same one SeekBar/useNowPlayingMetadata use) — an effect would be
  // too late: the previous hits would stay visible for one commit.
  const [lifecycle, setLifecycle] = useState<{
    identity: string;
    epoch: number;
  }>({ identity: "", epoch: 0 });
  const executorRef = useRef<SearchExecutor | null>(null);
  const latestRequestIdRef = useRef(0);
  const inFlightRef = useRef<InFlightRequest | null>(null);
  // Binding of the last request whose response was ALREADY consumed. The
  // pinned contract lets a late failure for that same requestId (a retried
  // rebuild) still clear the hits it produced, and lets a worker crash drop
  // them — but neither may start a NEW request's story. Keeping the binding
  // here is what allows `inFlightRef` to be cleared on consumption without
  // regressing those guarantees.
  const lastAnsweredRef = useRef<InFlightRequest | null>(null);
  // Async callbacks (debounce timer, response listener) read the lifecycle
  // through this ref; it is synced by an effect declared BEFORE the dispatch
  // effect, so it is always current by the time a response can arrive.
  const lifecycleRef = useRef<{ identity: string; epoch: number }>({
    identity: "",
    epoch: 0,
  });
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const invalidateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Live-refresh plumbing (Phase B). `refreshTick` re-runs the dispatch effect
  // for the SAME identity so on-screen results follow the index; the identity
  // (and therefore the epoch) never changes, so the previous hits stay
  // visible until the refreshed response lands — no flicker.
  const [refreshTick, setRefreshTick] = useState(0);
  // Bumped by the subscription effect, read at refresh time: a refresh must
  // never fire without an active query (an empty query only needs the stale
  // flag, the next typed query rebuilds lazily).
  const queryRef = useRef("");
  // True between SYNC_PROGRESS and SYNC_COMPLETE. While a pro-sync run is
  // writing, progress events fire PER PAGE — refreshing there would rebuild
  // the index once per page. Only the completion event refreshes.
  const syncActiveRef = useRef(false);

  // Reactive owner: active library account id (Google email or telegram:<id>),
  // falling back to the stored Google email pre-hydration.
  const accountEmail = useActiveAccountId();

  const rootsKey = useMemo(
    () => [...context.rootIds].sort().join(IDENTITY_SEPARATOR),
    [context.rootIds],
  );
  const identity = useMemo(
    () =>
      [
        query,
        accountEmail,
        rootsKey,
        context.mode,
        context.currentFolderId ?? "",
        context.sortField,
        context.sortDir,
      ].join(IDENTITY_SEPARATOR),
    [
      query,
      accountEmail,
      rootsKey,
      context.mode,
      context.currentFolderId,
      context.sortField,
      context.sortDir,
    ],
  );

  // React "adjusting state during render" pattern (same one SeekBar and
  // useNowPlayingMetadata use). Comparing against the previous identity kept
  // in STATE (never a ref: refs must not be read during render) moves the
  // epoch in the SAME render, so the previous hits disappear immediately. The
  // comparison is against a value that is stable for a given identity, so the
  // update happens exactly once per identity change — no re-render loop.
  const isSameLifecycle = lifecycle.identity === identity;
  const epochForRender = isSameLifecycle
    ? lifecycle.epoch
    : lifecycle.epoch + 1;
  if (!isSameLifecycle) {
    setLifecycle({ identity, epoch: epochForRender });
  }

  // One executor for the hook's lifetime, plus the freshness subscriptions:
  // main-thread Dexie hooks cover writes from upload/explorer/on-demand
  // fetch, while the pro-sync CustomEvents cover writes the proSync worker
  // makes on its OWN connection (invisible to main-thread hooks). The
  // metadataCache hooks (B4) join the same throttled invalidation so a fresh
  // title/artist lands in the index on the next query — Dexie's hooks
  // middleware fires per-row for bulkPut AND chunks clear() into per-row
  // deletes, so no separate wipe subscription is needed (verified:
  // node_modules/dexie/dist/dexie.mjs:4937-5060).
  useEffect(() => {
    const executor = executorFactory();
    executorRef.current = executor;
    executor.onResponse((response) => {
      // Accept a response ONLY when it answers the newest dispatched request.
      // Everything else is obsolete: an older query resolving late must not
      // overwrite (or, for errors, clear) the newer request's result.
      if (
        response.type === "results" &&
        response.requestId === latestRequestIdRef.current
      ) {
        const inFlight = inFlightRef.current;
        if (inFlight === null) return; // no query was ever dispatched
        // Bind the hits AND the cap bookkeeping to the lifecycle captured at
        // dispatch time: even a newest-id response is only exposed for the
        // identity+epoch it was produced for, so a stale count can never leak
        // into the current lifecycle.
        const truncation = readTruncation(response);
        setResult({
          identity: inFlight.identity,
          epoch: inFlight.epoch,
          hits: response.hits,
          ...(truncation.totalMatches !== undefined
            ? { totalMatches: truncation.totalMatches }
            : {}),
          truncated: truncation.truncated,
        });
        setSettled({
          identity: inFlight.identity,
          epoch: inFlight.epoch,
          status: "success",
        });
        // The request is answered: it is no longer in flight. Leaving a stale
        // entry here would let a later UNCORRELATED worker crash stamp this
        // (already settled) identity with a visible error.
        lastAnsweredRef.current = inFlight;
        inFlightRef.current = null;
        return;
      }
      if (response.type === "error") {
        const current = latestRequestIdRef.current;
        if (response.requestId === undefined) {
          // Worker crash / synthetic error. It carries no requestId, so it can
          // only be attributed to a request that is genuinely open (or, for
          // the fail-closed hits contract, the last one already answered).
          const inFlight = inFlightRef.current;
          const target = inFlight ?? lastAnsweredRef.current;
          void captureError({
            level: "warn",
            source: ERROR_SOURCE,
            message: `search-error: ${response.message}`,
          });
          if (target === null) return; // nothing was ever dispatched
          setResult({
            identity: target.identity,
            epoch: target.epoch,
            hits: [],
            // The previous answer proved nothing about this query, so its cap
            // bookkeeping goes with the hits (no stale "truncated" notice).
            truncated: false,
          });
          // Status is stamped ONLY while a request is actually open: a crash
          // that lands after a success must not turn a correct answer into a
          // visible "error" (the answered request is gone from inFlightRef).
          if (inFlight !== null) {
            setSettled({
              identity: target.identity,
              epoch: target.epoch,
              status: "error",
            });
            inFlightRef.current = null;
          }
          return;
        }
        if (response.requestId !== current) {
          // Obsolete request failure: it must neither log nor clear the
          // result of the request that superseded it.
          return;
        }
        // The CURRENT request failed. A failure may follow its own results
        // (a retried rebuild), so the target is the open request or — once
        // consumed — the binding of that same requestId.
        const inFlight = inFlightRef.current;
        const target =
          inFlight ??
          (lastAnsweredRef.current?.requestId === current
            ? lastAnsweredRef.current
            : null);
        if (target === null) return;
        // The previous hits do not prove anything about this query, so the
        // failure clears them (fail closed) while the error is still reported.
        void captureError({
          level: "warn",
          source: ERROR_SOURCE,
          message: `search-error: ${response.message}`,
        });
        setResult({
          identity: target.identity,
          epoch: target.epoch,
          hits: [],
          // Same fail-closed wipe for the cap bookkeeping.
          truncated: false,
        });
        // Terminal: the UI must show the failure, not a permanent "searching…".
        setSettled({
          identity: target.identity,
          epoch: target.epoch,
          status: "error",
        });
        lastAnsweredRef.current = target;
        inFlightRef.current = null;
      }
    });

    // Invalidation + live refresh. The index is rebuilt lazily by the worker
    // on the next query, so every write path only needs to (a) mark it stale
    // and (b) re-run the ACTIVE query so on-screen results follow the data.
    //
    // Two regimes, both coalesced:
    // - Outside a sync: TRAILING debounce — each event re-arms the window, so
    //   a burst (bulk import, page of metadata) yields ONE invalidate + ONE
    //   refresh.
    // - During a pro-sync run: THROTTLE, invalidate only. Progress fires per
    //   page; refreshing there would rebuild the index once per page. The
    //   completion event is what refreshes.
    //
    // Order matters: invalidate is posted first, on the same executor, so the
    // worker sees the stale flag before the refresh query.
    const promiseRefresh = () => {
      if (syncActiveRef.current) return;
      if (queryRef.current.trim() === "") return;
      setRefreshTick((tick) => tick + 1);
    };
    const scheduleInvalidateAndRefresh = () => {
      if (invalidateTimerRef.current !== null) {
        // Syncing: keep the timer already armed (throttle).
        if (syncActiveRef.current) return;
        clearTimeout(invalidateTimerRef.current);
      }
      invalidateTimerRef.current = setTimeout(() => {
        invalidateTimerRef.current = null;
        executor.post({ type: "invalidate" });
        promiseRefresh();
      }, INVALIDATE_THROTTLE_MS);
    };
    const onFilesChanged = () => {
      scheduleInvalidateAndRefresh();
    };
    const onProSyncProgress = () => {
      // Progress = still syncing: flag it BEFORE scheduling so the shared
      // timer callback cannot refresh mid-run.
      syncActiveRef.current = true;
      scheduleInvalidateAndRefresh();
    };
    const onProSyncComplete = () => {
      syncActiveRef.current = false;
      scheduleInvalidateAndRefresh();
    };
    const onProSyncError = () => {
      // A sync ERROR is terminal: the run died without its completion event, so
      // the flag must clear here or `promiseRefresh` stays suppressed forever
      // and the active results go stale until a remount. The pages that were
      // written before the failure are real IndexedDB rows, so they still have
      // to surface: go through the shared throttle path (invalidate + refresh).
      syncActiveRef.current = false;
      scheduleInvalidateAndRefresh();
    };
    db.files.hook("creating", onFilesChanged);
    db.files.hook("updating", onFilesChanged);
    db.files.hook("deleting", onFilesChanged);
    // Metadata writes (title/artist parsed async after upload) must reach the
    // index too: putCacheEntry/setCache put one row, fetchPipeline puts rows,
    // LRU evict deletes one row, wipePersistedMetadataCache clear() chunks
    // into per-row deletes — every path fires one of the hooks below.
    db.metadataCache.hook("creating", onFilesChanged);
    db.metadataCache.hook("updating", onFilesChanged);
    db.metadataCache.hook("deleting", onFilesChanged);
    const telegramTracksTable = db.telegramTracks as
      typeof db.telegramTracks | undefined;
    const telegramScansTable = db.telegramScans as
      typeof db.telegramScans | undefined;
    if (telegramTracksTable) {
      telegramTracksTable.hook("creating", onFilesChanged);
      telegramTracksTable.hook("updating", onFilesChanged);
      telegramTracksTable.hook("deleting", onFilesChanged);
    }
    if (telegramScansTable) {
      telegramScansTable.hook("creating", onFilesChanged);
      telegramScansTable.hook("updating", onFilesChanged);
      telegramScansTable.hook("deleting", onFilesChanged);
    }
    window.addEventListener(PRO_SYNC_PROGRESS_EVENT, onProSyncProgress);
    window.addEventListener(PRO_SYNC_COMPLETE_EVENT, onProSyncComplete);
    window.addEventListener(PRO_SYNC_ERROR_EVENT, onProSyncError);

    return () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (invalidateTimerRef.current !== null) {
        clearTimeout(invalidateTimerRef.current);
        invalidateTimerRef.current = null;
      }
      db.files.hook("creating").unsubscribe(onFilesChanged);
      db.files.hook("updating").unsubscribe(onFilesChanged);
      db.files.hook("deleting").unsubscribe(onFilesChanged);
      db.metadataCache.hook("creating").unsubscribe(onFilesChanged);
      db.metadataCache.hook("updating").unsubscribe(onFilesChanged);
      db.metadataCache.hook("deleting").unsubscribe(onFilesChanged);
      if (telegramTracksTable) {
        telegramTracksTable.hook("creating").unsubscribe(onFilesChanged);
        telegramTracksTable.hook("updating").unsubscribe(onFilesChanged);
        telegramTracksTable.hook("deleting").unsubscribe(onFilesChanged);
      }
      if (telegramScansTable) {
        telegramScansTable.hook("creating").unsubscribe(onFilesChanged);
        telegramScansTable.hook("updating").unsubscribe(onFilesChanged);
        telegramScansTable.hook("deleting").unsubscribe(onFilesChanged);
      }
      window.removeEventListener(PRO_SYNC_PROGRESS_EVENT, onProSyncProgress);
      window.removeEventListener(PRO_SYNC_COMPLETE_EVENT, onProSyncComplete);
      window.removeEventListener(PRO_SYNC_ERROR_EVENT, onProSyncError);
      executor.terminate();
      if (executorRef.current === executor) executorRef.current = null;
    };
  }, []);

  // Root ids derived from the CONTENT key, not the caller's array identity: a
  // caller that builds the array inline on every render must not make the
  // dispatch effect re-fire (that would bump the requestId per render forever).
  const postedRootIds = useMemo(
    () =>
      rootsKey === "" ? [] : rootsKey.split(IDENTITY_SEPARATOR).filter(Boolean),
    [rootsKey],
  );

  // The exact frame posted for this identity. Memoized on its content so the
  // dispatch effect depends on ONE stable object instead of reaching into
  // `context` (which callers re-create per render).
  const dispatchFrame = useMemo(
    () => ({
      query,
      limit,
      // Same value the identity above uses, so the index scope and the result
      // identity can never disagree about the owner.
      userEmail: accountEmail,
      context: {
        mode: context.mode,
        rootIds: postedRootIds,
        ...(context.currentFolderId !== undefined
          ? { currentFolderId: context.currentFolderId }
          : {}),
        sortField: context.sortField,
        sortDir: context.sortDir,
      },
    }),
    [
      query,
      limit,
      accountEmail,
      postedRootIds,
      context.mode,
      context.currentFolderId,
      context.sortField,
      context.sortDir,
    ],
  );

  // Keep the async-facing mirror of the lifecycle current. Declared BEFORE the
  // dispatch effect so it commits first: by the time the debounce timer can
  // post a frame, the ref already carries the lifecycle of this render.
  useEffect(() => {
    lifecycleRef.current = { identity, epoch: epochForRender };
  }, [identity, epochForRender]);

  // Debounced query dispatch. Empty queries short-circuit: nothing reaches
  // the executor, and the returned hits derive to [] (normal listing) — the
  // requestId bump drops any still-in-flight response from a previous query.
  // The identity (query/account/mode/roots/folder/sort) rides on every frame;
  // the effect re-runs when it changes so a mode/sort switch re-queries
  // WITHOUT the user retyping.
  //
  // The requestId bump happens IMMEDIATELY on an identity change (not inside
  // the debounce timer): a stale response that lands during the debounce
  // window must be dropped by requestId, and the identity bound to the
  // previous dispatch no longer matches the render-time identity anyway.
  useEffect(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    // Read at refresh-scheduling time by the subscription effect, so a write
    // that lands after the query was cleared still only invalidates.
    queryRef.current = dispatchFrame.query;
    latestRequestIdRef.current += 1;
    if (dispatchFrame.query.trim() === "") return;
    const requestId = latestRequestIdRef.current;
    // Snapshot the lifecycle at dispatch time: the response must be bound to
    // the identity+epoch it was produced for, not to whatever is current when
    // the message happens to arrive.
    const scheduledIdentity = lifecycleRef.current.identity;
    const scheduledEpoch = lifecycleRef.current.epoch;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      const executor = executorRef.current;
      if (executor === null) return; // unmounted before the debounce elapsed
      inFlightRef.current = {
        requestId,
        identity: scheduledIdentity,
        epoch: scheduledEpoch,
      };
      executor.post({
        type: "query",
        requestId,
        ...dispatchFrame,
      });
    }, DEBOUNCE_MS);
    // `refreshTick` re-runs this effect for the SAME identity when the index
    // changed: new requestId, same identity+epoch — the previous hits stay
    // exposed until the refreshed response replaces them (no flicker), and the
    // stale response guard drops any older in-flight answer.
  }, [identity, dispatchFrame, refreshTick]);

  // Render-derived exposure rule: a result is only visible while it belongs to
  // BOTH the identity and the epoch being rendered. Returning to an earlier
  // identity (clear -> retype, scope round-trip) yields a fresh epoch, so the
  // old hits stay hidden until the new request answers — no effect, no
  // debounce, no round-trip.
  // ONE exposure predicate for hits AND cap bookkeeping: a stored result is
  // visible only while it belongs to BOTH the identity and the epoch being
  // rendered, so a stale frame's counts are structurally unable to reach the
  // view.
  const exposed =
    result !== null &&
    result.identity === identity &&
    result.epoch === epochForRender
      ? result
      : null;
  const hits = exposed?.hits ?? [];
  // An empty query has no result set at all, so it reports no cap bookkeeping
  // either (the normal listing is not a search result).
  const totalMatches = query.trim() === "" ? undefined : exposed?.totalMatches;
  const truncated = query.trim() === "" ? false : exposed?.truncated === true;
  // Status uses the SAME identity+epoch exposure predicate as `hits`: a
  // settlement only counts for the lifecycle being rendered, so a response
  // that answers an older request can never end the current one's pending
  // state. A non-empty query with no matching settlement reads "pending".
  const status: SearchStatus =
    query.trim() === ""
      ? "idle"
      : settled !== null &&
          settled.identity === identity &&
          settled.epoch === epochForRender
        ? settled.status
        : "pending";
  return {
    hits: query.trim() === "" ? [] : hits,
    status,
    totalMatches,
    truncated,
  };
}
