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

export interface BufferedSnapshot {
  duration?: number | undefined;
  currentTime: number;
  buffered: {
    length: number;
    start(index: number): number;
    end(index: number): number;
  };
}

export interface TelegramAudioPageOptions {
  offsetId?: number | null;
  minId?: number | null;
  topicId?: number | null;
}
