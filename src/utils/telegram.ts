import { invoke } from "@tauri-apps/api/core";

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
  fetchAudioPage: "telegram_fetch_audio_page",
} as const;

export type TelegramCodeType = "app" | "sms" | "call" | "email" | "unknown";

export type TelegramErrorCode =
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

const TELEGRAM_ERROR_CODES: readonly TelegramErrorCode[] = [
  "not_configured",
  "invalid_phone",
  "invalid_code",
  "code_expired",
  "password_invalid",
  "flood_wait",
  "network",
  "sign_up_required",
  "restart_required",
  "server_error",
  "io_error",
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
}

export interface TelegramAudioTrack {
  peerId: string;
  messageId: number;
  title: string;
  performer: string;
  durationSecs: number;
  fileName: string;
  fileSize: number;
}

export interface TelegramAudioPage {
  tracks: TelegramAudioTrack[];
  nextOffsetId: number | null;
}

export interface TelegramAudioPageOptions {
  offsetId?: number | null;
  minId?: number | null;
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
  return {
    peerId,
    title: title === "" ? "Untitled" : title,
    kind: normalizeChatKind(value.kind),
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

function normalizeAudioTrack(value: unknown): TelegramAudioTrack | null {
  if (!isRecord(value)) return null;
  const peerId = readString(value.peerId)?.trim() ?? "";
  if (peerId === "") return null;
  const messageId = readNumber(value.messageId);
  if (messageId === null) return null;
  return {
    peerId,
    messageId,
    title: readString(value.title) ?? "",
    performer: readString(value.performer) ?? "",
    durationSecs: readNonNegativeNumber(value.durationSecs),
    fileName: readString(value.fileName) ?? "",
    fileSize: readNonNegativeNumber(value.fileSize),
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
    },
    normalizeAudioPage,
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
