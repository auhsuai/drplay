import { db } from "../db/db";
import type { BreadcrumbItem } from "../types";
import { getActiveAccountId } from "./activeAccount";
import { getFileParents, getFileName } from "./driveApi";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "./driveConstants";
import { captureError } from "./errorLog";
import type { RootFolder } from "./rootFolders";
import {
  parseTelegramTopicFolderId,
  telegramRootId,
} from "./telegramTrackMapping";
import {
  HHPANDA_ROOT_ID,
  isHhpandaSyntheticId,
  parseHhpandaShowFolderId,
} from "./hhpandaRoot";
import {
  parseStpShowFolderId,
  STP_ROOT_ID,
} from "./sieutamphimRoot";
import {
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
  SOURCE3_ROOT_ID,
} from "./source3Root";
import {
  isSportsSyntheticId,
  parseSportsMatchFolderId,
  SPORTS_ROOT_ID,
} from "./sportsRoot";

const ANCESTRY_MODULE = "folderAncestry";
const HISTORY_WALK_LIMIT = 20;

export interface FolderAncestryDriveLookups {
  fetchParentId: (
    folderId: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  fetchFolderName: (
    folderId: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
}

export interface ResolveFolderAncestryOptions {
  folderId: string;
  /** Known direct parent from the search hit (may be absent/empty). */
  parentId?: string | undefined;
  rootFolders: readonly RootFolder[];
  /** Legacy/stored app root boundary when no multi-root list is configured. */
  legacyRootId?: string | undefined;
  /** Label used for the single-root / legacy boundary. */
  singleRootLabel?: string | undefined;
  lookups?: FolderAncestryDriveLookups | undefined;
  signal?: AbortSignal | undefined;
}

export interface FolderAncestryResult {
  history: BreadcrumbItem[];
  complete: boolean;
}

function nonEmptyId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function classifyError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException || err instanceof Error) &&
    err.name === "AbortError"
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
}

/** Safe root-only breadcrumb prefix, used whenever ancestry is incomplete. */
export function folderBoundaryHistory(
  rootFolders: readonly RootFolder[],
  legacyRootId?: string | null,
  singleRootLabel: string = MY_DRIVE_TAB,
): BreadcrumbItem[] {
  if (rootFolders.length > 1) {
    return [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }];
  }
  const configuredRoot = rootFolders[0];
  const boundaryId =
    configuredRoot?.id ?? nonEmptyId(legacyRootId) ?? ROOT_FOLDER_ID;
  return [{ id: boundaryId, name: singleRootLabel }];
}

async function readMirrorRow(
  ownerEmail: string,
  folderId: string,
): Promise<{ name?: string; parentId?: string } | null> {
  try {
    const row = await db.files.get([ownerEmail, folderId]);
    if (!row) return null;
    const parentId = nonEmptyId(row.parentId);
    return {
      name: row.name,
      ...(parentId !== undefined ? { parentId } : {}),
    };
  } catch (err: unknown) {
    await captureError({
      level: "warn",
      source: ANCESTRY_MODULE,
      message: `mirror-read-failed (folderId=${folderId}): ${classifyError(err)}`,
    });
    return null;
  }
}

async function fetchDriveParent(
  folderId: string,
  lookups: FolderAncestryDriveLookups | undefined,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (!lookups) return undefined;
  throwIfAborted(signal);
  try {
    const parentId = nonEmptyId(await lookups.fetchParentId(folderId, signal));
    return parentId === folderId ? undefined : parentId;
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    await captureError({
      level: "warn",
      source: ANCESTRY_MODULE,
      message: `drive-parent-failed (folderId=${folderId}): ${classifyError(err)}`,
    });
  }
  return undefined;
}

async function fetchDriveName(
  folderId: string,
  lookups: FolderAncestryDriveLookups | undefined,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (!lookups) return undefined;
  throwIfAborted(signal);
  try {
    const name = await lookups.fetchFolderName(folderId, signal);
    return name !== undefined && name.trim() !== "" ? name : undefined;
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    await captureError({
      level: "warn",
      source: ANCESTRY_MODULE,
      message: `drive-name-failed (folderId=${folderId}): ${classifyError(err)}`,
    });
    return undefined;
  }
}

