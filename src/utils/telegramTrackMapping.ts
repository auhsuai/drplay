import type { TelegramTrackRow } from "../db/db";
import type { RootCapabilities } from "./rootFolders";
import { stripAudioExtension } from "./pathUtils";

export const TELEGRAM_TRACK_CAPABILITIES: RootCapabilities = {
  canDownload: true,
  canEdit: false,
  canAddChildren: false,
  canDelete: false,
};

export interface TelegramTrackDisplay {
  id: string;
  title: string;
  artist: string;
  originalName: string;
  size: number | undefined;
  durationSecs: number;
  rootId: string;
  telegramUsername?: string | undefined;
}

export function telegramRootId(peerId: string): string {
  return `telegram-${peerId}`;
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
  };
}
