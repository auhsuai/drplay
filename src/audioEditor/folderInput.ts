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
  | {
      ok: true;
      kind: "id";
      id: string;
      raw: string;
      resourceKey?: string;
    }
  | { ok: false; reason: "empty" | "invalidLink" };

// Drive ids are long opaque tokens (legacy ids are ~33 chars, newer ones ~44).
// Short single names without slashes are treated as one-level paths.
const BARE_ID_PATTERN = /^[A-Za-z0-9_-]{20,}$/;
const DRIVE_LINK_PATTERN = /drive\.google\.com/i;
const FOLDER_LINK_PATTERN = /\/folders\/([A-Za-z0-9_-]+)/i;
const FILE_LINK_PATTERN = /\/file\/d\/([A-Za-z0-9_-]+)/i;
const QUERY_ID_PATTERN = /[?&]id=([A-Za-z0-9_-]+)/i;
const QUERY_RESOURCE_KEY_PATTERN = /[?&]resourcekey=([^&#\s]+)/i;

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

function extractLinkResourceKey(link: string): string | undefined {
  const match = link.match(QUERY_RESOURCE_KEY_PATTERN);
  if (!match?.[1]) return undefined;
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return decoded === "" ? undefined : decoded;
  } catch {
    return undefined;
  }
}

export function parseFolderInput(raw: string): FolderParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };

  if (DRIVE_LINK_PATTERN.test(trimmed)) {
    const id = extractLinkId(trimmed);
    if (!id) return { ok: false, reason: "invalidLink" };
    const resourceKey = extractLinkResourceKey(trimmed);
    return {
      ok: true,
      kind: "id",
      id,
      raw: trimmed,
      ...(resourceKey !== undefined ? { resourceKey } : {}),
    };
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

export const FOLDER_ERROR_CODES = [
  "pathNotFound",
  "ambiguous",
  "idNotFound",
  "notFolder",
  "trashed",
  "permission",
  "network",
  "unauthenticated",
] as const;

export type FolderErrorCode = (typeof FOLDER_ERROR_CODES)[number];

export const FOLDER_ERROR_I18N_KEYS = {
  pathNotFound: "audio_editor_dashboard.folder_error.path_not_found",
  ambiguous: "audio_editor_dashboard.folder_error.ambiguous",
  idNotFound: "audio_editor_dashboard.folder_error.id_not_found",
  notFolder: "audio_editor_dashboard.folder_error.not_folder",
  trashed: "audio_editor_dashboard.folder_error.trashed",
  permission: "audio_editor_dashboard.folder_error.permission",
  network: "audio_editor_dashboard.folder_error.network",
  unauthenticated: "audio_editor_dashboard.folder_error.unauthenticated",
} as const satisfies Record<FolderErrorCode, string>;

export class FolderResolveError extends Error {
  readonly code: FolderErrorCode;

  constructor(code: FolderErrorCode) {
    super(code);
    this.name = "FolderResolveError";
    this.code = code;
  }
}

export function folderErrorCode(err: unknown): FolderErrorCode {
  if (err instanceof FolderResolveError) return err.code;
  return "network";
}