/**
 * Resolve the real breadcrumb trail (WITHOUT the target folder itself) for a
 * folder opened from search. Walks configured roots first, then the local
 * mirror, then optional Drive API lookups for missing links. Incomplete chains
 * fall back to the root boundary ONLY — never to the currently open folder as
 * a fabricated parent.
 */
export async function resolveFolderAncestry(
  options: ResolveFolderAncestryOptions,
): Promise<FolderAncestryResult> {
  const { folderId, rootFolders, lookups, signal } = options;
  const isMultiRoot = rootFolders.length > 1;
  const singleRootLabel = options.singleRootLabel ?? MY_DRIVE_TAB;
  const legacyRootId = nonEmptyId(options.legacyRootId);
  const boundary = (): BreadcrumbItem[] =>
    folderBoundaryHistory(rootFolders, legacyRootId, singleRootLabel);
  const findRoot = (id: string): RootFolder | undefined =>
    rootFolders.find((root) => root.id === id);

  const targetRoot = findRoot(folderId);
  if (targetRoot) {
    return {
      history: isMultiRoot
        ? [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }]
        : [],
      complete: true,
    };
  }

  const hhpandaShowSlug = parseHhpandaShowFolderId(folderId);
  if (hhpandaShowSlug !== null) {
    const root = rootFolders.find(
      (candidate) =>
        candidate.id === HHPANDA_ROOT_ID || candidate.source === "hhpanda",
    );
    if (root === undefined) return { history: boundary(), complete: false };
    return {
      history: isMultiRoot
        ? [
            { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
            { id: root.id, name: root.name },
          ]
        : [{ id: root.id, name: root.name }],
      complete: true,
    };
  }
  const stpShowSlug = parseStpShowFolderId(folderId);
  if (stpShowSlug !== null) {
    const root = rootFolders.find(
      (candidate) =>
        candidate.id === STP_ROOT_ID || candidate.source === "sieutamphim",
    );
    if (root === undefined) return { history: boundary(), complete: false };
    return {
      history: isMultiRoot
        ? [
            { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
            { id: root.id, name: root.name },
          ]
        : [{ id: root.id, name: root.name }],
      complete: true,
    };
  }
  const source3ShowId = parseSource3ShowFolderId(folderId);
  if (source3ShowId !== null) {
    const root = rootFolders.find(
      (candidate) =>
        candidate.id === SOURCE3_ROOT_ID || candidate.source === "source3",
    );
    if (root === undefined) return { history: boundary(), complete: false };
    return {
      history: isMultiRoot
        ? [
            { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
            { id: root.id, name: root.name },
          ]
        : [{ id: root.id, name: root.name }],
      complete: true,
    };
  }
  const source3Server = parseSource3ServerFolderId(folderId);
  if (source3Server !== null) {
    const root = rootFolders.find(
      (candidate) =>
        candidate.id === SOURCE3_ROOT_ID || candidate.source === "source3",
    );
    if (root === undefined) return { history: boundary(), complete: false };
    return {
      history: isMultiRoot
        ? [
            { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
            { id: root.id, name: root.name },
          ]
        : [{ id: root.id, name: root.name }],
      complete: true,
    };
  }
  const sportsMatchId = parseSportsMatchFolderId(folderId);
  if (sportsMatchId !== null) {
    const root = rootFolders.find(
      (candidate) =>
        candidate.id === SPORTS_ROOT_ID || candidate.source === "sports",
    );
    if (root === undefined) return { history: boundary(), complete: false };
    return {
      history: isMultiRoot
        ? [
            { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
            { id: root.id, name: root.name },
          ]
        : [{ id: root.id, name: root.name }],
      complete: true,
    };
  }
  if (isSportsSyntheticId(folderId)) {
    return { history: boundary(), complete: false };
  }
  if (isHhpandaSyntheticId(folderId)) {
    return { history: boundary(), complete: false };
  }

  const ownerEmail = getActiveAccountId();
  const history: BreadcrumbItem[] = [];
  const visited = new Set<string>([folderId]);
  let currentId = folderId;
  let knownParent = nonEmptyId(options.parentId);
  if (knownParent === folderId) knownParent = undefined;
  let complete = false;
  let remaining = HISTORY_WALK_LIMIT;

  while (remaining > 0) {
    remaining -= 1;
    throwIfAborted(signal);

    let nextParent = knownParent;
    if (nextParent === undefined) {
      const row = await readMirrorRow(ownerEmail, currentId);
      nextParent = row?.parentId;
    }
    if (nextParent === undefined) {
      nextParent = await fetchDriveParent(currentId, lookups, signal);
    }
    if (nextParent === undefined) break;

    const parentRoot = findRoot(nextParent);
    if (parentRoot) {
      if (isMultiRoot) {
        history.unshift({ id: parentRoot.id, name: parentRoot.name });
        history.unshift({ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME });
      } else {
        history.unshift({ id: parentRoot.id, name: singleRootLabel });
      }
      complete = true;
      break;
    }

    if (nextParent === VIRTUAL_ROOT_ID) {
      if (isMultiRoot) {
        history.unshift({ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME });
      }
      complete = true;
      break;
    }

    if (
      nextParent === ROOT_FOLDER_ID ||
      (legacyRootId !== undefined && nextParent === legacyRootId)
    ) {
      history.unshift({ id: nextParent, name: singleRootLabel });
      complete = true;
      break;
    }

    if (nextParent === currentId || visited.has(nextParent)) break;
    visited.add(nextParent);

    const parentRow = await readMirrorRow(ownerEmail, nextParent);
    let parentName = parentRow?.name;
    if (parentName === undefined) {
      parentName = await fetchDriveName(nextParent, lookups, signal);
    }
    if (parentName === undefined) break;

    history.unshift({ id: nextParent, name: parentName });
    currentId = nextParent;
    knownParent = parentRow?.parentId;
    if (knownParent === nextParent) knownParent = undefined;
  }

  return complete
    ? { history, complete: true }
    : { history: boundary(), complete: false };
}

export const FOLDER_PATH_SEPARATOR = " / ";
const TELEGRAM_ID_PREFIX = "telegram-";

export interface FolderPathResolverOptions {
  rootFolders: readonly RootFolder[];
  /** Legacy/stored app root boundary when no multi-root list is configured. */
  legacyRootId?: string | undefined;
  /** Label used for the single-root / legacy boundary. */
  singleRootLabel?: string | undefined;
  /** Label used above configured roots when more than one root is configured. */
  virtualRootLabel?: string | undefined;
  lookups?: FolderAncestryDriveLookups | undefined;
  /** Account whose db.files mirror rows are read. Defaults to the active id. */
  ownerEmail?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface FolderPathResolver {
  /**
   * Resolve the full folder path from the root boundary down to `folderId`
   * (inclusive), joined by " / ". Returns undefined when the chain cannot be
   * completed (missing row/parent, cycle, depth limit) so callers hide the
   * path instead of rendering a partial or fabricated one.
   */
  resolveFolderPath: (folderId: string) => Promise<string | undefined>;
}

interface FolderInfo {
  name?: string | undefined;
  parentId?: string | undefined;
}

function nonEmptyName(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function joinFolderPathSegments(
  segments: readonly string[],
): string | undefined {
  const cleaned = segments
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  return cleaned.length > 0 ? cleaned.join(FOLDER_PATH_SEPARATOR) : undefined;
}

/**
 * Cached folder-chain resolver for file/search rows. Reuses mirror rows and
 * resolved paths per folder id so a result set sharing folders does not repeat
 * Dexie reads or Drive lookups. All Drive API gaps are optional via `lookups`;
 * Telegram ids never hit the Drive API. Errors from mirror/Drive calls are
 * logged and degrade to "no path"; abort propagates as AbortError.
 */
export function createFolderPathResolver(
  options: FolderPathResolverOptions,
): FolderPathResolver {
  const isMultiRoot = options.rootFolders.length > 1;
  const singleRootLabel = nonEmptyName(options.singleRootLabel) ?? MY_DRIVE_TAB;
  const virtualRootLabel =
    nonEmptyName(options.virtualRootLabel) ?? VIRTUAL_ROOT_NAME;
  const legacyRootId = nonEmptyId(options.legacyRootId);
  const ownerEmail = nonEmptyId(options.ownerEmail) ?? getActiveAccountId();
  const rootById = new Map(
    options.rootFolders.map((root) => [root.id, root] as const),
  );
  const folderInfoCache = new Map<string, Promise<FolderInfo | null>>();
  const folderPathCache = new Map<string, Promise<string | undefined>>();

  const rootBoundaryHead = (rootName: string): string[] =>
    isMultiRoot ? [virtualRootLabel, rootName] : [rootName];

  const readFolderInfo = (folderId: string): Promise<FolderInfo | null> => {
    const cached = folderInfoCache.get(folderId);
    if (cached !== undefined) return cached;
    const promise = (async (): Promise<FolderInfo | null> => {
      const row = await readMirrorRow(ownerEmail, folderId);
      let name = nonEmptyName(row?.name);
      let parentId = nonEmptyId(row?.parentId);
      if (name === undefined) {
        name = nonEmptyName(
          await fetchDriveName(folderId, options.lookups, options.signal),
        );
      }
      if (parentId === undefined) {
        parentId = await fetchDriveParent(
          folderId,
          options.lookups,
          options.signal,
        );
      }
      if (name === undefined && parentId === undefined) return null;
      return {
        ...(name !== undefined ? { name } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
      };
    })();
    folderInfoCache.set(folderId, promise);
    return promise;
  };

  const resolveUncached = async (
    startFolderId: string,
  ): Promise<string | undefined> => {
    throwIfAborted(options.signal);
    const visited = new Set<string>();
    const segments: string[] = [];
    let currentId: string = startFolderId;
    let remaining = HISTORY_WALK_LIMIT;

    while (remaining > 0) {
      remaining -= 1;
      throwIfAborted(options.signal);
      if (visited.has(currentId)) return undefined;
      visited.add(currentId);

      const configuredRoot = rootById.get(currentId);
      if (configuredRoot !== undefined) {
        const rootName = nonEmptyName(configuredRoot.name) ?? singleRootLabel;
        return joinFolderPathSegments([
          ...rootBoundaryHead(rootName),
          ...segments.slice().reverse(),
        ]);
      }
      if (currentId === VIRTUAL_ROOT_ID) {
        const head = isMultiRoot ? [virtualRootLabel] : [singleRootLabel];
        return joinFolderPathSegments([...head, ...segments.slice().reverse()]);
      }
      if (
        currentId === ROOT_FOLDER_ID ||
        (legacyRootId !== undefined && currentId === legacyRootId)
      ) {
        return joinFolderPathSegments([
          singleRootLabel,
          ...segments.slice().reverse(),
        ]);
      }

      const topicRef = parseTelegramTopicFolderId(currentId);
      if (topicRef !== null) {
        const channelRoot = rootById.get(telegramRootId(topicRef.peerId));
        if (channelRoot === undefined) return undefined;
        const rootName = nonEmptyName(channelRoot.name) ?? singleRootLabel;
        return joinFolderPathSegments([
          ...rootBoundaryHead(rootName),
          ...segments.slice().reverse(),
        ]);
      }
      if (currentId.startsWith(TELEGRAM_ID_PREFIX)) return undefined;

      const showSlug = parseHhpandaShowFolderId(currentId);
      if (showSlug !== null) {
        const hhpandaRoot =
          rootById.get(HHPANDA_ROOT_ID) ??
          options.rootFolders.find((root) => root.source === "hhpanda");
        if (hhpandaRoot === undefined) return undefined;
        const rootName = nonEmptyName(hhpandaRoot.name) ?? singleRootLabel;
        return joinFolderPathSegments([
          ...rootBoundaryHead(rootName),
          showSlug,
          ...segments.slice().reverse(),
        ]);
      }
      const stpShowSlug = parseStpShowFolderId(currentId);
      if (stpShowSlug !== null) {
        const stpRoot =
          rootById.get(STP_ROOT_ID) ??
          options.rootFolders.find((root) => root.source === "sieutamphim");
        if (stpRoot === undefined) return undefined;
        const rootName = nonEmptyName(stpRoot.name) ?? singleRootLabel;
        return joinFolderPathSegments([
          ...rootBoundaryHead(rootName),
          stpShowSlug,
          ...segments.slice().reverse(),
        ]);
      }
      const source3ShowId = parseSource3ShowFolderId(currentId);
      if (source3ShowId !== null) {
        const source3Root =
          rootById.get(SOURCE3_ROOT_ID) ??
          options.rootFolders.find((root) => root.source === "source3");
        if (source3Root === undefined) return undefined;
        const rootName = nonEmptyName(source3Root.name) ?? singleRootLabel;
        return joinFolderPathSegments([
          ...rootBoundaryHead(rootName),
          ...segments.slice().reverse(),
        ]);
      }
      const source3Server = parseSource3ServerFolderId(currentId);
      if (source3Server !== null) {
        const source3Root =
          rootById.get(SOURCE3_ROOT_ID) ??
          options.rootFolders.find((root) => root.source === "source3");
        if (source3Root === undefined) return undefined;
        const rootName = nonEmptyName(source3Root.name) ?? singleRootLabel;
        return joinFolderPathSegments([
          ...rootBoundaryHead(rootName),
          ...segments.slice().reverse(),
        ]);
      }
      const sportsMatchId = parseSportsMatchFolderId(currentId);
      if (sportsMatchId !== null) {
        const sportsRoot =
          rootById.get(SPORTS_ROOT_ID) ??
          options.rootFolders.find((root) => root.source === "sports");
        if (sportsRoot === undefined) return undefined;
        const rootName = nonEmptyName(sportsRoot.name) ?? singleRootLabel;
        return joinFolderPathSegments([
          ...rootBoundaryHead(rootName),
          ...segments.slice().reverse(),
        ]);
      }
      if (isHhpandaSyntheticId(currentId)) return undefined;

      const info = await readFolderInfo(currentId);
      throwIfAborted(options.signal);
      const folderName = nonEmptyName(info?.name);
      if (folderName === undefined) return undefined;
      segments.push(folderName);
      const nextParentId = nonEmptyId(info?.parentId);
      if (nextParentId === undefined || nextParentId === currentId) {
        return undefined;
      }
      currentId = nextParentId;
    }
    return undefined;
  };

  return {
    resolveFolderPath: (folderIdInput) => {
      const folderId = nonEmptyId(folderIdInput);
      if (folderId === undefined) return Promise.resolve(undefined);
      const cached = folderPathCache.get(folderId);
      if (cached !== undefined) return cached;
      const promise = resolveUncached(folderId);
      folderPathCache.set(folderId, promise);
      return promise;
    },
  };
}

/**
 * Drive API lookups for ancestry gaps, sharing one lazy token read across the
 * whole walk. getValidToken() failure is surfaced as "no token" (no API call);
 * request errors are caught by resolveFolderAncestry and logged with context.
 */
export function createDriveAncestryLookups(
  tokenProvider: () => Promise<string | null>,
): FolderAncestryDriveLookups {
  let tokenPromise: Promise<string | null> | null = null;
  const readToken = (): Promise<string | null> => {
    tokenPromise ??= tokenProvider().catch((err: unknown) => {
      void captureError({
        level: "warn",
        source: ANCESTRY_MODULE,
        message: `token-provider-failed: ${classifyError(err)}`,
      });
      return null;
    });
    return tokenPromise;
  };
  return {
    fetchParentId: async (folderId, signal) => {
      const token = await readToken();
      if (!token) return undefined;
      const parents = await getFileParents(token, folderId, signal);
      const first = parents?.[0];
      return first !== undefined && first.trim() !== ""
        ? first.trim()
        : undefined;
    },
    fetchFolderName: async (folderId, signal) => {
      const token = await readToken();
      if (!token) return undefined;
      const name = await getFileName(token, folderId, signal);
      return typeof name === "string" && name.trim() !== ""
        ? name.trim()
        : undefined;
    },
  };
}
