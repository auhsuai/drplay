import { invoke } from "@tauri-apps/api/core";
import type { Channel } from "@tauri-apps/api/core";
import type { FileDownloadProgressEvent } from "../fileDownload";

export const TELEGRAM_COMMANDS = {
  status: "telegram_status",
  requestCode: "telegram_request_code",
  resendCode: "telegram_resend_code",
  signIn: "telegram_sign_in",
  checkPassword: "telegram_check_password",
  cancelLogin: "telegram_cancel_login",
  refreshProfile: "telegram_refresh_profile",
  logout: "telegram_logout",
  listChats: "telegram_list_joined_chats",
  listForumTopics: "telegram_list_forum_topics",
  fetchAudioPage: "telegram_fetch_audio_page",
  transferPrepare: "telegram_transfer_prepare",
  setPremium: "telegram_set_premium",
  setPlayback: "telegram_set_playback",
  clearPlayback: "telegram_clear_playback",
  reportBuffer: "telegram_report_buffer",
  prefetchTrack: "telegram_prefetch_track",
  startDownload: "telegram_start_download",
  pauseDownload: "telegram_pause_download",
  resumeDownload: "telegram_resume_download",
  cancelDownload: "telegram_cancel_download",
} as const;

export type TelegramCodeType = "app" | "sms" | "call" | "email" | "unknown";

export type TelegramLoginErrorCode =
  | "not_configured"
  | "invalid_phone"
  | "invalid_code"
  | "code_expired"
  | "password_invalid"
  | "flood_wait"
  | "network"
  | "sign_up_required"
  | "restart_required"
  | "server_error"
  | "io_error";

export type TelegramTransferErrorCode =
  | "premium_flood_wait"
  | "invalid_peer"
  | "invalid_request"
  | "file_not_found"
  | "file_reference_error"
  | "file_reference_expired"
  | "file_reference_invalid"
  | "file_migrate"
  | "cdn_redirect"
  | "cdn_verify_failed"
  | "cdn_error"
  | "transfer_failed"
  | "cache_error"
  | "scheduler_error"
  | "cancelled"
  | "already_in_progress"
  | "unknown_download"
  | "waiting"
  | "file_missing"
  | "forbidden"
  | "rate_limited"
  | "unauthorized"
  | "auth_refresh"
  | "idle_timeout"
  | "invalid_path"
  | "already_exists"
  | "insufficient_space"
  | "size_mismatch"
  | "checksum_mismatch"
  | "publish_failed"
  | "io"
  | "http_status";

export type TelegramErrorCode =
  TelegramLoginErrorCode | TelegramTransferErrorCode;

const TELEGRAM_ERROR_CODES: readonly TelegramErrorCode[] = [
  "not_configured",
  "invalid_phone",
  "invalid_code",
  "code_expired",
  "password_invalid",
  "flood_wait",
  "premium_flood_wait",
  "network",
  "sign_up_required",
  "restart_required",
  "server_error",
  "io_error",
  "invalid_peer",
  "invalid_request",
  "file_not_found",
  "file_reference_error",
  "file_reference_expired",
  "file_reference_invalid",
  "file_migrate",
  "cdn_redirect",
  "cdn_verify_failed",
  "cdn_error",
  "transfer_failed",
  "cache_error",
  "scheduler_error",
  "cancelled",
  "already_in_progress",
  "unknown_download",
  "waiting",
  "file_missing",
  "forbidden",
  "rate_limited",
  "unauthorized",
  "auth_refresh",
  "idle_timeout",
  "invalid_path",
  "already_exists",
  "insufficient_space",
  "size_mismatch",
  "checksum_mismatch",
  "publish_failed",
  "io",
  "http_status",
];

const CODE_TYPES: readonly TelegramCodeType[] = [
  "app",
  "sms",
  "call",
  "email",
  "unknown",
];

export interface TelegramProfile {
  id: number;
  firstName: string | null;
  lastName: string | null;
  fullName: string;
  username: string | null;
  avatarDataUrl: string | null;
}

export interface TelegramStatus {
  available: boolean;
  connected: boolean;
  profile: TelegramProfile | null;
}

export interface TelegramCodeRequestResult {
  flowId: string;
  codeType: TelegramCodeType;
  codeLength: number | null;
  timeoutSecs: number | null;
  nextCodeType: string | null;
  emailPattern: string | null;
}

