import { normalizeDriveId } from "../utils/driveLink";
import {
  isTelegramMessageId,
  normalizeTelegramUsername,
} from "../utils/telegram";

export type DriveLinkKind = "folder" | "file" | "any";

export interface ParsedDriveLink {
  id: string;
  linkKind: DriveLinkKind;
  resourceKey?: string;
}

export interface ParsedTelegramLink {
  username?: string;
  channelId?: string;
  messageId: number;
  topicId?: number;
}

export type OmniboxCandidate =
  | { type: "search"; raw: string }
  | { type: "unsupported-link"; raw: string }
  | { type: "id"; id: string; valid: boolean; raw: string }
  | { type: "bare-id"; id: string; raw: string }
  | {
      type: "drive-link";
      id: string;
      linkKind: DriveLinkKind;
      resourceKey?: string;
      raw: string;
    }
  | {
      type: "telegram-link";
      username?: string;
      channelId?: string;
      messageId: number;
      topicId?: number;
      raw: string;
    };

const DRIVE_ID_SHAPE = /^[A-Za-z0-9_-]{25,44}$/;
const LINK_ID_CHARS = /^[A-Za-z0-9_-]+$/;
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const EXPLICIT_UNSUPPORTED_SCHEME =
  /^(?:mailto|ftp|file|tel|data|javascript):/i;
