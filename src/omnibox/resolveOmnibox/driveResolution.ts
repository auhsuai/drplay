import type { DriveLinkKind } from "../classifyOmnibox";
import { FOLDER_MIME } from "../../utils/driveApi";
import {
  rootSource,
  type RootFolder,
  type RootSource,
} from "../../utils/rootFolders";
import {
  driveErrorCode,
  isAbortLike,
  logResolveFailure,
  OmniboxResolveError,
  throwIfAborted,
} from "./errors";
import { nonEmpty, normalizeDriveLookup, rootFolderFor } from "./normalize";
import type {
  DriveItemLookup,
  OmniboxDriveFileTarget,
  OmniboxDriveFolderTarget,
  OmniboxOutcome,
  OmniboxResolverDeps,
} from "./types";

const MAX_ANCESTOR_DEPTH = 20;
const FOLDER_MIME_TYPE = FOLDER_MIME;

interface RootMatch {
  root?: RootFolder;
  inRoot: boolean;
}

async function findContainingRoot(
  item: DriveItemLookup,
  initialResourceKey: string | undefined,
  roots: readonly RootFolder[],
  deps: OmniboxResolverDeps,
  signal: AbortSignal | undefined,
): Promise<RootMatch> {
  if (roots.length === 0) {
    // Legacy single-root installs have no configured root list; only a
    // resource-key link is unambiguously "shared".
    return { inRoot: initialResourceKey === undefined };
  }
  const direct = roots.find((root) => root.id === item.id);
  if (direct !== undefined) return { root: direct, inRoot: true };

  const resourceKeys = new Map<string, string>();
  if (initialResourceKey !== undefined)
    resourceKeys.set(item.id, initialResourceKey);
  if (item.resourceKey !== undefined)
    resourceKeys.set(item.id, item.resourceKey);
  for (const root of roots) {
    if (root.resourceKey !== undefined)
      resourceKeys.set(root.id, root.resourceKey);
  }

  const visited = new Set<string>([item.id]);
  let current = item.parents[0];
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    if (current === undefined || current === "" || current === "root") break;
    const matched = roots.find((root) => root.id === current);
    if (matched !== undefined) return { root: matched, inRoot: true };
    if (visited.has(current)) break;
    visited.add(current);
    throwIfAborted(signal);
    const resourceKey = resourceKeys.get(current);
    let parentId: string | null;
    try {
      parentId = await deps.readDriveParentId(current, {
        signal,
        ...(resourceKey !== undefined ? { resourceKey } : {}),
      });
    } catch (err: unknown) {
      if (signal?.aborted === true || isAbortLike(err)) throw err;
      logResolveFailure("ancestor-parent", driveErrorCode(err));
      parentId = null;
    }
    if (parentId === null || parentId === "" || parentId === current) break;
    current = parentId;
  }
  return { inRoot: false };
}

