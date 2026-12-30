import type { Track } from "../types";
import {
  buildTelegramMessageUrl,
  isTelegramTrack,
  parseTelegramTrackId,
} from "./telegram";
import { useDriveStore } from "../store/driveStore";
import { parseTelegramManifestTrackId } from "./telegramManifest";

const AUDIO_EXTENSIONS = new Set([
  "mp3",
  "m4a",
  "aac",
  "flac",
  "ogg",
  "oga",
  "opus",
  "wav",
  "wave",
]);

export interface TelegramCopyTrackInput {
  peerId: string;
  messageId: number;
  fileName: string;
  mimeType: string;
  totalSize: number;
  /** True for a split-copy manifest track (copy its parts as one file). */
  manifest?: boolean | undefined;
}

/** Maps a Telegram track to the queue input, or null when it is not a
 * parseable Telegram track. */
export function telegramCopyInputForTrack(
  track: Pick<
    Track,
    "id" | "source" | "title" | "originalName" | "size" | "telegramManifest"
  >,
): TelegramCopyTrackInput | null {
  const manifestTarget = parseTelegramManifestTrackId(track.id);
  if (manifestTarget !== null) {
    const fileName = track.originalName?.trim() || track.title.trim() || track.id;
    return {
      peerId: manifestTarget.peerId,
      messageId: manifestTarget.messageId,
      fileName,
      mimeType: "",
      totalSize: track.size ?? 0,
      manifest: true,
    };
  }
  if (!isTelegramTrack(track)) return null;
  const target = parseTelegramTrackId(track.id);
  if (target === null) return null;
  const fileName = track.originalName?.trim() || track.title.trim() || track.id;
  const dot = fileName.lastIndexOf(".");
  const ext = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : "";
  return {
    peerId: target.peerId,
    messageId: target.messageId,
    fileName,
    mimeType: AUDIO_EXTENSIONS.has(ext) ? "audio/mpeg" : "",
    totalSize: track.size ?? 0,
  };
}

/** Username from the track itself, else from the configured Telegram root. */
export function resolveTelegramUsername(
  track: Pick<Track, "id" | "parentId" | "telegramUsername" | "source">,
): string | null {
  const direct = track.telegramUsername?.trim();
  if (direct !== undefined && direct !== "") return direct;
  const target = parseTelegramTrackId(track.id);
  if (target === null) return null;
  const roots = useDriveStore.getState().rootFolders;
  const root =
    roots.find((entry) => entry.id === track.parentId) ??
    roots.find(
      (entry) =>
        entry.source === "telegram" && entry.telegramPeerId === target.peerId,
    );
  const rootName = root?.telegramUsername?.trim();
  return rootName !== undefined && rootName !== "" ? rootName : null;
}

/** Public Telegram message link for a Telegram track, or null for private. */
export function buildTelegramTrackUrl(track: Track): string | null {
  if (!isTelegramTrack(track)) return null;
  const target = parseTelegramTrackId(track.id);
  if (target === null) return null;
  return buildTelegramMessageUrl(
    resolveTelegramUsername(track),
    target.messageId,
  );
}
