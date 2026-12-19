import { DRIVE_FILES_URL, authHeaders } from "../utils/driveFiles";
import { driveFetch, FOLDER_MIME } from "../utils/driveApi";
import type { DriveFileItem } from "../utils/driveApi";
import { PAGINATION_PAGE_SIZE } from "../utils/driveConstants";
import { captureError } from "../utils/errorLog";
import { getActiveAccountId } from "../utils/activeAccount";
import {
  readScopedValue,
  writeScopedValue,
} from "../utils/accountScopedStorage";

export const DEFAULT_EPISODE_PATTERN = "(\\d+)(?!.*\\d)";
export const EPISODE_CACHE_KEY = "drplay_audio_editor_episode_cache";
// Safety cap: a folder listing that never stops paginating fails loudly
// instead of silently truncating episodes.
const MAX_PAGES = 100;
const AUDIO_EXTENSIONS = new Set([
  "wav",
  "wave",
  "flac",
  "mp3",
  "m4a",
  "mp4",
  "aac",
]);

export interface EpisodeDriveFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  md5: string;
  modifiedTime?: string;
}

export type EpisodeFile = EpisodeDriveFile;

export type EpisodeIssue =
  "missingSource" | "missingDub" | "duplicateSource" | "duplicateDub";

export interface EpisodeEntry {
  episode: number;
  source?: EpisodeDriveFile;
  dub?: EpisodeDriveFile;
  issues: EpisodeIssue[];
}

export interface EpisodeScanResult {
  sourceFolderId: string;
  dubFolderId: string;
  exportFolderId?: string;
  scannedAt: number;
  episodes: EpisodeEntry[];
  exportFiles?: EpisodeDriveFile[];
}

export function isSelectableEpisode(entry: EpisodeEntry): boolean {
  return (
    entry.source !== undefined &&
    entry.dub !== undefined &&
    entry.issues.length === 0
  );
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

export function extractEpisodeNumber(
  name: string,
  pattern: string = DEFAULT_EPISODE_PATTERN,
): number | null {
  const base = stripExtension(name);
  let regex: RegExp;
  try {
    regex = new RegExp(pattern || DEFAULT_EPISODE_PATTERN);
  } catch {
    regex = new RegExp(DEFAULT_EPISODE_PATTERN);
  }
  const match = base.match(regex);
  if (!match) return null;
  const raw = match[1] ?? match[0];
  if (!raw) return null;
  const digits = raw.replace(/\D+/g, "");
  if (!digits) return null;
  const value = Number.parseInt(digits, 10);
  return Number.isFinite(value) ? value : null;
}

function isAudioFile(file: EpisodeDriveFile): boolean {
  if (file.mimeType === FOLDER_MIME) return false;
  const ext = file.name.includes(".")
    ? file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase()
    : "";
  return AUDIO_EXTENSIONS.has(ext);
}

export function groupEpisodes(
  sourceFiles: readonly EpisodeDriveFile[],
  dubFiles: readonly EpisodeDriveFile[],
  pattern: string = DEFAULT_EPISODE_PATTERN,
): EpisodeEntry[] {
  const sources = new Map<number, EpisodeDriveFile[]>();
  const dubs = new Map<number, EpisodeDriveFile[]>();
  const collect = (
    files: readonly EpisodeDriveFile[],
    target: Map<number, EpisodeDriveFile[]>,
  ) => {
    for (const file of files) {
      if (!isAudioFile(file)) continue;
      const episode = extractEpisodeNumber(file.name, pattern);
      if (episode === null) continue;
      const list = target.get(episode) ?? [];
      list.push(file);
      target.set(episode, list);
    }
  };
  collect(sourceFiles, sources);
  collect(dubFiles, dubs);
  const numbers = new Set<number>([...sources.keys(), ...dubs.keys()]);
  const episodes: EpisodeEntry[] = [];
  for (const episode of [...numbers].sort((a, b) => a - b)) {
    const src = sources.get(episode) ?? [];
    const dub = dubs.get(episode) ?? [];
    const issues: EpisodeIssue[] = [];
    if (src.length === 0) issues.push("missingSource");
    else if (src.length > 1) issues.push("duplicateSource");
    if (dub.length === 0) issues.push("missingDub");
    else if (dub.length > 1) issues.push("duplicateDub");
    episodes.push({
      episode,
      ...(src.length === 1 ? { source: src[0] } : {}),
      ...(dub.length === 1 ? { dub: dub[0] } : {}),
      issues,
    });
  }
  return episodes;
}

function folderKey(sourceFolderId: string, dubFolderId: string): string {
  return `${sourceFolderId}|${dubFolderId}`;
}

export function loadEpisodeCache(
  sourceFolderId: string,
  dubFolderId: string,
): EpisodeScanResult | null {
  if (!sourceFolderId || !dubFolderId) return null;
  const raw = readScopedValue(
    EPISODE_CACHE_KEY,
    getActiveAccountId(),
    "audio-editor-episode-cache-read",
    "audioEditorEpisodeScan",
  );
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const entry = (parsed as Record<string, EpisodeScanResult>)[
      folderKey(sourceFolderId, dubFolderId)
    ];
    if (!entry || !Array.isArray(entry.episodes)) return null;
    if (
      entry.sourceFolderId !== sourceFolderId ||
      entry.dubFolderId !== dubFolderId
    ) {
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

export function saveEpisodeCache(result: EpisodeScanResult): void {
  let existing: Record<string, EpisodeScanResult> = {};
  const accountId = getActiveAccountId();
  const raw = readScopedValue(
    EPISODE_CACHE_KEY,
    accountId,
    "audio-editor-episode-cache-read",
    "audioEditorEpisodeScan",
  );
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        existing = parsed as Record<string, EpisodeScanResult>;
      }
    } catch {
      existing = {};
    }
  }
  existing[folderKey(result.sourceFolderId, result.dubFolderId)] = result;
  writeScopedValue(
    EPISODE_CACHE_KEY,
    JSON.stringify(existing),
    accountId,
    "audio-editor-episode-cache-write",
    "audioEditorEpisodeScan",
  );
}