function buildDriveOutcomeFromItem(
  item: DriveItemLookup,
  linkKind: DriveLinkKind,
  initialResourceKey: string | undefined,
  rootMatch: RootMatch,
  parentFolder: DriveItemLookup | null,
): OmniboxOutcome {
  const isFolder = item.mimeType === FOLDER_MIME_TYPE;
  const shared = !rootMatch.inRoot;
  const root = rootMatch.inRoot ? rootMatch.root : undefined;
  const parentId = item.parents[0];
  const resourceKey = item.resourceKey ?? initialResourceKey;
  const capabilities = item.capabilities;
  const rootSourceValue: RootSource | undefined =
    root !== undefined ? rootSource(root) : undefined;

  if (isFolder || linkKind === "folder") {
    if (!isFolder) {
      return { kind: "error", code: "notFound" };
    }
    const addRoot = shared
      ? rootFolderFor(item.id, item.name, resourceKey, capabilities)
      : undefined;
    const target: OmniboxDriveFolderTarget = {
      kind: "drive-folder",
      id: item.id,
      name: item.name,
      ...(parentId !== undefined ? { parentId } : {}),
      ...(resourceKey !== undefined ? { resourceKey } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      inRoot: rootMatch.inRoot,
      shared,
      ...(root !== undefined ? { rootId: root.id } : {}),
      ...(rootSourceValue !== undefined ? { rootSource: rootSourceValue } : {}),
      ...(addRoot !== undefined ? { addRoot } : {}),
    };
    return { kind: "resolved", target };
  }

  let addRoot: RootFolder | undefined;
  let parentName: string | undefined;
  if (shared && parentFolder !== null) {
    parentName = parentFolder.name;
    if (parentFolder.mimeType === FOLDER_MIME_TYPE && !parentFolder.trashed) {
      addRoot = rootFolderFor(
        parentFolder.id,
        parentFolder.name,
        parentFolder.resourceKey,
        parentFolder.capabilities,
      );
    }
  }
  const target: OmniboxDriveFileTarget = {
    kind: "drive-file",
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    ...(parentId !== undefined ? { parentId } : {}),
    ...(parentName !== undefined ? { parentName } : {}),
    ...(item.size !== undefined ? { size: item.size } : {}),
    ...(item.modifiedTime !== undefined
      ? { modifiedTime: item.modifiedTime }
      : {}),
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    inRoot: rootMatch.inRoot,
    shared,
    ...(root !== undefined ? { rootId: root.id } : {}),
    ...(rootSourceValue !== undefined ? { rootSource: rootSourceValue } : {}),
    ...(addRoot !== undefined ? { addRoot } : {}),
  };
  return { kind: "resolved", target };
}

export async function resolveDriveCandidate(
  input: {
    id: string;
    linkKind: DriveLinkKind;
    resourceKey?: string;
  },
  deps: OmniboxResolverDeps,
  signal: AbortSignal | undefined,
): Promise<OmniboxOutcome> {
  throwIfAborted(signal);
  if (deps.token === null || deps.token.trim() === "") {
    throw new OmniboxResolveError("unauthenticated");
  }
  const initialResourceKey = nonEmpty(input.resourceKey);
  let rawItem: DriveItemLookup;
  try {
    rawItem = await deps.fetchDriveItem(input.id, {
      signal,
      ...(initialResourceKey !== undefined
        ? { resourceKey: initialResourceKey }
        : {}),
    });
  } catch (err: unknown) {
    if (signal?.aborted === true || isAbortLike(err)) throw err;
    const code = driveErrorCode(err);
    logResolveFailure("files.get", code);
    throw new OmniboxResolveError(code);
  }
  throwIfAborted(signal);
  const item = normalizeDriveLookup(rawItem);
  if (item === null) {
    logResolveFailure("files.get", "malformed-response");
    throw new OmniboxResolveError("network");
  }
  if (item.trashed) throw new OmniboxResolveError("trashed");

  const rootMatch = await findContainingRoot(
    item,
    initialResourceKey,
    deps.rootFolders,
    deps,
    signal,
  );
  throwIfAborted(signal);

  let parentFolder: DriveItemLookup | null = null;
  const parentId = item.parents[0];
  const isFile = item.mimeType !== FOLDER_MIME_TYPE;
  if (!rootMatch.inRoot && isFile && parentId !== undefined) {
    try {
      const rawParent = await deps.fetchDriveItem(parentId, { signal });
      const normalizedParent = normalizeDriveLookup(rawParent);
      if (normalizedParent !== null && !normalizedParent.trashed) {
        parentFolder = normalizedParent;
      }
    } catch (err: unknown) {
      if (signal?.aborted === true || isAbortLike(err)) throw err;
      logResolveFailure("parent-files.get", driveErrorCode(err));
    }
  }

  return buildDriveOutcomeFromItem(
    item,
    input.linkKind,
    initialResourceKey,
    rootMatch,
    parentFolder,
  );
}
