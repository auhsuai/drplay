import { vi } from "vitest";
import { buildSearchIndex, queryIndexWithStats } from "../searchEngine";
import type { SearchHit } from "../searchEngine";
import type {
  SearchQueryContext,
  SearchWorkerDeps,
  SearchWorkerRequest,
  SearchWorkerResponse,
} from "./index";
import type {
  DriveFile,
  MetadataCacheRow,
  PlayCountRow,
  RecentTrackRow,
  TelegramTrackRow,
} from "../../db/db";
import type { CachedMetadata } from "../../utils/metadata";

export const ROOT_ID = "root";

export const defaultContext = {
  mode: "global" as const,
  rootIds: ["root"],
  sortField: "relevance" as const,
  sortDir: "desc" as const,
  filterLanguage: "en" as const,
};

export function makeFile(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    mimeType?: string;
    userEmail?: string;
    parentId?: string;
  } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: opts.mimeType ?? "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    userEmail: opts.userEmail ?? "default", // compound PK part (schema v10)
  };
}

export interface TestDeps extends SearchWorkerDeps {
  posts: SearchWorkerResponse[];
  buildSpy: ReturnType<typeof vi.fn>;
  querySpy: ReturnType<typeof vi.fn>;
}

export function makeDeps(
  opts: {
    files?: DriveFile[];
    metaRows?: MetadataCacheRow[];
    telegramRows?: TelegramTrackRow[];
    playCounts?: PlayCountRow[];
    recentTracks?: RecentTrackRow[];
    buildImpl?: SearchWorkerDeps["build"];
    queryImpl?: SearchWorkerDeps["query"];
  } = {},
): TestDeps {
  const posts: SearchWorkerResponse[] = [];
  const buildSpy = vi.fn(
    opts.buildImpl ??
      ((
        files: DriveFile[],
        meta: ReadonlyMap<string, CachedMetadata>,
        telegramTracks?: readonly TelegramTrackRow[],
        history?: Parameters<typeof buildSearchIndex>[3],
      ) => buildSearchIndex(files, meta, telegramTracks, history)),
  );
  const querySpy = vi.fn(opts.queryImpl ?? queryIndexWithStats);
  return {
    db: {
      files: { toArray: () => Promise.resolve(opts.files ?? []) },
      metadataCache: { toArray: () => Promise.resolve(opts.metaRows ?? []) },
      telegramTracks: {
        toArray: () => Promise.resolve(opts.telegramRows ?? []),
      },
      playCounts: {
        toArray: () => Promise.resolve(opts.playCounts ?? []),
      },
      recentTracks: {
        toArray: () => Promise.resolve(opts.recentTracks ?? []),
      },
    },
    build: buildSpy,
    query: querySpy,
    post: (r) => {
      posts.push(r);
    },
    posts,
    buildSpy,
    querySpy,
  };
}

export function hitsOf(posts: SearchWorkerResponse[]): SearchHit[] {
  let last: SearchHit[] = [];
  for (const p of posts) {
    if (p.type === "results") last = p.hits;
  }
  return last;
}

export function firstResult(
  posts: SearchWorkerResponse[],
): SearchWorkerResponse {
  const r = posts[0];
  if (r === undefined) throw new Error("no response posted");
  return r;
}

export function queryFrame(
  requestId: number,
  query: string,
  userEmail = "default",
  context: SearchQueryContext = defaultContext,
): SearchWorkerRequest {
  return { type: "query", requestId, query, limit: 10, userEmail, context };
}
