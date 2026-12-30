import type {
  TelegramManifestPartRow,
  TelegramManifestRow,
  TelegramTrackRow,
} from "../db/db";
import type {
  TrackTelegramManifest,
  TrackTelegramManifestPart,
} from "../types";
import { parseTelegramTrackId } from "./telegram/ids";
import type { TelegramTrackTarget } from "./telegram/types";
import { telegramRootId } from "./telegramTrackMapping";

export const TELEGRAM_MANIFEST_ERROR_CODES = [
  "manifest_too_large",
  "manifest_unreadable",
  "invalid_json",
  "unsupported_schema",
  "unsupported_version",
  "invalid_manifest",
  "empty_parts",
  "too_many_parts",
  "invalid_part_index",
  "invalid_part_size",
  "invalid_part_sha256",
  "invalid_part_message_id",
  "duplicate_part_message_id",
  "part_name_mismatch",
  "total_size_mismatch",
  "invalid_sha256",
  "invalid_total_size",
  "invalid_original_name",
  "manifest_not_found",
  "manifest_incomplete",
  "unknown",
] as const;

export type TelegramManifestErrorCode =
  (typeof TELEGRAM_MANIFEST_ERROR_CODES)[number];

export type TelegramManifestErrorKey =
  `telegram.manifest.errors.${TelegramManifestErrorCode}`;

export function isTelegramManifestErrorCode(code: string): boolean {
  return (TELEGRAM_MANIFEST_ERROR_CODES as readonly string[]).includes(code);
}

export function manifestErrorKey(
  code: string | null | undefined,
): TelegramManifestErrorKey {
  const known =
    code !== null && code !== undefined && isTelegramManifestErrorCode(code);
  return `telegram.manifest.errors.${known ? code : "unknown"}` as TelegramManifestErrorKey;
}

export const TELEGRAM_MANIFEST_ID_PREFIX = "tgmanifest:";
export const TELEGRAM_MANIFEST_FILE_SUFFIX = ".drplay-manifest.json";

const TELEGRAM_MANIFEST_ID_PATTERN = /^tgmanifest:(-?\d+):([1-9]\d*)$/;

/** Split-copy part file names end in `.` followed by at least 3 digits. */
export function isTelegramPartFileName(fileName: string): boolean {
  const trimmed = fileName.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return false;
  const suffix = trimmed.slice(dot + 1);
  return suffix.length >= 3 && /^\d+$/.test(suffix);
}

export function isTelegramPartTrack(
  row: Pick<TelegramTrackRow, "fileName">,
): boolean {
  return isTelegramPartFileName(row.fileName);
}

export function isTelegramManifestTrackId(trackId: string): boolean {
  return TELEGRAM_MANIFEST_ID_PATTERN.test(trackId);
}

export function telegramManifestTrackId(
  peerId: string,
  messageId: number,
): string {
  return `${TELEGRAM_MANIFEST_ID_PREFIX}${peerId}:${String(messageId)}`;
}

export function parseTelegramManifestTrackId(
  trackId: string,
): TelegramTrackTarget | null {
  if (!isTelegramManifestTrackId(trackId)) return null;
  return parseTelegramTrackId(trackId.slice(TELEGRAM_MANIFEST_ID_PREFIX.length));
}

const MANIFEST_MAX_MESSAGE_ID = 2147483647;

/** Returns validated ordered parts only when the manifest is fully playable. */
export function playableTelegramManifestParts(
  manifest: TrackTelegramManifest,
): TrackTelegramManifestPart[] | null {
  if (manifest.status !== "ok") return null;
  if (
    manifest.partCount <= 0 ||
    manifest.okCount !== manifest.partCount ||
    manifest.missingCount !== 0 ||
    manifest.corruptCount !== 0
  ) {
    return null;
  }
  const rawParts: unknown = manifest.parts;
  if (!Array.isArray(rawParts) || rawParts.length !== manifest.partCount) {
    return null;
  }
  const parts: TrackTelegramManifestPart[] = [];
  const seenMessageIds = new Set<number>();
  let totalSize = 0;
  for (const rawPart of rawParts) {
    if (rawPart === null || typeof rawPart !== "object") return null;
    const { messageId, size } = rawPart as {
      messageId?: unknown;
      size?: unknown;
    };
    if (
      typeof messageId !== "number" ||
      !Number.isInteger(messageId) ||
      messageId <= 0 ||
      messageId > MANIFEST_MAX_MESSAGE_ID ||
      seenMessageIds.has(messageId)
    ) {
      return null;
    }
    if (
      typeof size !== "number" ||
      !Number.isInteger(size) ||
      size <= 0 ||
      !Number.isSafeInteger(size)
    ) {
      return null;
    }
    totalSize += size;
    if (!Number.isSafeInteger(totalSize)) return null;
    seenMessageIds.add(messageId);
    parts.push({ messageId, size });
  }
  return parts;
}