export type TelegramSignInResult =
  | { status: "connected"; profile: TelegramProfile }
  | { status: "password_required"; hint: string | null };

export type TelegramChatKind = "channel" | "group" | "unknown";

export interface TelegramChat {
  peerId: string;
  title: string;
  kind: TelegramChatKind;
  username: string | null;
  forum: boolean;
}

export interface TelegramForumTopic {
  id: number;
  title: string;
  iconColor: number | null;
  iconEmojiId: string | null;
  closed: boolean;
  hidden: boolean;
}

export interface TelegramAudioTrack {
  peerId: string;
  messageId: number;
  title: string;
  performer: string;
  durationSecs: number;
  fileName: string;
  fileSize: number;
  topicId: number | null;
  /**
   * ISO-8601 modified time converted from the backend's Telegram
   * `modifiedTime` (Unix seconds: edit_date if present, else date).
   */
  modifiedTime: string | null;
}

export interface TelegramAudioPage {
  tracks: TelegramAudioTrack[];
  nextOffsetId: number | null;
}

export interface TelegramTrackTarget {
  peerId: string;
  messageId: number;
}

export interface TelegramTransferMetadata {
  peerId: string;
  messageId: number;
  size: number;
  fileName: string;
  durationSecs: number;
  bitrateBps: number;
  mimeType: string;
}

export interface TelegramDownloadRequest {
  downloadId: string;
  peerId: string;
  messageId: number;
  destPath: string;
  expectedSize?: number;
}

export interface TelegramDownloadResult {
  path: string;
  size: number;
  resumed: boolean;
}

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
  "mp4",
  "m4v",
  "aac",
  "flac",
  "ogg",
  "oga",
  "opus",
  "wav",
  "wave",
  "webm",
  "mkv",
  "mka",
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
}): boolean {
  if (track.source !== undefined && track.source !== null) {
    return track.source === "telegram";
  }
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

/**
 * Public message link for a channel/group with a username. Private chats have
 * no username: return null instead of fabricating a link.
 */
export function buildTelegramMessageUrl(
  username: string | null | undefined,
  messageId: number,
): string | null {
  const clean = username?.trim().replace(/^@/, "") ?? "";
  if (clean === "" || !TELEGRAM_USERNAME_PATTERN.test(clean)) return null;
  if (
    !Number.isInteger(messageId) ||
    messageId <= 0 ||
    messageId > TELEGRAM_I32_MAX
  ) {
    return null;
  }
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

export interface BufferedSnapshot {
  duration?: number | undefined;
  currentTime: number;
  buffered: {
    length: number;
    start(index: number): number;
    end(index: number): number;
  };
}

/** Contiguous buffered seconds ahead of the playhead, clamped to duration when known. */
export function bufferAheadSecs(snapshot: BufferedSnapshot): number | null {
  const { currentTime, buffered } = snapshot;
  if (!Number.isFinite(currentTime) || currentTime < 0) return null;
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      ranges.push({ start, end });
    }
  }
  let position = currentTime;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const range of ranges) {
      if (range.start <= position && range.end > position) {
        position = range.end;
        progressed = true;
      }
    }
  }
  let ahead = Math.max(0, position - currentTime);
  const duration = snapshot.duration;
  if (
    typeof duration === "number" &&
    Number.isFinite(duration) &&
    duration > 0
  ) {
    ahead = Math.min(ahead, Math.max(0, duration - currentTime));
  }
  return ahead;
}

export interface TelegramAudioPageOptions {
  offsetId?: number | null;
  minId?: number | null;
  topicId?: number | null;
}

export class TelegramCommandError extends Error {
  readonly code: TelegramErrorCode;
  readonly retryAfterSecs: number | null;
  readonly hint: string | null;

