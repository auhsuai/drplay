import { db } from "../db/db";
import type {
  TelegramScanRow,
  TelegramTopicRow,
  TelegramTopicScanRow,
  TelegramTrackRow,
} from "../db/db";
import { captureError } from "./errorLog";
import type { TelegramAudioTrack, TelegramForumTopic } from "./telegram";
import {
  TELEGRAM_GENERAL_TOPIC_ID,
  telegramTopicTitle,
} from "./telegramTrackMapping";
import {
  isTelegramManifestFileName,
  isTelegramPartFileName,
} from "./telegramManifest";
import { listTelegramManifestPartMessageIds } from "./telegramManifestIndex";

async function filterVisibleTracks(
  accountId: string,
  peerId: string,
  rows: TelegramTrackRow[],
): Promise<TelegramTrackRow[]> {
  const hiddenIds = await listTelegramManifestPartMessageIds(
    accountId,
    peerId,
  );
  return rows.filter(
    (row) =>
      !isTelegramPartFileName(row.fileName) && !hiddenIds.has(row.messageId),
  );
}

const SOURCE = "telegramIndex";

function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(classifyError(err));
}

/** Reads cached metadata for one channel, ordered by messageId ascending. */
export async function listTelegramTracks(
  accountId: string,
  peerId: string,
): Promise<TelegramTrackRow[]> {
  try {
    const rows = await db.telegramTracks
      .where("[accountId+peerId]")
      .equals([accountId, peerId])
      .toArray();
    rows.sort((a, b) => a.messageId - b.messageId);
    return await filterVisibleTracks(accountId, peerId, rows);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `list-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

export async function countTelegramTracks(
  accountId: string,
  peerId: string,
): Promise<number> {
  try {
    return await db.telegramTracks
      .where("[accountId+peerId]")
      .equals([accountId, peerId])
      .count();
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `count-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

/**
 * Upserts a page of tracks scoped to accountId+peerId. Identity is
 * (peerId, messageId): duplicate messageIds in the same batch collapse (last
 * wins) and existing rows are overwritten with fresh metadata. Returns the
 * number of unique rows written.
 */
export async function saveTelegramTracks(
  accountId: string,
  peerId: string,
  tracks: readonly TelegramAudioTrack[],
): Promise<number> {
  if (tracks.length === 0) return 0;
  const indexedAt = Date.now();
  const byMessageId = new Map<number, TelegramTrackRow>();
  for (const track of tracks) {
    // Split-copy part messages stay in Telegram/DB if they somehow arrive as
    // audio rows, but are never indexed as standalone tracks. Manifest JSON
    // documents have their own table and never become media tracks.
    if (
      isTelegramPartFileName(track.fileName) ||
      isTelegramManifestFileName(track.fileName)
    ) {
      continue;
    }
    byMessageId.set(track.messageId, {
      accountId,
      peerId,
      messageId: track.messageId,
      title: track.title,
      performer: track.performer,
      durationSecs: track.durationSecs,
      fileName: track.fileName,
      fileSize: track.fileSize,
      topicId: track.topicId ?? null,
      indexedAt,
      ...(typeof track.modifiedTime === "string" && track.modifiedTime !== ""
        ? { modifiedTime: track.modifiedTime }
        : {}),
    });
  }
  const rows = Array.from(byMessageId.values());
  try {
    await db.telegramTracks.bulkPut(rows);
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

export async function getTelegramScanState(
  accountId: string,
  peerId: string,
): Promise<TelegramScanRow | null> {
  try {
    const row = await db.telegramScans.get([accountId, peerId]);
    return row ?? null;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `scan-state-read-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

export async function saveTelegramScanState(
  state: TelegramScanRow,
): Promise<void> {
  try {
    await db.telegramScans.put(state);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `scan-state-save-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

/** Reads cached metadata for one topic of a forum channel. */
export async function listTelegramTopicTracks(
  accountId: string,
  peerId: string,
  topicId: number,
): Promise<TelegramTrackRow[]> {
  try {
    const rows = await db.telegramTracks
      .where("[accountId+peerId+topicId]")
      .equals([accountId, peerId, topicId])
      .toArray();
    rows.sort((a, b) => a.messageId - b.messageId);
    return await filterVisibleTracks(accountId, peerId, rows);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `list-topic-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

export async function countTelegramTopicTracks(
  accountId: string,
  peerId: string,
  topicId: number,
): Promise<number> {
  try {
    return await db.telegramTracks
      .where("[accountId+peerId+topicId]")
      .equals([accountId, peerId, topicId])
      .count();
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `count-topic-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

/** Active (non-deleted) forum topics for one peer, ordered by topicId. */
export async function listTelegramTopics(
  accountId: string,
  peerId: string,
): Promise<TelegramTopicRow[]> {
  try {
    const rows = await db.telegramTopics
      .where("[accountId+peerId]")
      .equals([accountId, peerId])
      .toArray();
    return rows
      .filter((row) => !row.deleted)
      .sort((a, b) => a.topicId - b.topicId);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `list-topics-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

/** Reads one topic row even when it is marked deleted (for locate/fallback). */
export async function getTelegramTopic(
  accountId: string,
  peerId: string,
  topicId: number,
): Promise<TelegramTopicRow | null> {
  try {
    const row = await db.telegramTopics.get([accountId, peerId, topicId]);
    return row ?? null;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `get-topic-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

/**
 * Replaces the topic cache for one peer: upserts every incoming topic by
 * account+peer+topicId (so renames/state update in place), adds the General
 * topic id 1 when the backend omits it, and marks topics missing from the new
 * list as deleted (tracks are never touched). Returns the active topic rows.
 */
export async function saveTelegramTopics(
  accountId: string,
  peerId: string,
  topics: readonly TelegramForumTopic[],
): Promise<TelegramTopicRow[]> {
  try {
    const now = Date.now();
    const incoming = new Map<number, TelegramForumTopic>();
    for (const topic of topics) incoming.set(topic.id, topic);
    if (!incoming.has(TELEGRAM_GENERAL_TOPIC_ID)) {
      incoming.set(TELEGRAM_GENERAL_TOPIC_ID, {
        id: TELEGRAM_GENERAL_TOPIC_ID,
        title: telegramTopicTitle(TELEGRAM_GENERAL_TOPIC_ID, null),
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      });
    }
    return await db.transaction("rw", db.telegramTopics, async () => {
      const existing = await db.telegramTopics
        .where("[accountId+peerId]")
        .equals([accountId, peerId])
        .toArray();
      const rows: TelegramTopicRow[] = [];
      for (const topic of incoming.values()) {
        rows.push({
          accountId,
          peerId,
          topicId: topic.id,
          title: telegramTopicTitle(topic.id, topic.title),
          iconColor: topic.iconColor ?? null,
          iconEmojiId: topic.iconEmojiId ?? null,
          closed: topic.closed,
          hidden: topic.hidden,
          deleted: false,
          updatedAt: now,
        });
      }
      for (const row of existing) {
        if (incoming.has(row.topicId)) continue;
        if (row.deleted) continue;
        rows.push({ ...row, deleted: true, updatedAt: now });
      }
      await db.telegramTopics.bulkPut(rows);
      return rows
        .filter((row) => !row.deleted)
        .sort((a, b) => a.topicId - b.topicId);
    });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `save-topics-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

export async function getTelegramTopicScanState(
  accountId: string,
  peerId: string,
  topicId: number,
): Promise<TelegramTopicScanRow | null> {
  try {
    const row = await db.telegramTopicScans.get([accountId, peerId, topicId]);
    return row ?? null;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `topic-scan-state-read-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

export async function saveTelegramTopicScanState(
  state: TelegramTopicScanRow,
): Promise<void> {
  try {
    await db.telegramTopicScans.put(state);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `topic-scan-state-save-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}

/**
 * Removes one account's Telegram index rows (tracks, scans, topics, topic
 * scans) on logout/disconnect. Other accounts stay intact. Guards missing
 * tables so mocked DB environments never crash logout.
 */
export async function wipeTelegramAccountData(
  accountId: string,
): Promise<void> {
  try {
    const dbRecord = db as unknown as Record<
      string,
      | {
          where?: (key: string) => {
            equals: (value: string) => { delete: () => Promise<number> };
          };
        }
      | undefined
    >;
    for (const name of [
      "telegramTracks",
      "telegramScans",
      "telegramTopics",
      "telegramTopicScans",
      "telegramManifests",
    ]) {
      const table = dbRecord[name];
      if (table === undefined || typeof table.where !== "function") continue;
      await table.where("accountId").equals(accountId).delete();
    }
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `wipe-account-failed: ${classifyError(err)}`,
    });
    throw toError(err);
  }
}
