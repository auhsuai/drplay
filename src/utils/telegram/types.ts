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

export type TelegramManifestErrorCode =
  | "manifest_too_large"
  | "manifest_unreadable"
  | "invalid_json"
  | "unsupported_schema"
  | "unsupported_version"
  | "invalid_manifest"
  | "empty_parts"
  | "too_many_parts"
  | "invalid_part_index"
  | "invalid_part_size"
  | "invalid_part_sha256"
  | "invalid_part_message_id"
  | "duplicate_part_message_id"
  | "part_name_mismatch"
  | "total_size_mismatch"
  | "invalid_sha256"
  | "invalid_total_size"
  | "invalid_original_name"
  | "manifest_not_found"
  | "manifest_incomplete";

export type TelegramErrorCode =
  | TelegramLoginErrorCode
  | TelegramTransferErrorCode
  | TelegramManifestErrorCode;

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
  /** Document MIME type when known (video/audio document pass). */
  mimeType?: string | null | undefined;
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
  manifestMessageId?: number;
  destPath: string;
  expectedSize?: number;
}

export interface TelegramManifestPrepareResult {
  peerId: string;
  messageId: number;
  originalName: string;
  totalSize: number;
  mimeType: string;
  partCount: number;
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

export type TelegramManifestStatus = "ok" | "incomplete" | "invalid";

export type TelegramManifestPartStatusKind = "ok" | "missing" | "corrupt";

export interface TelegramManifestPartStatus {
  index: number;
  fileName: string;
  size: number;
  sha256: string;
  messageId: number;
  status: TelegramManifestPartStatusKind;
  reason: string | null;
}

export interface TelegramManifestItem {
  peerId: string;
  messageId: number;
  topicId: number | null;
  fileName: string;
  /** ISO-8601 converted from the backend's Unix seconds, like audio tracks. */
  modifiedTime: string | null;
  status: TelegramManifestStatus;
  errorCode: string | null;
  errorDetail: string | null;
  originalName: string | null;
  totalSize: number;
  mimeType: string | null;
  sha256: string | null;
  manifestPeerId: string | null;
  manifestTopicId: number | null;
  createdAt: string | null;
  parts: TelegramManifestPartStatus[];
  partMessageIds: number[];
}

export interface TelegramManifestPage {
  manifests: TelegramManifestItem[];
  /** Media documents found by the same document-filter pass. */
  mediaTracks?: TelegramAudioTrack[] | undefined;
  nextOffsetId: number | null;
}