  constructor(
    code: TelegramErrorCode,
    details: { retryAfterSecs?: number | null; hint?: string | null } = {},
  ) {
    super(code);
    this.name = "TelegramCommandError";
    this.code = code;
    this.retryAfterSecs = details.retryAfterSecs ?? null;
    this.hint = details.hint ?? null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isTelegramErrorCode(value: string): value is TelegramErrorCode {
  return (TELEGRAM_ERROR_CODES as readonly string[]).includes(value);
}

function isTelegramCodeType(value: unknown): value is TelegramCodeType {
  return (
    typeof value === "string" &&
    (CODE_TYPES as readonly string[]).includes(value)
  );
}

/** Map any invoke rejection to the backend's structured error payload. */
export function normalizeTelegramError(err: unknown): TelegramCommandError {
  if (err instanceof TelegramCommandError) return err;
  if (isRecord(err) && typeof err.code === "string") {
    return new TelegramCommandError(
      isTelegramErrorCode(err.code) ? err.code : "server_error",
      {
        retryAfterSecs: readNumber(err.retryAfterSecs),
        hint: readString(err.hint),
      },
    );
  }
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const code: TelegramErrorCode =
    /network|offline|connection|failed to fetch|unreachable/i.test(message)
      ? "network"
      : "server_error";
  return new TelegramCommandError(code);
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const UNAVAILABLE_STATUS: TelegramStatus = {
  available: false,
  connected: false,
  profile: null,
};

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

function normalizeStatus(value: unknown): TelegramStatus {
  if (!isRecord(value)) return { ...UNAVAILABLE_STATUS };
  return {
    available: value.available === true,
    connected: value.connected === true,
    profile: normalizeProfile(value.profile),
  };
}

function normalizeCodeResult(value: unknown): TelegramCodeRequestResult {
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

function normalizeSignInResult(value: unknown): TelegramSignInResult {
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

function normalizeChatList(value: unknown): TelegramChat[] {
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

function normalizeForumTopics(value: unknown): TelegramForumTopic[] {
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

function normalizeAudioPage(value: unknown): TelegramAudioPage {
  if (!isRecord(value)) return { tracks: [], nextOffsetId: null };
  const rawTracks = Array.isArray(value.tracks) ? value.tracks : [];
  const tracks: TelegramAudioTrack[] = [];
  for (const entry of rawTracks) {
    const track = normalizeAudioTrack(entry);
    if (track !== null) tracks.push(track);
  }
  return { tracks, nextOffsetId: readNumber(value.nextOffsetId) };
}

function normalizeTransferMetadata(value: unknown): TelegramTransferMetadata {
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

function normalizeDownloadResult(value: unknown): TelegramDownloadResult {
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

async function invokeCommand<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  normalize: (value: unknown) => T,
): Promise<T> {
  try {
    const raw = await invoke<unknown>(command, args);
    return normalize(raw);
  } catch (err) {
    throw normalizeTelegramError(err);
  }
}

/** Silent availability probe: never throws, never calls invoke outside Tauri. */
export async function getTelegramStatus(): Promise<TelegramStatus> {
  if (!isTauriRuntime()) return { ...UNAVAILABLE_STATUS };
  try {
    const raw = await invoke<unknown>(TELEGRAM_COMMANDS.status);
    return normalizeStatus(raw);
  } catch {
    return { ...UNAVAILABLE_STATUS };
  }
}

export async function requestTelegramCode(
  phone: string,
): Promise<TelegramCodeRequestResult> {
  return invokeCommand(
    TELEGRAM_COMMANDS.requestCode,
    { phone },
    normalizeCodeResult,
  );
}

export async function resendTelegramCode(
  flowId: string,
): Promise<TelegramCodeRequestResult> {
  return invokeCommand(
    TELEGRAM_COMMANDS.resendCode,
    { flowId },
    normalizeCodeResult,
  );
}

export async function signInTelegram(
  flowId: string,
  code: string,
): Promise<TelegramSignInResult> {
  return invokeCommand(
    TELEGRAM_COMMANDS.signIn,
    { flowId, code },
    normalizeSignInResult,
  );
}

export async function checkTelegramPassword(
  flowId: string,
  password: string,
): Promise<TelegramSignInResult> {
  return invokeCommand(
    TELEGRAM_COMMANDS.checkPassword,
    { flowId, password },
    normalizeSignInResult,
  );
}

/** Best-effort cancel: abandoning the dialog must never surface an error. */
export async function cancelTelegramLogin(flowId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke<unknown>(TELEGRAM_COMMANDS.cancelLogin, { flowId });
  } catch {
    // The local flow is already discarded; the backend pending flow is harmless.
  }
}

export async function refreshTelegramProfile(): Promise<TelegramStatus> {
  return invokeCommand(
    TELEGRAM_COMMANDS.refreshProfile,
    undefined,
    normalizeStatus,
  );
}

export async function logoutTelegram(): Promise<TelegramStatus> {
  return invokeCommand(TELEGRAM_COMMANDS.logout, undefined, normalizeStatus);
}

/** Explicit user action: errors surface as normalized TelegramCommandError. */
export async function listTelegramChats(): Promise<TelegramChat[]> {
  return invokeCommand(
    TELEGRAM_COMMANDS.listChats,
    undefined,
    normalizeChatList,
  );
}

/** Explicit user action: errors surface as normalized TelegramCommandError. */
export async function listTelegramForumTopics(
  peerId: string,
): Promise<TelegramForumTopic[]> {
  return invokeCommand(
    TELEGRAM_COMMANDS.listForumTopics,
    { peerId },
    normalizeForumTopics,
  );
}

/** Explicit user action: errors surface as normalized TelegramCommandError. */
export async function fetchTelegramAudioPage(
  peerId: string,
  options: TelegramAudioPageOptions = {},
): Promise<TelegramAudioPage> {
  return invokeCommand(
    TELEGRAM_COMMANDS.fetchAudioPage,
    {
      peerId,
      offsetId: options.offsetId ?? null,
      minId: options.minId ?? null,
      topicId: options.topicId ?? null,
    },
    normalizeAudioPage,
  );
}

/** Transfer metadata prepare for playback and downloads. */
export async function prepareTelegramTransfer(
  peerId: string,
  messageId: number,
): Promise<TelegramTransferMetadata> {
  return invokeCommand(
    TELEGRAM_COMMANDS.transferPrepare,
    { peerId, messageId },
    normalizeTransferMetadata,
  );
}

export async function setTelegramPremium(premium: boolean): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.setPremium,
    { premium },
    () => undefined,
  );
}

export async function setTelegramPlayback(
  peerId: string,
  messageId: number,
): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.setPlayback,
    { peerId, messageId },
    () => undefined,
  );
}

export async function clearTelegramPlayback(): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.clearPlayback,
    undefined,
    () => undefined,
  );
}

export async function reportTelegramBuffer(
  bufferAheadSecs: number,
): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.reportBuffer,
    { bufferAheadSecs },
    () => undefined,
  );
}

