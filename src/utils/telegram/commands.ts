import { invoke } from "@tauri-apps/api/core";
import type { Channel } from "@tauri-apps/api/core";
import type { FileDownloadProgressEvent } from "../fileDownload";
import { normalizeTelegramError } from "./errors";
import {
  UNAVAILABLE_STATUS,
  normalizeAudioPage,
  normalizeChatList,
  normalizeCodeResult,
  normalizeDownloadResult,
  normalizeForumTopics,
  normalizeManifestPage,
  normalizeManifestPrepareResult,
  normalizeSignInResult,
  normalizeStatus,
  normalizeTransferMetadata,
} from "./normalize";
import type {
  TelegramAudioPage,
  TelegramAudioPageOptions,
  TelegramChat,
  TelegramCodeRequestResult,
  TelegramDownloadRequest,
  TelegramDownloadResult,
  TelegramForumTopic,
  TelegramManifestPage,
  TelegramManifestPrepareResult,
  TelegramSignInResult,
  TelegramStatus,
  TelegramTransferMetadata,
} from "./types";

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
  fetchManifestPage: "telegram_fetch_manifest_page",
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
  prepareManifest: "telegram_prepare_manifest",
  deleteManifest: "telegram_delete_manifest",
} as const;

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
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

/** Explicit user action: errors surface as normalized TelegramCommandError. */
export async function fetchTelegramManifestPage(
  peerId: string,
  options: TelegramAudioPageOptions = {},
): Promise<TelegramManifestPage> {
  if (!isTauriRuntime()) return { manifests: [], nextOffsetId: null };
  return invokeCommand(
    TELEGRAM_COMMANDS.fetchManifestPage,
    {
      peerId,
      offsetId: options.offsetId ?? null,
      minId: options.minId ?? null,
      topicId: options.topicId ?? null,
    },
    normalizeManifestPage,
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
        ...(request.manifestMessageId !== undefined
          ? { manifestMessageId: request.manifestMessageId }
          : {}),
        destPath: request.destPath,
        expectedSize: request.expectedSize ?? null,
      },
      onProgress,
    },
    normalizeDownloadResult,
  );
}

/** Validates a Telegram manifest (document + every part) before a download. */
export async function prepareTelegramManifest(
  peerId: string,
  manifestMessageId: number,
): Promise<TelegramManifestPrepareResult> {
  return invokeCommand(
    TELEGRAM_COMMANDS.prepareManifest,
    { peerId, manifestMessageId },
    normalizeManifestPrepareResult,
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
