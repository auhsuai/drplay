import { act } from "@testing-library/react";
import { vi } from "vitest";
import type { DriveFile } from "../../db/db";
import type { SearchHit } from "../../search/searchEngine";
import type {
  SearchWorkerRequest,
  SearchWorkerResponse,
} from "../../search/search.worker";
import { createSearchExecutor, type SearchExecutor } from "./index";
import type { useSearchWorker } from "./index";

export const FAKE_TIMERS_TOFAKE = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
] as const;

export const ROOT_ID = "root";

// Every query frame needs a scope now (fail-closed wire, FIX 1/B2); module
// level so its identity never changes between renders of the same test.
export const DEFAULT_CTX = {
  mode: "global" as const,
  rootIds: [ROOT_ID],
  sortField: "relevance" as const,
  sortDir: "desc" as const,
  filterLanguage: "en" as const,
};

export function makeFile(
  id: string,
  name: string,
  opts: { isFolder?: boolean; mimeType?: string; parentId?: string } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: opts.mimeType ?? "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default", // compound PK part (schema v10)
  };
}

export function makeHit(id: string, name: string, score: number): SearchHit {
  return {
    id,
    score,
    name,
    isFolder: false,
    title: name.replace(/\.[^.]+$/, ""),
    artist: null,
    parentId: ROOT_ID,
    mimeType: "audio/mpeg",
  };
}

// Deterministic executor stand-in: records posted messages and exposes the
// onResponse listener for manual, out-of-order response dispatch.
export interface FakeExecutor extends SearchExecutor {
  posted: SearchWorkerRequest[];
  responders: Array<(r: SearchWorkerResponse) => void>;
  terminateSpy: ReturnType<typeof vi.fn>;
}

export function createFakeExecutor(): FakeExecutor {
  const posted: SearchWorkerRequest[] = [];
  const responders: Array<(r: SearchWorkerResponse) => void> = [];
  const terminateSpy = vi.fn();
  return {
    posted,
    responders,
    terminateSpy,
    post: (msg) => {
      posted.push(msg);
    },
    onResponse: (listener) => {
      responders.push(listener);
    },
    terminate: terminateSpy,
  };
}

export function respond(
  fake: FakeExecutor,
  response: SearchWorkerResponse,
): void {
  const listener = fake.responders[0];
  if (listener === undefined)
    throw new Error("no onResponse listener registered");
  listener(response);
}

// jsdom has no Worker: install a constructor stand-in so the REAL
// createWorkerExecutor path (not the inline fallback) can be driven directly.
export interface FakeWorkerInstance {
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
}

export function installFakeWorker(): {
  instances: FakeWorkerInstance[];
  WorkerCtor: ReturnType<typeof vi.fn>;
} {
  const instances: FakeWorkerInstance[] = [];
  const WorkerCtor = vi.fn(function () {
    const instance: FakeWorkerInstance = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage: vi.fn(),
      terminate: vi.fn(),
    };
    instances.push(instance);
    return instance;
  });
  vi.stubGlobal("Worker", WorkerCtor);
  return { instances, WorkerCtor };
}

// Advances faked timers and then flushes leftover microtasks (Dexie chains
// that settle on real setImmediate) so inline-path state updates land inside
// act.
export async function flush(ms = 250): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

export function makeContext(
  overrides: Partial<Parameters<typeof useSearchWorker>[2]> = {},
): Parameters<typeof useSearchWorker>[2] {
  return {
    mode: overrides.mode ?? "global",
    rootIds: overrides.rootIds ?? ["root"],
    sortField: overrides.sortField ?? "relevance",
    sortDir: overrides.sortDir ?? "desc",
    filterLanguage: overrides.filterLanguage ?? "en",
    ...(overrides.currentFolderId !== undefined
      ? { currentFolderId: overrides.currentFolderId }
      : {}),
    ...(overrides.rootNames !== undefined
      ? { rootNames: overrides.rootNames }
      : {}),
    ...(overrides.rootSources !== undefined
      ? { rootSources: overrides.rootSources }
      : {}),
  };
}

export const INVALIDATE_MS = 300;
export const DEBOUNCE_MS = 150;

// The refresh is deliberately TWO windows: the 300ms trailing coalescer
// (invalidate lands here) and then the ordinary 150ms dispatch debounce for
// the re-posted query. Flush both, plus the inline rebuild round-trip.
export async function flushRefresh(extra = 0): Promise<void> {
  await flush(INVALIDATE_MS + 50);
  await flush(DEBOUNCE_MS + 50 + extra);
  await flush(200);
}

export function postCount(
  fake: FakeExecutor,
  type: SearchWorkerRequest["type"],
): number {
  return fake.posted.filter((m) => m.type === type).length;
}

// Records the frames posted through a REAL executor (jsdom: the inline one)
// and forwards them, so a single test can assert BOTH the invalidate/query
// sequence AND the actual search hits.
export function createRecordingExecutor(): FakeExecutor {
  const delegate = createSearchExecutor();
  const posted: SearchWorkerRequest[] = [];
  const responders: Array<(r: SearchWorkerResponse) => void> = [];
  const terminateSpy = vi.fn();
  return {
    posted,
    responders,
    terminateSpy,
    post: (msg) => {
      posted.push(msg);
      delegate.post(msg);
    },
    onResponse: (listener) => {
      responders.push(listener);
      delegate.onResponse(listener);
    },
    terminate: () => {
      terminateSpy();
      delegate.terminate();
    },
  };
}
