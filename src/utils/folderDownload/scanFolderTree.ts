import {
  FOLDER_MIME,
  normalizeDriveResourceKey,
  type DriveFileItem,
} from "../driveTypes";
import { isPlayableMediaFile } from "../mediaKind";
import { fetchDriveFileById, listFolderAllEntries } from "../drivePagination";
import { assignDestNames } from "./assignDestNames";
import {
  MAX_FOLDER_DOWNLOAD_FILES,
  MAX_FOLDER_DOWNLOAD_FOLDERS,
  NATIVE_DOC_MIMES,
  SHORTCUT_MIME,
  type FolderDownloadFileInput,
  type FolderDownloadScan,
  type FolderDownloadSkippedItem,
  type ScanFolderTreeOptions,
} from "./types";

interface PendingFolder {
  id: string;
  name: string;
  /** Raw Drive segments from the root to THIS folder (root itself: []). */
  relativeDir: string[];
}

function toSize(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const size = parseInt(raw, 10);
  return Number.isFinite(size) ? size : undefined;
}

function joinRelativePath(segments: string[], name: string): string {
  return [...segments, name].join("/");
}

/**
 * Breadth-first walk of a Drive folder tree (iterative FIFO queue, so a
 * deep tree cannot overflow the call stack). Shortcuts are resolved to
 * their target: a folder target is walked under the shortcut's display
 * name, a file target downloads under the shortcut's name. Unresolvable
 * shortcuts, cycles, native Docs and non-downloadable files are skipped
 * and recorded in `skipped` — never downloaded as junk, never fatal.
 * Listing errors and aborts propagate to the caller (a failed scan is a
 * failed job, not a partial download).
 */
export async function scanFolderTree(
  token: string,
  rootFolderId: string,
  rootFolderName: string,
  options: ScanFolderTreeOptions = {},
): Promise<FolderDownloadScan> {
  const {
    mediaOnly = false,
    maxFiles = MAX_FOLDER_DOWNLOAD_FILES,
    maxFolders = MAX_FOLDER_DOWNLOAD_FOLDERS,
    signal,
    listEntries = listFolderAllEntries,
    fetchTarget = fetchDriveFileById,
  } = options;

  const inputs: FolderDownloadFileInput[] = [];
  const skipped: FolderDownloadSkippedItem[] = [];
  // Child folder names per directory (sanitized later): a file whose
  // sanitized name equals a sibling folder name must be de-duplicated too,
  // or the Rust rename would land on top of a directory.
  const folderNamesByDir = new Map<string, Set<string>>();
  const pending: PendingFolder[] = [
    { id: rootFolderId, name: rootFolderName, relativeDir: [] },
  ];
  const visited = new Set<string>([rootFolderId]);
  let foldersWalked = 0;
  let truncated = false;

  const noteFolderName = (dir: string[], name: string): void => {
    const key = JSON.stringify(dir);
    let set = folderNamesByDir.get(key);
    if (!set) {
      set = new Set<string>();
      folderNamesByDir.set(key, set);
    }
    set.add(name);
  };

  while (pending.length > 0) {
    signal?.throwIfAborted();
    if (foldersWalked >= maxFolders) {
      truncated = true;
      break;
    }
    const folder = pending.shift();
    if (folder === undefined) break;
    foldersWalked++;

    const entries = await listEntries(token, folder.id, signal);
    signal?.throwIfAborted();

    for (const entry of entries) {
      if (entry.mimeType === FOLDER_MIME) {
        if (visited.has(entry.id)) continue;
        visited.add(entry.id);
        noteFolderName(folder.relativeDir, entry.name);
        pending.push({
          id: entry.id,
          name: entry.name,
          relativeDir: [...folder.relativeDir, entry.name],
        });
        continue;
      }

      if (entry.mimeType === SHORTCUT_MIME) {
        const targetId = entry.shortcutDetails?.targetId;
        const relPath = joinRelativePath(folder.relativeDir, entry.name);
        if (!targetId) {
          skipped.push({
            name: entry.name,
            relativePath: relPath,
            reason: "shortcut_unresolved",
          });
          continue;
        }
        if (visited.has(targetId)) {
          skipped.push({
            name: entry.name,
            relativePath: relPath,
            reason: "shortcut_cycle",
          });
          continue;
        }
        let target: DriveFileItem;
        try {
          target = await fetchTarget(token, targetId, signal);
        } catch {
          skipped.push({
            name: entry.name,
            relativePath: relPath,
            reason: "shortcut_unresolved",
          });
          continue;
        }
        if (target.mimeType === FOLDER_MIME) {
          visited.add(targetId);
          noteFolderName(folder.relativeDir, entry.name);
          pending.push({
            id: targetId,
            name: entry.name,
            relativeDir: [...folder.relativeDir, entry.name],
          });
          continue;
        }
        if (NATIVE_DOC_MIMES.has(target.mimeType)) {
          skipped.push({
            name: entry.name,
            relativePath: relPath,
            reason: "native_doc",
          });
          continue;
        }
        if (target.capabilities?.canDownload === false) {
          skipped.push({
            name: entry.name,
            relativePath: relPath,
            reason: "no_download_permission",
          });
          continue;
        }
        if (mediaOnly && !isPlayableMediaFile(entry.name)) continue;
        const targetResourceKey = normalizeDriveResourceKey(target.resourceKey);
        inputs.push({
          id: targetId,
          name: entry.name,
          mimeType: target.mimeType,
          size: toSize(target.size),
          md5Checksum: target.md5Checksum,
          ...(targetResourceKey !== undefined
            ? { resourceKey: targetResourceKey }
            : {}),
          relativeDir: folder.relativeDir,
        });
        if (inputs.length >= maxFiles) {
          truncated = true;
          break;
        }
        continue;
      }

      if (NATIVE_DOC_MIMES.has(entry.mimeType)) {
        skipped.push({
          name: entry.name,
          relativePath: joinRelativePath(folder.relativeDir, entry.name),
          reason: "native_doc",
        });
        continue;
      }
      if (entry.capabilities?.canDownload === false) {
        skipped.push({
          name: entry.name,
          relativePath: joinRelativePath(folder.relativeDir, entry.name),
          reason: "no_download_permission",
        });
        continue;
      }
      if (mediaOnly && !isPlayableMediaFile(entry.name)) continue;

      const entryResourceKey = normalizeDriveResourceKey(entry.resourceKey);
      inputs.push({
        id: entry.id,
        name: entry.name,
        mimeType: entry.mimeType,
        size: toSize(entry.size),
        md5Checksum: entry.md5Checksum,
        ...(entryResourceKey !== undefined
          ? { resourceKey: entryResourceKey }
          : {}),
        relativeDir: folder.relativeDir,
      });
      if (inputs.length >= maxFiles) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  const files = assignDestNames(inputs, folderNamesByDir);
  return {
    rootName: rootFolderName,
    files,
    skipped,
    truncated,
    totalBytes: files.reduce((sum, f) => sum + (f.size ?? 0), 0),
    totalFiles: files.length,
  };
}
