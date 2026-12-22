import type { TelegramTrackRow } from "../../db/types";
import { rootSource, type RootFolder } from "../../utils/rootFolders";
import {
  mapTelegramTrackRow,
  telegramRootId,
  telegramTopicFolderId,
  telegramTopicTitle,
} from "../../utils/telegramTrackMapping";
import { isAbortLike, logResolveFailure, throwIfAborted } from "./errors";
import { nonEmpty } from "./normalize";
import type {
  OmniboxOutcome,
  OmniboxResolverDeps,
  OmniboxTelegramTarget,
} from "./types";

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

export async function resolveTelegramCandidate(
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
