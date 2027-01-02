import type { RootSource } from "./rootFolders";

export const FOLDER_DISPLAY_PATH_MAX_SEGMENTS = 4;

const PATH_HISTORY_SOURCES: ReadonlySet<RootSource> = new Set([
  "google",
  "shared",
  "telegram",
]);

/**
 * Drive, Shared and Telegram history rows show a folder path; web movie
 * sources keep their "show title · web label" metadata. Absent source means
 * legacy Google Drive rows.
 */
export function isPathHistorySource(source: RootSource | undefined): boolean {
  return source === undefined || PATH_HISTORY_SOURCES.has(source);
}

export function splitFolderPath(path: string): string[] {
  return path
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
}

/**
 * Compact a resolved folder path for one-line metadata: keep at most the last
 * 4 levels, prefixed with "…/" only when the real path is deeper. Empty input
 * returns "" so callers hide the line instead of rendering a bare slash.
 */
export function formatFolderPathTail(
  path: string,
  maxSegments: number = FOLDER_DISPLAY_PATH_MAX_SEGMENTS,
): string {
  const segments = splitFolderPath(path);
  if (segments.length === 0) return "";
  if (segments.length <= maxSegments) return segments.join("/");
  return `…/${segments.slice(-maxSegments).join("/")}`;
}