export async function prefetchTelegramTrack(
  peerId: string,
  messageId: number,
): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.prefetchTrack,
    { peerId, messageId },
    () => undefined,
  );
}

export async function startTelegramDownload(
  request: TelegramDownloadRequest,
  onProgress: Channel<FileDownloadProgressEvent>,
): Promise<TelegramDownloadResult> {
  return invokeCommand(
    TELEGRAM_COMMANDS.startDownload,
    {
      request: {
        downloadId: request.downloadId,
        peerId: request.peerId,
        messageId: request.messageId,
        destPath: request.destPath,
        expectedSize: request.expectedSize ?? null,
      },
      onProgress,
    },
    normalizeDownloadResult,
  );
}

export async function pauseTelegramDownload(downloadId: string): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.pauseDownload,
    { downloadId },
    () => undefined,
  );
}

export async function resumeTelegramDownload(
  downloadId: string,
): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.resumeDownload,
    { downloadId },
    () => undefined,
  );
}

export async function cancelTelegramDownload(
  downloadId: string,
): Promise<void> {
  await invokeCommand(
    TELEGRAM_COMMANDS.cancelDownload,
    { downloadId },
    () => undefined,
  );
}

/**
 * Combine country code and local number. A pasted number starting with "+"
 * is used as-is; a local leading zero is dropped when a country code is set.
 */
export function buildTelegramPhone(
  countryCode: string,
  localNumber: string,
): string {
  const compactLocal = localNumber.replace(/[\s-]/g, "");
  if (compactLocal.startsWith("+")) return compactLocal;
  const compactCountry = countryCode.replace(/[\s-]/g, "");
  let local = compactLocal;
  if (compactCountry.length > 0 && local.startsWith("0")) {
    local = local.replace(/^0+/, "");
  }
  if (local.length === 0) return "";
  return `${compactCountry}${local}`;
}
