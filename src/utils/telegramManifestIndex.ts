import { db } from "../db/db";
import type { TelegramManifestPartRow, TelegramManifestRow } from "../db/db";
import type { TelegramManifestItem } from "./telegram/types";
import { captureError } from "./errorLog";

const SOURCE = "telegramManifestIndex";

function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(classifyError(err));
}

export async function listTelegramManifests(
  accountId: string,
  peerId: string,
): Promise<TelegramManifestRow[]> {
  try {
    const rows = await db.telegramManifests
      .where("[accountId+peerId]")
      .equals([accountId, peerId])
      .toArray();
    rows.sort((a, b) => a.messageId - b.messageId);
    return rows;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `list-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

export async function listTelegramTopicManifests(
  accountId: string,
  peerId: string,
  topicId: number,
): Promise<TelegramManifestRow[]> {
  const rows = await listTelegramManifests(accountId, peerId);
  return rows.filter((row) => row.topicId === topicId);
}

/** Message ids referenced as split parts by any cached manifest of this chat. */
export async function listTelegramManifestPartMessageIds(
  accountId: string,
  peerId: string,
): Promise<Set<number>> {
  const ids = new Set<number>();
  try {
    const rows = await listTelegramManifests(accountId, peerId);
    for (const row of rows) {
      for (const id of row.partMessageIds) {
        if (Number.isInteger(id) && id > 0) ids.add(id);
      }
    }
    return ids;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `part-ids-failed: ${classifyError(err)}`,
    });
    return ids;
  }
}

function toPartRow(
  part: TelegramManifestItem["parts"][number],
): TelegramManifestPartRow {
  return {
    index: part.index,
    fileName: part.fileName,
    size: part.size,
    sha256: part.sha256,
    messageId: part.messageId,
    status: part.status,
    ...(part.reason !== null ? { reason: part.reason } : {}),
  };
}

/**
 * Upserts manifest rows by account+peer+manifest messageId. Never deletes
 * rows that are absent from this batch: a rescan updates status in place and
 * old/broken manifests remain visible until something explicitly removes them.
 */
export async function saveTelegramManifests(
  accountId: string,
  peerId: string,
  items: readonly TelegramManifestItem[],
): Promise<number> {
  if (items.length === 0) return 0;
  const indexedAt = Date.now();
  const byMessageId = new Map<number, TelegramManifestRow>();
  for (const item of items) {
    byMessageId.set(item.messageId, {
      accountId,
      peerId,
      messageId: item.messageId,
      topicId: item.topicId ?? null,
      fileName: item.fileName,
      status: item.status,
      totalSize: item.totalSize,
      parts: item.parts.map(toPartRow),
      partMessageIds: item.partMessageIds.filter(
        (id) => Number.isInteger(id) && id > 0,
      ),
      indexedAt,
      ...(item.modifiedTime !== null
        ? { modifiedTime: item.modifiedTime }
        : {}),
      ...(item.errorCode !== null ? { errorCode: item.errorCode } : {}),
      ...(item.errorDetail !== null
        ? { errorDetail: item.errorDetail }
        : {}),
      ...(item.originalName !== null
        ? { originalName: item.originalName }
        : {}),
      ...(item.mimeType !== null ? { mimeType: item.mimeType } : {}),
      ...(item.sha256 !== null ? { sha256: item.sha256 } : {}),
      ...(item.manifestPeerId !== null
        ? { manifestPeerId: item.manifestPeerId }
        : {}),
      ...(item.manifestTopicId !== null
        ? { manifestTopicId: item.manifestTopicId }
        : {}),
      ...(item.createdAt !== null ? { createdAt: item.createdAt } : {}),
    });
  }
  const rows = Array.from(byMessageId.values());
  try {
    await db.telegramManifests.bulkPut(rows);
    return rows.length;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `save-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}
