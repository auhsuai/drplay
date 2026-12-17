import { normalizeDriveId } from "../utils/driveLink";

export type FolderInputKind = "path" | "id";

export interface FolderFieldMeta {
  kind: FolderInputKind;
  /** Original user input (path/link/id) for editing. */
  raw: string;
  /** Actual folder names from My Drive root to the folder, normalized NFC. */
  path: string[];
}

export type FolderParseResult =
  | { ok: true; kind: "path"; segments: string[]; raw: string }
  | { ok: true; kind: "id"; id: string; raw: string }
  | { ok: false; reason: "empty" | "invalidLink" };

// Drive ids are long opaque tokens (legacy ids are ~33 chars, newer ones ~44).
// Short single names without slashes are treated as one-level paths.
const BARE_ID_PATTERN = /^[A-Za-z0-9_-]{20,}$/;
const DRIVE_LINK_PATTERN = /drive\.google\.com/i;
const FOLDER_LINK_PATTERN = /\/folders\/([A-Za-z0-9_-]+)/i;
const FILE_LINK_PATTERN = /\/file\/d\/([A-Za-z0-9_-]+)/i;
const QUERY_ID_PATTERN = /[?&]id=([A-Za-z0-9_-]+)/i;

export const MAX_FOLDER_DISPLAY_SEGMENTS = 4;
export const MAX_FOLDER_DISPLAY_LENGTH = 48;

function extractLinkId(link: string): string | null {
  const folderMatch = link.match(FOLDER_LINK_PATTERN);
  if (folderMatch?.[1]) return normalizeDriveId(folderMatch[1]);
  const fileMatch = link.match(FILE_LINK_PATTERN);
  if (fileMatch?.[1]) return normalizeDriveId(fileMatch[1]);
  const queryMatch = link.match(QUERY_ID_PATTERN);
  if (queryMatch?.[1]) return normalizeDriveId(queryMatch[1]);
  return null;
}

export function parseFolderInput(raw: string): FolderParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };

  if (DRIVE_LINK_PATTERN.test(trimmed)) {
    const id = extractLinkId(trimmed);
    if (!id) return { ok: false, reason: "invalidLink" };
    return { ok: true, kind: "id", id, raw: trimmed };
  }

  const normalizedId = normalizeDriveId(trimmed);
  if (BARE_ID_PATTERN.test(normalizedId)) {
    return { ok: true, kind: "id", id: normalizedId, raw: trimmed };
  }

  const segments = trimmed
    .split("/")
    .map((segment) => segment.trim().normalize("NFC"))
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return { ok: false, reason: "empty" };
  return { ok: true, kind: "path", segments, raw: trimmed };
}

export function truncateWithEllipsis(
  text: string,
  maxLength: number = MAX_FOLDER_DISPLAY_LENGTH,
): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function formatFolderDisplay(path: readonly string[]): string {
  const names = path.filter((name) => name.length > 0);
  if (names.length === 0) return "";
  const compact =
    names.length <= MAX_FOLDER_DISPLAY_SEGMENTS
      ? names.join("/")
      : `…/${names.slice(-MAX_FOLDER_DISPLAY_SEGMENTS).join("/")}`;
  return truncateWithEllipsis(compact);
}

/** Resolved path line shown next to the label for link/ID inputs. */
export function formatFolderPathLine(path: readonly string[]): string {
  const names = path.filter((name) => name.length > 0);
  if (names.length === 0) return "";
  const compact =
    names.length <= MAX_FOLDER_DISPLAY_SEGMENTS
      ? `/${names.join("/")}`
      : `/.../${names.slice(-MAX_FOLDER_DISPLAY_SEGMENTS).join("/")}`;
  return truncateWithEllipsis(compact);
}

export const FOLDER_ERROR_MESSAGES = {
  pathNotFound: "Đường dẫn không tồn tại",
  ambiguous: "Có nhiều folder trùng tên",
  idNotFound: "Folder ID không tồn tại/không có quyền",
  notFolder: "Không phải folder",
  trashed: "Folder đã bị xoá",
  network: "Không kiểm tra được, thử lại",
  unauthenticated: "Chưa đăng nhập Google Drive",
} as const;

export type FolderErrorCode = keyof typeof FOLDER_ERROR_MESSAGES;

export class FolderResolveError extends Error {
  readonly code: FolderErrorCode;

  constructor(code: FolderErrorCode) {
    super(FOLDER_ERROR_MESSAGES[code]);
    this.name = "FolderResolveError";
    this.code = code;
  }
}

export function folderErrorMessage(err: unknown): string {
  if (err instanceof FolderResolveError) return err.message;
  return FOLDER_ERROR_MESSAGES.network;
}