const KNOWN_HOST_PREFIX =
  /^(?:www\.)?(?:drive\.google\.com|docs\.google\.com|t\.me|telegram\.me|telegram\.dog)(?:[/?#:]|$)/i;
const TELEGRAM_HOSTS = new Set(["t.me", "telegram.me", "telegram.dog"]);
const TELEGRAM_PRIVATE_CHANNEL = /^\d+$/;

export function isDriveIdShape(value: string): boolean {
  return DRIVE_ID_SHAPE.test(value);
}

function isUrlLike(raw: string): boolean {
  return (
    SCHEME_PREFIX.test(raw) ||
    EXPLICIT_UNSUPPORTED_SCHEME.test(raw) ||
    /^www\./i.test(raw) ||
    KNOWN_HOST_PREFIX.test(raw)
  );
}

function parseUrlCandidate(raw: string): URL | null {
  const input =
    SCHEME_PREFIX.test(raw) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)
      ? raw
      : `https://${raw}`;
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function readResourceKey(url: URL): string | undefined {
  const raw = url.searchParams.get("resourcekey");
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Parse a Google Drive folder/file/open link, or null when it is not one. */
export function parseDriveLink(raw: string): ParsedDriveLink | null {
  const url = parseUrlCandidate(raw.trim());
  if (url === null) return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "drive.google.com") return null;

  const segments = url.pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(decodeSegment);

  let id: string | undefined;
  let linkKind: DriveLinkKind = "any";

  const foldersIndex = segments.indexOf("folders");
  if (foldersIndex >= 0) {
    const candidate = segments[foldersIndex + 1];
    if (candidate !== undefined && LINK_ID_CHARS.test(candidate)) {
      id = candidate;
      linkKind = "folder";
    }
  }

  if (id === undefined) {
    const fileIndex = segments.indexOf("file");
    if (fileIndex >= 0) {
      for (let index = fileIndex + 1; index < segments.length - 1; index += 1) {
        if (segments[index] === "d") {
          const candidate = segments[index + 1];
          if (candidate !== undefined && LINK_ID_CHARS.test(candidate)) {
            id = candidate;
            linkKind = "file";
          }
          break;
        }
      }
    }
  }

  if (id === undefined) {
    const queryId = url.searchParams.get("id");
    if (queryId !== null && LINK_ID_CHARS.test(queryId.trim())) {
      id = queryId.trim();
      linkKind = "any";
    }
  }

  if (id === undefined) return null;
  const normalizedId = normalizeDriveId(id);
  if (normalizedId === "") return null;
  const resourceKey = readResourceKey(url);
  return {
    id: normalizedId,
    linkKind,
    ...(resourceKey !== undefined ? { resourceKey } : {}),
  };
}

function parsePositiveInt(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const value = Number(raw);
  return isTelegramMessageId(value) ? value : null;
}

/** Parse a Telegram public/private message link, or null when it is not one. */
export function parseTelegramLink(raw: string): ParsedTelegramLink | null {
  const url = parseUrlCandidate(raw.trim());
  if (url === null) return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (!TELEGRAM_HOSTS.has(host)) return null;

  const rawSegments = url.pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(decodeSegment);
  const segments =
    rawSegments[0] === "s" && rawSegments.length > 1
      ? rawSegments.slice(1)
      : rawSegments;

  const queryTopicRaw = url.searchParams.get("thread");
  const queryTopic =
    queryTopicRaw === null ? null : parsePositiveInt(queryTopicRaw);

  if (segments[0] === "c") {
    const channelId = segments[1];
    if (channelId === undefined || !TELEGRAM_PRIVATE_CHANNEL.test(channelId)) {
      return null;
    }
    if (segments.length === 3) {
      const messageId = parsePositiveInt(segments[2] ?? "");
      if (messageId === null) return null;
      return {
        channelId,
        messageId,
        ...(queryTopic !== null ? { topicId: queryTopic } : {}),
      };
    }
    if (segments.length >= 4) {
      const topicId = parsePositiveInt(segments[2] ?? "");
      const messageId = parsePositiveInt(segments[3] ?? "");
      if (topicId === null || messageId === null) return null;
      return { channelId, topicId, messageId };
    }
    return null;
  }

  const usernameRaw = segments[0];
  if (usernameRaw === undefined) return null;
  const username = normalizeTelegramUsername(usernameRaw);
  if (username === null) return null;

  if (segments.length === 2) {
    const messageId = parsePositiveInt(segments[1] ?? "");
    if (messageId === null) return null;
    return {
      username,
      messageId,
      ...(queryTopic !== null ? { topicId: queryTopic } : {}),
    };
  }
  if (segments.length >= 3) {
    const topicId = parsePositiveInt(segments[1] ?? "");
    const messageId = parsePositiveInt(segments[2] ?? "");
    if (topicId === null || messageId === null) return null;
    return {
      username,
      topicId: queryTopic ?? topicId,
      messageId,
    };
  }
  return null;
}

export function classifyOmniboxInput(raw: string): OmniboxCandidate {
  const trimmed = raw.trim();
  if (trimmed === "") return { type: "search", raw: "" };

  if (/^id:/i.test(trimmed)) {
    const remainder = normalizeDriveId(trimmed.slice(3));
    return {
      type: "id",
      id: remainder,
      valid: isDriveIdShape(remainder),
      raw: trimmed,
    };
  }

  if (isUrlLike(trimmed)) {
    const drive = parseDriveLink(trimmed);
    if (drive !== null) {
      return {
        type: "drive-link",
        id: drive.id,
        linkKind: drive.linkKind,
        ...(drive.resourceKey !== undefined
          ? { resourceKey: drive.resourceKey }
          : {}),
        raw: trimmed,
      };
    }
    const telegram = parseTelegramLink(trimmed);
    if (telegram !== null) {
      return {
        type: "telegram-link",
        ...(telegram.username !== undefined
          ? { username: telegram.username }
          : {}),
        ...(telegram.channelId !== undefined
          ? { channelId: telegram.channelId }
          : {}),
        messageId: telegram.messageId,
        ...(telegram.topicId !== undefined
          ? { topicId: telegram.topicId }
          : {}),
        raw: trimmed,
      };
    }
    return { type: "unsupported-link", raw: trimmed };
  }

  const normalizedId = normalizeDriveId(trimmed);
  if (isDriveIdShape(normalizedId)) {
    return { type: "bare-id", id: normalizedId, raw: trimmed };
  }

  return { type: "search", raw: trimmed };
}
