import "fake-indexeddb/auto";
import { vi } from "vitest";
import { db, type DriveFile } from "../db/db";
import { handleWorkerMessage } from "./proSync.worker";
import { getMediaListChains, type MediaListChainId } from "../utils/audioQuery";

export const FIXTURE_EMAIL = "sync-owner@example.com";

export const START_PAGE_TOKEN_KEY_LOCAL = "startPageToken";

export function audioFileRow(id: string): Record<string, unknown> {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parents: ["root"],
    size: "10",
    modifiedTime: "2026-01-01T00:00:00.000Z",
  };
}

export async function resetSyncTables(): Promise<void> {
  await db.files.clear();
  await db.syncState.clear();
}

export function stubSelfWithTokenReply(freshToken: string): Array<{ type: string }> {
  const posted: Array<{ type: string }> = [];
  vi.stubGlobal("self", {
    postMessage: (msg: { type: string }) => {
      posted.push(msg);
      if (msg.type === "TOKEN_EXPIRED") {
        setTimeout(() => {
          void handleWorkerMessage({
            data: { type: "token", token: freshToken },
          } as MessageEvent);
        }, 0);
      }
    },
  });
  return posted;
}

export function stubSelfWithRefreshFailedReply(): Array<{ type: string }> {
  const posted: Array<{ type: string }> = [];
  vi.stubGlobal("self", {
    postMessage: (msg: { type: string }) => {
      posted.push(msg);
      if (msg.type === "TOKEN_EXPIRED") {
        setTimeout(() => {
          void handleWorkerMessage({
            data: { type: "refresh_failed" },
          } as MessageEvent);
        }, 0);
      }
    },
  });
  return posted;
}

export type FullSyncReply = () => Response;

export const FULL_SYNC_CHAIN_BY_QUERY = new Map(
  getMediaListChains().map((chain) => [chain.query, chain.id]),
);

export function fullSyncChainId(url: URL): MediaListChainId | undefined {
  return FULL_SYNC_CHAIN_BY_QUERY.get(url.searchParams.get("q") ?? "");
}

export function stubFullSyncRoutes(
  routes: Partial<Record<MediaListChainId, FullSyncReply[]>>,
  options: {
    startToken?: string;
    freshToken?: string;
    /** Verdict of the completion sweep's `files.get` confirmation. */
    confirm?: (id: string) => Response;
  } = {},
) {
  const posted: Array<{ type: string }> = [];
  const { startToken = "start-1", freshToken } = options;
  vi.stubGlobal("self", {
    postMessage: (msg: { type: string }) => {
      posted.push(msg);
      if (freshToken !== undefined && msg.type === "TOKEN_EXPIRED") {
        setTimeout(() => {
          void handleWorkerMessage({
            data: { type: "token", token: freshToken },
          } as MessageEvent);
        }, 0);
      }
    },
  });

  const queues = new Map<MediaListChainId, FullSyncReply[]>();
  for (const chain of getMediaListChains()) {
    const queue = routes[chain.id];
    if (queue !== undefined) queues.set(chain.id, [...queue]);
  }

  const fetchMock = vi.fn().mockImplementation((input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/startPageToken")) {
      return Promise.resolve(
        new Response(JSON.stringify({ startPageToken: startToken }), {
          status: 200,
        }),
      );
    }
    // Completion-sweep confirmation: `GET /files/{id}?fields=...`. The default
    // verdict is 404 ("the file is gone"), which is what a cleanup test expects
    // for a row no listing returned. A test that needs another verdict (e.g.
    // Drive still reporting the file) routes it through `options.confirm`.
    const fileResource = /\/files\/([^/]+)$/.exec(url.pathname);
    if (fileResource?.[1] !== undefined) {
      return Promise.resolve(
        options.confirm?.(decodeURIComponent(fileResource[1])) ??
          new Response("{}", { status: 404 }),
      );
    }
    const chainId = fullSyncChainId(url);
    const reply =
      chainId === undefined ? undefined : queues.get(chainId)?.shift();
    return Promise.resolve(
      reply
        ? reply()
        : new Response(JSON.stringify({ files: [] }), { status: 200 }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { posted, fetchMock };
}

export const WIRE_EMAIL = "user-a@x";

export function ownedRow(id: string): DriveFile {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parentId: "root",
    size: 10,
    trashed: false,
    isFolder: false,
    userEmail: WIRE_EMAIL,
  };
}

export const DELTA_OWNER = "delta-owner@example.com";

export const OTHER_DELTA_OWNER = "other-delta@example.com";

export function postedCount(posted: Array<{ type: string }>, type: string): number {
  return posted.filter((m) => m.type === type).length;
}

export function deltaFileChange(id: string, name: string, mimeType = "audio/mpeg") {
  return {
    fileId: id,
    file: { id, name, mimeType, parents: ["root"] },
  };
}

export function deltaFolderChange(id: string, name: string) {
  return {
    fileId: id,
    file: {
      id,
      name,
      mimeType: "application/vnd.google-apps.folder",
      parents: ["root"],
    },
  };
}

export async function primeWorkerToken(token: string): Promise<void> {
  await handleWorkerMessage({
    data: { type: "token", token },
  } as MessageEvent);
}

export function seedTokenRow(id: string, name: string, email: string) {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId: "root",
    size: 1,
    trashed: false,
    isFolder: false,
    userEmail: email,
  };
}

export const ABORT_OWNER = "abort-owner@example.com";

export const LOCK_OWNER = "lock-owner@example.com";

export function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
