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