function toEpisodeFile(item: DriveFileItem): EpisodeDriveFile {
  return {
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    sizeBytes: Number(item.size ?? 0),
    md5: item.md5Checksum ?? "",
    ...(item.modifiedTime ? { modifiedTime: item.modifiedTime } : {}),
  };
}

export async function listDriveAudioEntries(
  token: string,
  folderId: string,
  signal?: AbortSignal,
  onPage?: (files: EpisodeDriveFile[]) => void,
): Promise<EpisodeDriveFile[]> {
  const query = `'${folderId.replace(/'/g, "\\'")}' in parents and trashed=false and mimeType != '${FOLDER_MIME}'`;
  const fields = encodeURIComponent(
    "nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime)",
  );
  const base = `${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=${fields}&orderBy=name&pageSize=${String(PAGINATION_PAGE_SIZE)}`;
  const all: EpisodeDriveFile[] = [];
  let pageToken: string | undefined;
  for (let page = 0; ; page++) {
    if (signal?.aborted) break;
    if (page >= MAX_PAGES && pageToken) {
      throw new Error("Failed to list audio folder (pagination limit)");
    }
    const url = pageToken
      ? `${base}&pageToken=${encodeURIComponent(pageToken)}`
      : base;
    try {
      const response = await driveFetch(url, {
        headers: authHeaders(token),
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) {
        throw new Error(
          `Failed to list audio folder (${String(response.status)})`,
        );
      }
      let data: { files?: DriveFileItem[]; nextPageToken?: string };
      try {
        data = (await response.json()) as {
          files?: DriveFileItem[];
          nextPageToken?: string;
        };
      } catch {
        throw new Error("Failed to list audio folder (malformed response)");
      }
      const pageFiles = (data.files ?? [])
        .filter((item) => item.mimeType !== FOLDER_MIME)
        .map(toEpisodeFile);
      all.push(...pageFiles);
      onPage?.(pageFiles);
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    } catch (err) {
      if (signal?.aborted) break;
      const message = err instanceof Error ? err.message : "unknown";
      void captureError({
        level: "warn",
        source: "audioEditorEpisodeScan",
        message: `list-folder-failed: ${message}`,
      });
      throw new Error(message);
    }
  }
  return all;
}

export interface ScanEpisodesInput {
  token: string;
  sourceFolderId: string;
  dubFolderId: string;
  exportFolderId?: string | undefined;
  pattern: string;
  signal?: AbortSignal;
  listFolder?: (
    folderId: string,
    signal?: AbortSignal,
  ) => Promise<EpisodeDriveFile[]>;
  onProgress?: (partial: {
    folder: "source" | "dub" | "export";
    files: EpisodeDriveFile[];
  }) => void;
}

export async function scanEpisodes(
  input: ScanEpisodesInput,
): Promise<EpisodeScanResult> {
  const { token, sourceFolderId, dubFolderId, pattern, signal } = input;
  if (!sourceFolderId.trim() || !dubFolderId.trim()) {
    throw new Error("Choose source and dub folders before scanning");
  }
  if (!token) {
    throw new Error("Sign in to Google Drive to scan episode folders");
  }
  let sourceFiles: EpisodeDriveFile[];
  let dubFiles: EpisodeDriveFile[];
  let exportFiles: EpisodeDriveFile[] = [];
  try {
    if (input.listFolder) {
      sourceFiles = await input.listFolder(sourceFolderId, signal);
      input.onProgress?.({ folder: "source", files: sourceFiles });
      if (signal?.aborted) {
        throw new DOMException("aborted", "AbortError");
      }
      dubFiles = await input.listFolder(dubFolderId, signal);
      input.onProgress?.({ folder: "dub", files: dubFiles });
    } else {
      // Default Drive lister streams pages so the dashboard list fills in
      // progressively while the folder is still being scanned.
      const sourceAcc: EpisodeDriveFile[] = [];
      await listDriveAudioEntries(
        token,
        sourceFolderId,
        signal,
        (pageFiles) => {
          sourceAcc.push(...pageFiles);
          input.onProgress?.({
            folder: "source",
            files: [...sourceAcc],
          });
        },
      );
      sourceFiles = sourceAcc;
      input.onProgress?.({ folder: "source", files: sourceFiles });
      if (signal?.aborted) {
        throw new DOMException("aborted", "AbortError");
      }
      const dubAcc: EpisodeDriveFile[] = [];
      await listDriveAudioEntries(token, dubFolderId, signal, (pageFiles) => {
        dubAcc.push(...pageFiles);
        input.onProgress?.({ folder: "dub", files: [...dubAcc] });
      });
      dubFiles = dubAcc;
      input.onProgress?.({ folder: "dub", files: dubFiles });
    }
    const exportFolderId = input.exportFolderId?.trim() ?? "";
    if (exportFolderId) {
      if (input.listFolder) {
        exportFiles = await input.listFolder(exportFolderId, signal);
      } else {
        const exportAcc: EpisodeDriveFile[] = [];
        await listDriveAudioEntries(
          token,
          exportFolderId,
          signal,
          (pageFiles) => {
            exportAcc.push(...pageFiles);
            input.onProgress?.({
              folder: "export",
              files: [...exportAcc],
            });
          },
        );
        exportFiles = exportAcc;
      }
      input.onProgress?.({ folder: "export", files: exportFiles });
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    const message = err instanceof Error ? err.message : String(err);
    void captureError({
      level: "warn",
      source: "audioEditorEpisodeScan",
      message: `scan-failed: ${message}`,
    });
    throw err;
  }
  const result: EpisodeScanResult = {
    sourceFolderId,
    dubFolderId,
    ...(input.exportFolderId?.trim()
      ? { exportFolderId: input.exportFolderId.trim() }
      : {}),
    scannedAt: Date.now(),
    episodes: groupEpisodes(sourceFiles, dubFiles, pattern),
    exportFiles,
  };
  saveEpisodeCache(result);
  return result;
}
