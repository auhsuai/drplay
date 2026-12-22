import type { TelegramTrackRow } from "../../db/types";
import type { DriveLinkKind } from "../classifyOmnibox";
import { classifyOmniboxInput } from "../classifyOmnibox";
import { classifyDriveError, FOLDER_MIME } from "../../utils/driveApi";
import { captureError } from "../../utils/errorLog";
import {
  parseRootCapabilities,
  rootSource,
  type RootCapabilities,
  type RootFolder,
  type RootSource,
} from "../../utils/rootFolders";
import {
  mapTelegramTrackRow,
  telegramRootId,
  telegramTopicFolderId,
  telegramTopicTitle,
} from "../../utils/telegramTrackMapping";

const OMNIBOX_SOURCE = "omniboxResolver";
const MAX_ANCESTOR_DEPTH = 20;
const FOLDER_MIME_TYPE = FOLDER_MIME;

export type OmniboxErrorCode =
  | "invalidId"
  | "unsupportedLink"
  | "notFound"
  | "permission"
  | "trashed"
  | "network"
  | "unauthenticated"
  | "telegramUnauthenticated"
  | "telegramNotConfigured"
  | "telegramNotFound"
  | "telegramForbidden";

export interface DriveItemLookup {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  modifiedTime?: string;
  parents: string[];
  trashed: boolean;
  resourceKey?: string;
  capabilities?: RootCapabilities;
}

export interface OmniboxDriveFolderTarget {
  kind: "drive-folder";
  id: string;
  name: string;
  parentId?: string;
  resourceKey?: string;
  capabilities?: RootCapabilities;
  inRoot: boolean;
  shared: boolean;
  rootId?: string;
  rootSource?: RootSource;
  addRoot?: RootFolder;
}

export interface OmniboxDriveFileTarget {
  kind: "drive-file";
  id: string;
  name: string;
  mimeType: string;
  parentId?: string;
  parentName?: string;
  size?: number;
  modifiedTime?: string;
  resourceKey?: string;
  capabilities?: RootCapabilities;
  inRoot: boolean;
  shared: boolean;
  rootId?: string;
  rootSource?: RootSource;
  addRoot?: RootFolder;
}

export interface OmniboxTelegramTarget {
  kind: "telegram-track";
  id: string;
  peerId: string;
  messageId: number;
  topicId?: number;
  title: string;
  originalName: string;
  artist: string;
  durationSecs?: number;
  size?: number;
  modifiedTime?: string;
  telegramUsername?: string;
  rootId: string;
  parentId: string;
  parentName: string;
}

export type OmniboxTarget =
  OmniboxDriveFolderTarget | OmniboxDriveFileTarget | OmniboxTelegramTarget;

export type OmniboxOutcome =
  | { kind: "none" }
  | { kind: "resolved"; target: OmniboxTarget }
  | { kind: "error"; code: OmniboxErrorCode };

export interface OmniboxDriveLookupOptions {
  signal?: AbortSignal | undefined;
  resourceKey?: string | undefined;
}

export interface OmniboxResolverDeps {
  token: string | null;
  rootFolders: readonly RootFolder[];
  accountId: string;
  googleConnected: boolean;
  telegramConnected: boolean;
  fetchDriveItem: (
    id: string,
    options: OmniboxDriveLookupOptions,
  ) => Promise<DriveItemLookup>;
  readDriveParentId: (
    id: string,
    options: OmniboxDriveLookupOptions,
  ) => Promise<string | null>;
  getTelegramTrack: (
    accountId: string,
    peerId: string,
    messageId: number,
  ) => Promise<TelegramTrackRow | undefined>;
  getTelegramTopic: (
    accountId: string,
    peerId: string,
    topicId: number,
  ) => Promise<{ title?: string | null } | undefined>;
}

export class OmniboxResolveError extends Error {
  readonly code: OmniboxErrorCode;

  constructor(code: OmniboxErrorCode) {
    super(code);
    this.name = "OmniboxResolveError";
    this.code = code;
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new DOMException("aborted", "AbortError");
  }
}

