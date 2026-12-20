import type { TelegramTrackRow } from "../db/db";
import type { RootCapabilities } from "./rootFolders";
import { stripAudioExtension } from "./pathUtils";

export const TELEGRAM_TRACK_CAPABILITIES: RootCapabilities = {
  canDownload: true,
  canEdit: false,
  canAddChildren: false,
  canDelete: false,
};

export const TELEGRAM_GENERAL_TOPIC_ID = 1;
const TELEGRAM_GENERAL_TOPIC_TITLE = "General";
const TELEGRAM_TOPIC_FOLDER_PREFIX = "telegram-topic:";
const TELEGRAM_TOPIC_FOLDER_PATTERN =
  /^telegram-topic:(-[1-9][0-9]*):([1-9][0-9]*)$/;
const TELEGRAM_I32_MAX = 2147483647;

export interface TelegramTopicFolderRef {
  peerId: string;
  topicId: number;
}

export interface TelegramTrackDisplay {
  id: string;
  title: string;
  artist: string;
  originalName: string;
  size: number | undefined;
  durationSecs: number;
  rootId: string;
  telegramUsername?: string | undefined;
  topicId?: number | undefined;
  modifiedTime?: string | undefined;
}

export function telegramRootId(peerId: string): string {
  return `telegram-${peerId}`;
}

export function telegramTopicFolderId(peerId: string, topicId: number): string {
  return `${TELEGRAM_TOPIC_FOLDER_PREFIX}${peerId}:${String(topicId)}`;
}

export function parseTelegramTopicFolderId(
  id: string,
): TelegramTopicFolderRef | null {
  const match = TELEGRAM_TOPIC_FOLDER_PATTERN.exec(id);
  if (!match) return null;
  const peerId = match[1];
  const topicRaw = match[2];
  if (peerId === undefined || topicRaw === undefined) return null;
  const topicId = Number(topicRaw);
  if (
    !Number.isInteger(topicId) ||
    topicId <= 0 ||
    topicId > TELEGRAM_I32_MAX
  ) {
    return null;
  }
  return { peerId, topicId };
}

export function telegramTopicTitle(
  topicId: number,
  title?: string | null,
): string {
  const trimmed = title?.trim() ?? "";
  if (trimmed !== "") return trimmed;
  return topicId === TELEGRAM_GENERAL_TOPIC_ID
    ? TELEGRAM_GENERAL_TOPIC_TITLE
    : `Topic #${String(topicId)}`;
}

export function mapTelegramTrackRow(
  row: TelegramTrackRow,
  telegramUsername?: string | null,
): TelegramTrackDisplay {
  const fileName = row.fileName.trim();
  const metadataTitle = row.title.trim();
  const title =
    metadataTitle ||
    (fileName !== "" ? stripAudioExtension(fileName) : "") ||
    `#${String(row.messageId)}`;
  const originalName = fileName || metadataTitle || title;
  const username = telegramUsername?.trim();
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
  return {
    id: `${row.peerId}:${String(row.messageId)}`,
    title,
    artist: row.performer.trim(),
    originalName,
    size: row.fileSize > 0 ? row.fileSize : undefined,
    durationSecs: row.durationSecs,
    rootId: telegramRootId(row.peerId),
    ...(username !== undefined && username !== ""
      ? { telegramUsername: username }
      : {}),
    ...(topicId !== undefined ? { topicId } : {}),
    ...(modifiedTime !== undefined ? { modifiedTime } : {}),
  };
}
