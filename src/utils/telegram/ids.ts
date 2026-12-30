import type { TelegramTrackTarget } from "./types";

const TELEGRAM_I64_MIN = -9223372036854775808n;
const TELEGRAM_I64_MAX = 9223372036854775807n;
const TELEGRAM_I32_MAX = 2147483647;
const TELEGRAM_TRACK_ID_PATTERN = /^(-?(?:0|[1-9]\d*)):([1-9]\d*)$/;
const TELEGRAM_STREAM_MARKER_PREFIX = "tg-stream://";

/**
 * Safe extension allowlist mirrored from the Rust stream proxy's
 * `mime_for_extension` table (stream_proxy/telegram.rs). Anything outside it
 * is omitted so the proxy falls back to metadata MIME / octet-stream.
 */
const TELEGRAM_STREAM_EXTENSIONS: readonly string[] = [
  "mp3",
  "m4a",
  "m4b",
  "mp4",
  "m4v",
  "aac",
  "flac",
  "ogg",
  "oga",
  "opus",
  "wav",
  "wave",
  "wma",
  "aif",
  "aiff",
  "ape",
  "wv",
  "tak",
  "dsf",
  "dff",
  "webm",
  "mkv",
  "mka",
  "avi",
  "mov",
  "wmv",
  "flv",
  "mpeg",
  "mpg",
  "ogv",
  "3gp",
  "vob",
  "asf",
  "ts",
];

export function parseTelegramTrackId(
  trackId: string,
): TelegramTrackTarget | null {
  const match = TELEGRAM_TRACK_ID_PATTERN.exec(trackId);
  if (!match) return null;
  const peerRaw = match[1];
  const messageRaw = match[2];
  if (peerRaw === undefined || messageRaw === undefined || peerRaw === "-0") {
    return null;
  }
  const messageId = Number(messageRaw);
  if (
    !Number.isInteger(messageId) ||
    messageId <= 0 ||
    messageId > TELEGRAM_I32_MAX
  ) {
    return null;
  }
  const peer = BigInt(peerRaw);
  if (peer < TELEGRAM_I64_MIN || peer > TELEGRAM_I64_MAX) return null;
  if (peer.toString() !== peerRaw) return null;
  return { peerId: peerRaw, messageId };
}

/** Explicit source wins; older persisted tracks without source fall back to id shape. */
export function isTelegramTrack(track: {
  id: string;
  source?: string | null | undefined;
  telegramManifest?: unknown;
}): boolean {
  if (track.source !== undefined && track.source !== null) {
    return track.source === "telegram";
  }
  if (track.telegramManifest !== undefined) return true;
  return parseTelegramTrackId(track.id) !== null;
}

export function isTelegramDriveItem(item: {
  id: string;
  sourceKind?: string | null | undefined;
  trackInfo?: { id: string; source?: string | null | undefined } | undefined;
}): boolean {
  if (item.sourceKind === "telegram") return true;
  if (item.sourceKind !== undefined && item.sourceKind !== null) return false;
  if (item.trackInfo !== undefined) return isTelegramTrack(item.trackInfo);
  return parseTelegramTrackId(item.id) !== null;
}

export function buildTelegramStreamMarker(target: TelegramTrackTarget): string {
  return `${TELEGRAM_STREAM_MARKER_PREFIX}${target.peerId}/${String(target.messageId)}`;
}

const TELEGRAM_USERNAME_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

/** Normalized @username (no @), or null when it is not a valid Telegram username. */
export function normalizeTelegramUsername(raw: string): string | null {
  const clean = raw.trim().replace(/^@/, "");
  return clean !== "" && TELEGRAM_USERNAME_PATTERN.test(clean) ? clean : null;
}

export function isTelegramMessageId(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= TELEGRAM_I32_MAX;
}

/**
 * Public message link for a channel/group with a username. Private chats have
 * no username: return null instead of fabricating a link.
 */
export function buildTelegramMessageUrl(
  username: string | null | undefined,
  messageId: number,
): string | null {
  const clean =
    username === null || username === undefined
      ? null
      : normalizeTelegramUsername(username.replace(/^@/, ""));
  if (clean === null) return null;
  if (!isTelegramMessageId(messageId)) return null;
  return `https://t.me/${clean}/${String(messageId)}`;
}

export function telegramStreamExtension(
  name: string | undefined,
): string | undefined {
  if (!name) return undefined;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  const ext = name.slice(dot + 1).toLowerCase();
  return TELEGRAM_STREAM_EXTENSIONS.includes(ext) ? ext : undefined;
}
