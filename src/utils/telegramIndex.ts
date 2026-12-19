import { db } from "../db/db";
import type { TelegramScanRow, TelegramTrackRow } from "../db/db";
import { captureError } from "./errorLog";
import type { TelegramAudioTrack } from "./telegram";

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
    byMessageId.set(track.messageId, {
      accountId,
      peerId,
      messageId: track.messageId,
      title: track.title,
      performer: track.performer,
      durationSecs: track.durationSecs,
      fileName: track.fileName,
      fileSize: track.fileSize,
      indexedAt,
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
