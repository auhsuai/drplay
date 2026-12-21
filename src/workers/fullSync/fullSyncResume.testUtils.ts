import "fake-indexeddb/auto";
import { vi } from "vitest";
import { db } from "../../db/db";
import { getMediaListChains, type MediaListChainId } from "../../utils/audioQuery";
import { handleWorkerMessage } from "../proSync.worker";
import { START_PAGE_TOKEN_KEY } from "../syncState";

export const EMAIL = "resume-owner@example.com";

export const CHAIN_BY_QUERY = new Map(
  getMediaListChains().map((chain) => [chain.query, chain.id]),
);

export type QueuedReply = () => Response | Promise<Response>;

export function chainIdOf(url: URL): MediaListChainId | undefined {
  return CHAIN_BY_QUERY.get(url.searchParams.get("q") ?? "");
}

export function audioRow(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parents: ["root"],
    size: "10",
    modifiedTime: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

export function jsonPage(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function resetSyncTables(): Promise<void> {
  await db.files.clear();
  await db.syncState.clear();
}

export interface Harness {
  posted: Array<{ type: string }>;
  requests: Array<{
    chain: MediaListChainId | undefined;
    pageToken: string | null;
  }>;
  /** Pathname of every request, so "the delta endpoint was never called" is assertable. */
  paths: string[];
  startPageTokenRequests: () => number;
  resetRequests: () => void;
  /** Adds replies to a chain's queue (e.g. between two passes of a resume). */
  queue: (chain: MediaListChainId, replies: QueuedReply[]) => void;
}

export function stubFullSync(
  routes: Partial<Record<MediaListChainId, QueuedReply[]>>,
  startToken = "start-1",
  confirm?: (fileId: string) => Response,
): Harness {
  const posted: Array<{ type: string }> = [];
  const requests: Array<{
    chain: MediaListChainId | undefined;
    pageToken: string | null;
  }> = [];
  const paths: string[] = [];
  const startTokenCalls = { count: 0 };
  const queues = new Map<MediaListChainId, QueuedReply[]>();
  for (const chain of getMediaListChains()) {
    const queue = routes[chain.id];
    if (queue !== undefined) queues.set(chain.id, [...queue]);
  }

  vi.stubGlobal("self", {
    postMessage: (msg: { type: string }) => {
      posted.push(msg);
    },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((input: string) => {
      const url = new URL(input);
      paths.push(url.pathname);
      if (url.pathname.endsWith("/startPageToken")) {
        startTokenCalls.count += 1;
        return Promise.resolve(jsonPage({ startPageToken: startToken }));
      }
      // Completion-sweep confirmation: `GET /files/{id}`. Without an explicit
      // verdict the reply is a 200 that proves nothing, so the sweep keeps the
      // row (the behaviour older tests rely on).
      const fileResource = /\/files\/([^/]+)$/.exec(url.pathname);
      if (fileResource?.[1] !== undefined) {
        return Promise.resolve(
          confirm?.(decodeURIComponent(fileResource[1])) ??
            jsonPage({ files: [] }),
        );
      }
      const chain = chainIdOf(url);
      const pageToken = url.searchParams.get("pageToken");
      requests.push({ chain, pageToken });
      const next = chain === undefined ? undefined : queues.get(chain)?.shift();
      return Promise.resolve(next ? next() : jsonPage({ files: [] }));
    }),
  );

  return {
    posted,
    requests,
    paths,
    startPageTokenRequests: () => startTokenCalls.count,
    resetRequests: () => {
      requests.length = 0;
      paths.length = 0;
      startTokenCalls.count = 0;
    },
    queue: (chain, replies) => {
      const existing = queues.get(chain);
      if (existing === undefined) queues.set(chain, [...replies]);
      else existing.push(...replies);
    },
  };
}

export async function primeWorkerToken(token: string): Promise<void> {
  await handleWorkerMessage({
    data: { type: "token", token },
  } as MessageEvent);
}

export function countPosted(posted: Array<{ type: string }>, type: string): number {
  return posted.filter((msg) => msg.type === type).length;
}

export function requestsFor(
  harness: Harness,
  chain: MediaListChainId,
): Array<string | null> {
  return harness.requests
    .filter((request) => request.chain === chain)
    .map((request) => request.pageToken);
}

export async function storedMetaToken(): Promise<string | undefined> {
  return (await db.syncState.get(START_PAGE_TOKEN_KEY))?.value as
    string | undefined;
}
