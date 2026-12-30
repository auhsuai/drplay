import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import type { TelegramManifestRow } from "../db/db";
import { normalizeTelegramError } from "./telegram/errors";

const DELETE_COMMAND = "telegram_delete_manifest";

export interface TelegramManifestDeleteFailure {
  messageId: number;
  code: string;
}

export interface TelegramManifestDeleteOutcome {
  deletedMessageIds: number[];
  failed: TelegramManifestDeleteFailure[];
  deletedCount: number;
  totalCount: number;
  partial: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPositiveMessageId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function normalizeManifestDeleteOutcome(
  value: unknown,
): TelegramManifestDeleteOutcome {
  if (!isRecord(value)) {
    throw new Error("invalid_manifest_delete_response");
  }
  const deletedRaw = Array.isArray(value.deletedMessageIds)
    ? value.deletedMessageIds
    : [];
  const deletedMessageIds = deletedRaw.filter(isPositiveMessageId);
  const failedRaw = Array.isArray(value.failed) ? value.failed : [];
  const failed: TelegramManifestDeleteFailure[] = [];
  for (const entry of failedRaw) {
    if (!isRecord(entry) || !isPositiveMessageId(entry.messageId)) continue;
    failed.push({
      messageId: entry.messageId,
      code: typeof entry.code === "string" ? entry.code : "unknown",
    });
  }
  const deletedCount =
    typeof value.deletedCount === "number" &&
    Number.isInteger(value.deletedCount) &&
    value.deletedCount >= 0
      ? value.deletedCount
      : deletedMessageIds.length;
  const totalCount =
    typeof value.totalCount === "number" &&
    Number.isInteger(value.totalCount) &&
    value.totalCount >= 0
      ? value.totalCount
      : deletedCount + failed.length;
  return {
    deletedMessageIds,
    failed,
    deletedCount,
    totalCount,
    partial: value.partial === true,
  };
}

export async function deleteTelegramManifest(
  peerId: string,
  manifestMessageId: number,
): Promise<TelegramManifestDeleteOutcome> {
  try {
    const raw = await invoke<unknown>(DELETE_COMMAND, {
      peerId,
      manifestMessageId,
    });
    return normalizeManifestDeleteOutcome(raw);
  } catch (err: unknown) {
    throw normalizeTelegramError(err);
  }
}

export interface ManifestDeleteDbResult {
  removed: boolean;
  deletedPartIds: number[];
}

/**
 * Applies a backend delete outcome to Dexie:
 * - removes manifest + part track rows only for messages the backend confirms
 *   gone (deleted or already missing);
 * - removes the manifest row only when the manifest AND every listed part are
 *   gone; a partial delete updates the row instead of silently dropping it.
 */
export async function applyTelegramManifestDelete(
  accountId: string,
  row: TelegramManifestRow,
  outcome: TelegramManifestDeleteOutcome,
): Promise<ManifestDeleteDbResult> {
  const goneIds = new Set<number>(outcome.deletedMessageIds);
  for (const failure of outcome.failed) {
    if (failure.code === "missing") goneIds.add(failure.messageId);
  }
  const gonePartIds = row.partMessageIds.filter((id) => goneIds.has(id));
  if (gonePartIds.length > 0) {
    await db.telegramTracks.bulkDelete(
      gonePartIds.map((id) => [accountId, row.peerId, id]),
    );
  }
  const manifestGone = goneIds.has(row.messageId);
  const allPartsGone = row.partMessageIds.every((id) => goneIds.has(id));
  if (manifestGone && allPartsGone) {
    await db.telegramManifests.delete([
      accountId,
      row.peerId,
      row.messageId,
    ]);
    return { removed: true, deletedPartIds: gonePartIds };
  }
  const updated: TelegramManifestRow = {
    ...row,
    parts: row.parts.filter((part) => !goneIds.has(part.messageId)),
    partMessageIds: row.partMessageIds.filter((id) => !goneIds.has(id)),
    status: "incomplete",
  };
  await db.telegramManifests.put(updated);
  return { removed: false, deletedPartIds: gonePartIds };
}


