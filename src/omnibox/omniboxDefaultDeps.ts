import { db } from "../db/db";
import { getFileParents } from "../utils/driveApi";
import { captureError } from "../utils/errorLog";
import { fetchDriveFileById } from "../utils/drivePagination";
import { parseRootCapabilities, type RootFolder } from "../utils/rootFolders";
import type { DriveItemLookup, OmniboxResolverDeps } from "./resolveOmnibox";

const OMNIBOX_DEPS_SOURCE = "omniboxDeps";

export interface DefaultOmniboxDepsInput {
  token: string | null;
  rootFolders: readonly RootFolder[];
  accountId: string;
  googleConnected: boolean;
  telegramConnected: boolean;
}

function parseSizeField(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function logDepFailure(operation: string, err: unknown): void {
  void captureError({
    level: "warn",
    source: OMNIBOX_DEPS_SOURCE,
    message: `dep-failed op=${operation} err=${err instanceof Error ? err.name : typeof err}`,
  });
}

export function buildDefaultOmniboxDeps(
  input: DefaultOmniboxDepsInput,
): OmniboxResolverDeps {
  const token = input.token;
  return {
    token,
    rootFolders: input.rootFolders,
    accountId: input.accountId,
    googleConnected: input.googleConnected,
    telegramConnected: input.telegramConnected,
    fetchDriveItem: async (id, options): Promise<DriveItemLookup> => {
      if (token === null) throw new Error("Failed to fetch file (401)");
      const item = await fetchDriveFileById(
        token,
        id,
        options.signal,
        options.resourceKey,
      );
      const capabilities = parseRootCapabilities(item.capabilities);
      const size = parseSizeField(item.size);
      return {
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        parents: Array.isArray(item.parents)
          ? item.parents.filter(
              (parent): parent is string => typeof parent === "string",
            )
          : [],
        trashed: item.trashed === true,
        ...(size !== undefined ? { size } : {}),
        ...(item.modifiedTime !== undefined
          ? { modifiedTime: item.modifiedTime }
          : {}),
        ...(item.resourceKey !== undefined
          ? { resourceKey: item.resourceKey }
          : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
      };
    },
    readDriveParentId: async (id, options): Promise<string | null> => {
      try {
        const mirror = await db.files.get([input.accountId, id]);
        const rawParentId = mirror?.parentId;
        const parentId =
          typeof rawParentId === "string" ? rawParentId.trim() : undefined;
        if (parentId !== undefined && parentId !== "") return parentId;
      } catch (err: unknown) {
        if (options.signal?.aborted === true) throw err;
        logDepFailure("mirror-parent", err);
      }
      if (token === null) return null;
      const parents = await getFileParents(
        token,
        id,
        options.signal,
        options.resourceKey,
      );
      const first = parents?.[0];
      return first !== undefined && first.trim() !== "" ? first : null;
    },
    getTelegramTrack: async (accountId, peerId, messageId) => {
      try {
        return await db.telegramTracks.get([accountId, peerId, messageId]);
      } catch (err: unknown) {
        logDepFailure("telegram-track", err);
        throw err;
      }
    },
    getTelegramTopic: async (accountId, peerId, topicId) => {
      try {
        return await db.telegramTopics.get([accountId, peerId, topicId]);
      } catch (err: unknown) {
        logDepFailure("telegram-topic", err);
        throw err;
      }
    },
  };
}