function isAbortLike(err: unknown): boolean {
  return (
    (err instanceof DOMException || err instanceof Error) &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

function logResolveFailure(operation: string, reason: string): void {
  void captureError({
    level: "warn",
    source: OMNIBOX_SOURCE,
    message: `omnibox-resolve-failed op=${operation} reason=${reason}`,
  });
}

function driveErrorCode(err: unknown): OmniboxErrorCode {
  if (err instanceof OmniboxResolveError) return err.code;
  // Status first: existing helpers throw "Failed to fetch ... (404)", and
  // classifyDriveError's network substring check would otherwise win.
  const message = err instanceof Error ? err.message : "";
  const statusMatch = message.match(/\((\d{3})\)/);
  if (statusMatch !== null) {
    const status = statusMatch[1];
    if (status === "401") return "unauthenticated";
    if (status === "403") return "permission";
    if (status === "404" || status === "410") return "notFound";
  }
  const tag = classifyDriveError(err);
  if (tag === "http-401") return "unauthenticated";
  if (tag === "http-403") return "permission";
  if (tag === "http-404" || tag === "http-410") return "notFound";
  return "network";
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseSize(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeDriveLookup(item: DriveItemLookup): DriveItemLookup | null {
  if (
    typeof item.id !== "string" ||
    item.id.trim() === "" ||
    typeof item.name !== "string" ||
    item.name.trim() === "" ||
    typeof item.mimeType !== "string" ||
    item.mimeType.trim() === ""
  ) {
    return null;
  }
  const parents = Array.isArray(item.parents)
    ? item.parents.filter(
        (parent): parent is string =>
          typeof parent === "string" && parent.trim() !== "",
      )
    : [];
  const resourceKey = nonEmpty(item.resourceKey);
  const size = parseSize(item.size);
  const capabilities = parseRootCapabilities(item.capabilities);
  const modifiedTime = nonEmpty(item.modifiedTime);
  return {
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    parents,
    trashed: item.trashed,
    ...(size !== undefined ? { size } : {}),
    ...(modifiedTime !== undefined ? { modifiedTime } : {}),
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
}

function rootFolderFor(
  id: string,
  name: string,
  resourceKey: string | undefined,
  capabilities: RootCapabilities | undefined,
): RootFolder {
  return {
    id,
    name,
    source: "shared",
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
}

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

async function resolveDriveCandidate(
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

function resolveTelegramPeer(
  candidate: { username?: string; channelId?: string },
  roots: readonly RootFolder[],
): { root: RootFolder; peerId: string } | null {
  const telegramRoots = roots.filter((root) => rootSource(root) === "telegram");
  if (candidate.username !== undefined) {
    const username = candidate.username.toLowerCase();
    for (const root of telegramRoots) {
      const rootUsername = nonEmpty(root.telegramUsername)
        ?.replace(/^@/, "")
        .toLowerCase();
      if (rootUsername === username) {
        const peerId =
          nonEmpty(root.telegramPeerId) ?? root.id.replace(/^telegram-/, "");
        if (peerId !== "") return { root, peerId };
      }
    }
    return null;
  }
  const channelId = candidate.channelId;
  if (channelId === undefined) return null;
  const peerCandidates = channelId.startsWith("-")
    ? [channelId]
    : [`-100${channelId}`, channelId, `-${channelId}`];
  for (const root of telegramRoots) {
    const storedPeerId = nonEmpty(root.telegramPeerId);
    const derivedPeerId = root.id.startsWith("telegram-")
      ? root.id.slice("telegram-".length)
      : undefined;
    const peerId = storedPeerId ?? derivedPeerId;
    if (peerId === undefined) continue;
    if (
      peerCandidates.includes(peerId) ||
      peerCandidates.includes(derivedPeerId ?? "") ||
      root.id === telegramRootId(peerCandidates[0] ?? channelId)
    ) {
      return { root, peerId };
    }
  }
  return null;
}

async function resolveTelegramCandidate(
  candidate: {
    username?: string;
    channelId?: string;
    messageId: number;
    topicId?: number;
  },
  deps: OmniboxResolverDeps,
  signal: AbortSignal | undefined,
): Promise<OmniboxOutcome> {
  throwIfAborted(signal);
  if (!deps.telegramConnected) {
    return { kind: "error", code: "telegramUnauthenticated" };
  }
  const resolved = resolveTelegramPeer(candidate, deps.rootFolders);
  if (resolved === null) {
    return { kind: "error", code: "telegramNotConfigured" };
  }
  const { root, peerId } = resolved;
  let row: TelegramTrackRow | undefined;
  try {
    row = await deps.getTelegramTrack(
      deps.accountId,
      peerId,
      candidate.messageId,
    );
  } catch (err: unknown) {
    if (signal?.aborted === true || isAbortLike(err)) throw err;
    const message = err instanceof Error ? err.message : "";
    const code = /unauthoriz|unauthorized/i.test(message)
      ? "telegramUnauthenticated"
      : /forbidden/i.test(message)
        ? "telegramForbidden"
        : "network";
    logResolveFailure("telegram-track-get", code);
    return { kind: "error", code };
  }
  throwIfAborted(signal);
  if (row === undefined) return { kind: "error", code: "telegramNotFound" };

  const rowTopicId =
    typeof row.topicId === "number" && row.topicId > 0
      ? row.topicId
      : undefined;
  const topicId = rowTopicId ?? candidate.topicId;
  const username = nonEmpty(root.telegramUsername) ?? candidate.username;
  const display = mapTelegramTrackRow(row, username ?? null);

  let parentId = root.id;
  let parentName = root.name;
  if (topicId !== undefined) {
    parentId = telegramTopicFolderId(peerId, topicId);
    let topicTitle: string | undefined;
    try {
      const topicRow = await deps.getTelegramTopic(
        deps.accountId,
        peerId,
        topicId,
      );
      topicTitle = nonEmpty(topicRow?.title ?? undefined);
    } catch (err: unknown) {
      if (signal?.aborted === true || isAbortLike(err)) throw err;
      logResolveFailure("telegram-topic-get", "network");
    }
    parentName = telegramTopicTitle(topicId, topicTitle ?? null);
  }

  const target: OmniboxTelegramTarget = {
    kind: "telegram-track",
    id: display.id,
    peerId,
    messageId: row.messageId,
    ...(topicId !== undefined ? { topicId } : {}),
    title: display.title,
    originalName: display.originalName,
    artist: display.artist,
    durationSecs: row.durationSecs,
    ...(display.size !== undefined ? { size: display.size } : {}),
    ...(display.modifiedTime !== undefined
      ? { modifiedTime: display.modifiedTime }
      : {}),
    ...(display.telegramUsername !== undefined
      ? { telegramUsername: display.telegramUsername }
      : {}),
    rootId: root.id,
    parentId,
    parentName,
  };
  return { kind: "resolved", target };
}

export async function resolveOmniboxCandidate(
  candidate: ReturnType<typeof classifyOmniboxInput>,
  deps: OmniboxResolverDeps,
  signal?: AbortSignal,
): Promise<OmniboxOutcome> {
  throwIfAborted(signal);
  switch (candidate.type) {
    case "search":
      return { kind: "none" };
    case "unsupported-link":
      return { kind: "error", code: "unsupportedLink" };
    case "id": {
      if (!candidate.valid) return { kind: "error", code: "invalidId" };
      try {
        return await resolveDriveCandidate(
          { id: candidate.id, linkKind: "any" },
          deps,
          signal,
        );
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        const code =
          err instanceof OmniboxResolveError ? err.code : driveErrorCode(err);
        return { kind: "error", code };
      }
    }
    case "bare-id": {
      try {
        return await resolveDriveCandidate(
          { id: candidate.id, linkKind: "any" },
          deps,
          signal,
        );
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        return { kind: "none" };
      }
    }
    case "drive-link": {
      try {
        return await resolveDriveCandidate(
          {
            id: candidate.id,
            linkKind: candidate.linkKind,
            ...(candidate.resourceKey !== undefined
              ? { resourceKey: candidate.resourceKey }
              : {}),
          },
          deps,
          signal,
        );
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        const code =
          err instanceof OmniboxResolveError ? err.code : driveErrorCode(err);
        return { kind: "error", code };
      }
    }
    case "telegram-link": {
      try {
        return await resolveTelegramCandidate(candidate, deps, signal);
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        logResolveFailure("telegram-link", "unexpected");
        return { kind: "error", code: "network" };
      }
    }
  }
}

export async function resolveOmnibox(
  raw: string,
  deps: OmniboxResolverDeps,
  signal?: AbortSignal,
): Promise<OmniboxOutcome> {
  return resolveOmniboxCandidate(classifyOmniboxInput(raw), deps, signal);
}
