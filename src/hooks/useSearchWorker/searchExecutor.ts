import { captureError } from "../../utils/errorLog";
import {
  buildSearchIndex,
  queryIndexWithStats,
} from "../../search/searchEngine";
import {
  handleSearchWorkerMessage,
  isSearchWorkerResponse,
  type SearchWorkerDeps,
  type SearchWorkerResponse,
} from "../../search/search.worker";
import { db } from "../../db/db";
import { WORKER_CRASHED_MESSAGE } from "./constants";
import type { SearchExecutor } from "./types";

function createWorkerInstance(): Worker | null {
  try {
    return new Worker(
      new URL("../../search/search.worker/index.ts", import.meta.url),
      {
        type: "module",
      },
    );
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
      playCounts: db.playCounts,
      recentTracks: db.recentTracks,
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

export function createExecutor(): SearchExecutor {
  return executorFactory();
}