/** Playback identity for a fully valid manifest track, else null. */
export function telegramManifestPlaybackTarget(track: {
  id: string;
  telegramManifest?: TrackTelegramManifest | undefined;
}): { peerId: string; messageId: number; parts: TrackTelegramManifestPart[] } | null {
  const manifest = track.telegramManifest;
  if (manifest === undefined) return null;
  const target = parseTelegramManifestTrackId(track.id);
  if (
    target === null ||
    target.peerId !== manifest.peerId ||
    target.messageId !== manifest.messageId
  ) {
    return null;
  }
  const parts = playableTelegramManifestParts(manifest);
  if (parts === null) return null;
  return { peerId: manifest.peerId, messageId: manifest.messageId, parts };
}

export function isTelegramManifestFileName(fileName: string): boolean {
  const trimmed = fileName.trim().toLowerCase();
  return (
    trimmed.endsWith(TELEGRAM_MANIFEST_FILE_SUFFIX) &&
    trimmed.length > TELEGRAM_MANIFEST_FILE_SUFFIX.length
  );
}

export function stripManifestFileSuffix(fileName: string): string {
  const trimmed = fileName.trim();
  if (isTelegramManifestFileName(trimmed)) {
    return trimmed.slice(0, -TELEGRAM_MANIFEST_FILE_SUFFIX.length);
  }
  return trimmed;
}

export interface TelegramManifestCounts {
  partCount: number;
  okCount: number;
  missingCount: number;
  corruptCount: number;
}

export function countManifestParts(
  parts: readonly Pick<TelegramManifestPartRow, "status">[],
): TelegramManifestCounts {
  let okCount = 0;
  let missingCount = 0;
  let corruptCount = 0;
  for (const part of parts) {
    if (part.status === "ok") okCount += 1;
    else if (part.status === "missing") missingCount += 1;
    else corruptCount += 1;
  }
  return {
    partCount: parts.length,
    okCount,
    missingCount,
    corruptCount,
  };
}

export interface TelegramManifestDisplay {
  id: string;
  title: string;
  originalName: string;
  artist: string;
  size: number | undefined;
  rootId: string;
  topicId?: number | undefined;
  modifiedTime?: string | undefined;
  status: TelegramManifestRow["status"];
  errorCode?: string | undefined;
  counts: TelegramManifestCounts;
}

export function mapTelegramManifestRow(
  row: TelegramManifestRow,
): TelegramManifestDisplay {
  const stripped = stripManifestFileSuffix(row.fileName);
  const originalName =
    (row.originalName?.trim() ?? "") || stripped || `#${String(row.messageId)}`;
  const topicId =
    typeof row.topicId === "number" &&
    Number.isFinite(row.topicId) &&
    row.topicId > 0
      ? row.topicId
      : undefined;
  const modifiedTime =
    typeof row.modifiedTime === "string" && row.modifiedTime !== ""
      ? row.modifiedTime
      : undefined;
  const errorCode =
    typeof row.errorCode === "string" && row.errorCode !== ""
      ? row.errorCode
      : undefined;
  return {
    id: telegramManifestTrackId(row.peerId, row.messageId),
    title: originalName,
    originalName,
    artist: "",
    size: row.totalSize > 0 ? row.totalSize : undefined,
    rootId: telegramRootId(row.peerId),
    status: row.status,
    counts: countManifestParts(row.parts),
    ...(topicId !== undefined ? { topicId } : {}),
    ...(modifiedTime !== undefined ? { modifiedTime } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

export function manifestSummary(
  row: Pick<TelegramManifestRow, "peerId" | "messageId" | "status" | "errorCode" | "parts">,
): TrackTelegramManifest {
  const counts = countManifestParts(row.parts);
  const errorCode =
    typeof row.errorCode === "string" && row.errorCode !== ""
      ? row.errorCode
      : undefined;
  return {
    peerId: row.peerId,
    messageId: row.messageId,
    status: row.status,
    partCount: counts.partCount,
    okCount: counts.okCount,
    missingCount: counts.missingCount,
    corruptCount: counts.corruptCount,
    ...(errorCode !== undefined ? { errorCode } : {}),
    parts: row.parts.map((part) => ({
      messageId: part.messageId,
      size: part.size,
    })),
  };
}
