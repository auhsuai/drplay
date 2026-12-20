import {
  TelegramCommandError,
  isRecord,
  readNumber,
  readString,
} from "./errors";
import type {
  TelegramAudioPage,
  TelegramAudioTrack,
  TelegramChat,
  TelegramChatKind,
  TelegramCodeRequestResult,
  TelegramCodeType,
  TelegramDownloadResult,
  TelegramForumTopic,
  TelegramProfile,
  TelegramSignInResult,
  TelegramStatus,
  TelegramTransferMetadata,
} from "./types";

export const UNAVAILABLE_STATUS: TelegramStatus = {
  available: false,
  connected: false,
  profile: null,
};

const CODE_TYPES: readonly TelegramCodeType[] = [
  "app",
  "sms",
  "call",
  "email",
  "unknown",
];

function isTelegramCodeType(value: unknown): value is TelegramCodeType {
  return (
    typeof value === "string" &&
    (CODE_TYPES as readonly string[]).includes(value)
  );
}

function normalizeProfile(value: unknown): TelegramProfile | null {
  if (!isRecord(value)) return null;
  const id =
    typeof value.id === "number"
      ? value.id
      : typeof value.id === "string"
        ? Number(value.id)
        : Number.NaN;
  if (!Number.isFinite(id)) return null;
  return {
    id,
    firstName: readString(value.firstName),
    lastName: readString(value.lastName),
    fullName: readString(value.fullName) ?? "",
    username: readString(value.username),
    avatarDataUrl: readString(value.avatarDataUrl),
  };
}

export function normalizeStatus(value: unknown): TelegramStatus {
  if (!isRecord(value)) return { ...UNAVAILABLE_STATUS };
  return {
    available: value.available === true,
    connected: value.connected === true,
    profile: normalizeProfile(value.profile),
  };
}

export function normalizeCodeResult(value: unknown): TelegramCodeRequestResult {
  if (!isRecord(value) || typeof value.flowId !== "string") {
    throw new TelegramCommandError("server_error");
  }
  return {
    flowId: value.flowId,
    codeType: isTelegramCodeType(value.codeType) ? value.codeType : "unknown",
    codeLength: readNumber(value.codeLength),
    timeoutSecs: readNumber(value.timeoutSecs),
    nextCodeType: readString(value.nextCodeType),
    emailPattern: readString(value.emailPattern),
  };
}

export function normalizeSignInResult(value: unknown): TelegramSignInResult {
  if (!isRecord(value)) throw new TelegramCommandError("server_error");
  if (value.status === "connected") {
    const profile = normalizeProfile(value.profile);
    if (!profile) throw new TelegramCommandError("server_error");
    return { status: "connected", profile };
  }
  if (value.status === "password_required") {
    return { status: "password_required", hint: readString(value.hint) };
  }
  throw new TelegramCommandError("server_error");
}

function readNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function normalizeChatKind(value: unknown): TelegramChatKind {
  return value === "channel" || value === "group" ? value : "unknown";
}

function normalizeChat(value: unknown): TelegramChat | null {
  if (!isRecord(value)) return null;
  const peerId = readString(value.peerId)?.trim() ?? "";
  if (peerId === "") return null;
  const title = readString(value.title)?.trim() ?? "";
  const usernameRaw = readString(value.username)?.trim() ?? "";
  const username = usernameRaw.replace(/^@/, "");
  return {
    peerId,
    title: title === "" ? "Untitled" : title,
    kind: normalizeChatKind(value.kind),
    username: username === "" ? null : username,
    forum: value.forum === true,
  };
}

export function normalizeChatList(value: unknown): TelegramChat[] {
  if (!Array.isArray(value)) throw new TelegramCommandError("server_error");
  const chats: TelegramChat[] = [];
  for (const entry of value) {
    const chat = normalizeChat(entry);
    if (chat !== null) chats.push(chat);
  }
  return chats;
}

function normalizeForumTopic(value: unknown): TelegramForumTopic | null {
  if (!isRecord(value)) return null;
  const id = readNumber(value.id);
  if (id === null || !Number.isInteger(id) || id <= 0) return null;
  const title = readString(value.title)?.trim() ?? "";
  return {
    id,
    title,
    iconColor: readNumber(value.iconColor),
    iconEmojiId: readString(value.iconEmojiId),
    closed: value.closed === true,
    hidden: value.hidden === true,
  };
}

export function normalizeForumTopics(value: unknown): TelegramForumTopic[] {
  if (!Array.isArray(value)) throw new TelegramCommandError("server_error");
  const topics: TelegramForumTopic[] = [];
  const seen = new Set<number>();
  for (const entry of value) {
    const topic = normalizeForumTopic(entry);
    if (topic === null || seen.has(topic.id)) continue;
    seen.add(topic.id);
    topics.push(topic);
  }
  return topics;
}

function normalizeModifiedTime(value: unknown): string | null {
  const seconds = readNumber(value);
  if (seconds === null || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeAudioTrack(value: unknown): TelegramAudioTrack | null {
  if (!isRecord(value)) return null;
  const peerId = readString(value.peerId)?.trim() ?? "";
  if (peerId === "") return null;
  const messageId = readNumber(value.messageId);
  if (messageId === null) return null;
  const topicId = readNumber(value.topicId);
  return {
    peerId,
    messageId,
    title: readString(value.title) ?? "",
    performer: readString(value.performer) ?? "",
    durationSecs: readNonNegativeNumber(value.durationSecs),
    fileName: readString(value.fileName) ?? "",
    fileSize: readNonNegativeNumber(value.fileSize),
    topicId: topicId !== null && topicId > 0 ? topicId : null,
    modifiedTime: normalizeModifiedTime(value.modifiedTime),
  };
}

export function normalizeAudioPage(value: unknown): TelegramAudioPage {
  if (!isRecord(value)) return { tracks: [], nextOffsetId: null };
  const rawTracks = Array.isArray(value.tracks) ? value.tracks : [];
  const tracks: TelegramAudioTrack[] = [];
  for (const entry of rawTracks) {
    const track = normalizeAudioTrack(entry);
    if (track !== null) tracks.push(track);
  }
  return { tracks, nextOffsetId: readNumber(value.nextOffsetId) };
}

export function normalizeTransferMetadata(value: unknown): TelegramTransferMetadata {
  if (!isRecord(value)) throw new TelegramCommandError("server_error");
  const peerRaw = value.peerId;
  const peerId =
    typeof peerRaw === "number" && Number.isFinite(peerRaw)
      ? String(peerRaw)
      : readString(peerRaw);
  const messageId = readNumber(value.messageId);
  if (peerId === null || messageId === null) {
    throw new TelegramCommandError("server_error");
  }
  return {
    peerId,
    messageId,
    size: readNonNegativeNumber(value.size),
    fileName: readString(value.fileName) ?? "",
    durationSecs: readNonNegativeNumber(value.durationSecs),
    bitrateBps: readNonNegativeNumber(value.bitrateBps),
    mimeType: readString(value.mimeType) ?? "",
  };
}

export function normalizeDownloadResult(value: unknown): TelegramDownloadResult {
  if (
    !isRecord(value) ||
    typeof value.path !== "string" ||
    typeof value.size !== "number" ||
    typeof value.resumed !== "boolean"
  ) {
    throw new TelegramCommandError("server_error");
  }
  return { path: value.path, size: value.size, resumed: value.resumed };
}
