import { normalizeDriveResourceKey } from "../driveTypes";
import { sanitizeFilename } from "../sanitizeFilename";
import {
  fetchMetadataBestEffort,
  type DriveFileMetadata,
} from "../fileDownload";
import { createSemaphore } from "../asyncLimit";
import type { DriveItem } from "../../types";
import { isTelegramDriveItem, parseTelegramTrackId } from "../telegram";
import { assignDestNames } from "./assignDestNames";
import { scanFolderTree } from "./scanFolderTree";
import {
  NATIVE_DOC_MIMES,
  type BulkDownloadPlan,
  type BulkDownloadUnavailableItem,
  type ExpandSelectionOptions,
  type FolderDownloadFileInput,
  type FolderDownloadSkippedItem,
  type PlannedBulkFile,
} from "./types";

/** Loose-file metadata reads warm up before the ordered plan pass: 4 in
 * flight matches FOLDER_DOWNLOAD_CONCURRENCY, so a 30-file selection pays
 * ~8 metadata round trips instead of 30 serial ones. Folder-resident files
 * need none (the listing already carries size/md5). */
const METADATA_PREFETCH_CONCURRENCY = 4;

function uniqueName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  let n = 1;
  let candidate = `${stem} (${String(n)})${ext}`;
  while (used.has(candidate)) {
    n++;
    candidate = `${stem} (${String(n)})${ext}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Turns the user's current selection into a flat download plan — no UI of
 * its own, it only reads Drive. Folders are scanned with `scanFolderTree`
 * (tree preserved under a de-duplicated root name); loose files are kept
 * by their Drive name (sanitized, de-duplicated against the root folder
 * names and each other). Native Docs and non-downloadable loose files are
 * skipped and recorded, gone files are reported as unavailable — never
 * downloaded as junk, never fatal. There is deliberately NO media-only
 * filter here: the selection flow has no place to choose one, so it
 * downloads exactly what was selected.
 *
 * Metadata for loose files is prefetched FIRST with bounded concurrency
 * (folder listings already carry size/md5), then the ordered pass consumes
 * it, so the plan's order stays exactly the selection order while a 30-file
 * selection does not serialise 30 metadata round trips.
 */
export async function expandSelectionToPlan(
  items: DriveItem[],
  token: string,
  options: ExpandSelectionOptions = {},
): Promise<BulkDownloadPlan> {
  const {
    signal,
    scanFolder = scanFolderTree,
    fetchMetadata = fetchMetadataBestEffort,
  } = options;

  const usedRoots = new Set<string>();
  const roots: string[] = [];
  const files: PlannedBulkFile[] = [];
  const skipped: FolderDownloadSkippedItem[] = [];
  const unavailable: BulkDownloadUnavailableItem[] = [];
  const looseInputs: FolderDownloadFileInput[] = [];
  let truncated = false;

  // Prefetch phase: one metadata read per LOOSE item (folder items carry
  // their size/md5 from the listing), at most 4 in flight, keyed by the
  // item's index so the ordered pass below can consume it in place.
  const looseEntries = items
    .map((item, index) => ({ item, index }))
    .filter((entry) => !entry.item.isFolder);
  const looseMetadata = new Map<
    number,
    { metadata: DriveFileMetadata; fileGone: boolean }
  >();
  if (looseEntries.length > 0) {
    const semaphore = createSemaphore(METADATA_PREFETCH_CONCURRENCY);
    // Deliberately Promise.all, not allSettled: a rejected read rejects the
    // whole plan exactly as the serial pass did. An abort rejects through
    // the semaphore's queued-waiter path, or — when every read already
    // resolved because fetchMetadataBestEffort swallows its own errors —
    // through the ordered pass's throwIfAborted() below.
    await Promise.all(
      looseEntries.map(async ({ item, index }) => {
        const result = await semaphore.run(
          () =>
            fetchMetadata(
              item.id,
              signal,
              normalizeDriveResourceKey(item.resourceKey),
            ),
          signal,
        );
        looseMetadata.set(index, result);
      }),
    );
  }

  for (const [index, item] of items.entries()) {
    signal?.throwIfAborted();
    if (item.isFolder) {
      const rootName = uniqueName(sanitizeFilename(item.title), usedRoots);
      roots.push(rootName);
      const scan = await scanFolder(token, item.id, item.title, {
        ...(signal ? { signal } : {}),
      });
      truncated = truncated || scan.truncated;
      skipped.push(...scan.skipped);
      for (const file of scan.files) {
        files.push({ file, rootSegments: [rootName] });
      }
      continue;
    }
    const prefetched = looseMetadata.get(index);
    if (prefetched === undefined) {
      // Unreachable by construction: the prefetch above covers every
      // non-folder item. Fail loudly instead of re-probing (which would
      // double the metadata quota for that file) or dropping the item.
      throw new Error(
        `expandSelectionToPlan: no prefetched metadata for loose item at index ${String(index)}`,
      );
    }
    const { metadata, fileGone } = prefetched;
    if (fileGone) {
      unavailable.push({ name: item.title, kind: "not_found" });
      continue;
    }
    if (
      metadata.mimeType !== undefined &&
      NATIVE_DOC_MIMES.has(metadata.mimeType)
    ) {
      skipped.push({
        name: item.title,
        relativePath: item.title,
        reason: "native_doc",
      });
      continue;
    }
    if (metadata.canDownload === false) {
      skipped.push({
        name: item.title,
        relativePath: item.title,
        reason: "no_download_permission",
      });
      continue;
    }
    const looseResourceKey = normalizeDriveResourceKey(item.resourceKey);
    looseInputs.push({
      id: item.id,
      name: item.title,
      mimeType: metadata.mimeType ?? "",
      size: metadata.size,
      md5Checksum: metadata.md5Checksum,
      ...(looseResourceKey !== undefined
        ? { resourceKey: looseResourceKey }
        : {}),
      relativeDir: [],
    });
  }

  // Loose files land straight in the download dir: seed their directory
  // with the (already de-duplicated) root folder names so no loose file
  // can take a folder's name.
  const folderNamesByDir = new Map<string, Set<string>>([
    [JSON.stringify([]), new Set(roots)],
  ]);
  for (const file of assignDestNames(looseInputs, folderNamesByDir)) {
    files.push({ file, rootSegments: [] });
  }

  return {
    files,
    skipped,
    unavailable,
    roots,
    truncated,
    totalBytes: files.reduce((sum, f) => sum + (f.file.size ?? 0), 0),
    totalFiles: files.length,
  };
}

/**
 * Selection plan for Telegram tracks: loose files straight into the download
 * dir, sanitized + de-duplicated by the same `assignDestNames` rules as Drive.
 */
export function expandTelegramSelectionToPlan(
  items: DriveItem[],
): BulkDownloadPlan {
  const inputs: FolderDownloadFileInput[] = [];
  const unavailable: BulkDownloadUnavailableItem[] = [];
  for (const item of items) {
    if (!isTelegramDriveItem(item)) continue;
    const target = parseTelegramTrackId(item.id);
    const track = item.trackInfo;
    if (target === null || track === undefined) {
      unavailable.push({ name: item.title, kind: "not_found" });
      continue;
    }
    const name =
      track.originalName?.trim() ||
      item.title.trim() ||
      `${target.peerId}:${String(target.messageId)}`;
    inputs.push({
      id: item.id,
      name,
      mimeType: "audio/mpeg",
      size: item.size ?? track.size,
      relativeDir: [],
      telegram: target,
    });
  }
  const files = assignDestNames(inputs).map((file) => ({
    file,
    rootSegments: [],
  }));
  return {
    files,
    skipped: [],
    unavailable,
    roots: [],
    truncated: false,
    totalBytes: files.reduce((sum, f) => sum + (f.file.size ?? 0), 0),
    totalFiles: files.length,
  };
}
