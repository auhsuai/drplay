import type { Track } from "../types";
import type { DriveToTelegramFileInput } from "./driveToTelegram";
import { captureError } from "./errorLog";
import { collectFolderTracks } from "./folderTracks";
import { isHhpandaSyntheticId, isHhpandaTrack } from "./hhpandaRoot";
import { isPlayableMediaFile } from "./mediaKind";
import { enqueueDriveToTelegramCopies } from "./uploadQueue";
import type { DriveToTelegramTarget } from "./uploadJobTypes";
import { mimeTypeForPath } from "./uploadPicker";

const LOG_SOURCE = "driveToTelegramFolder";

/** Maps one collected folder track to a flat copy job with the original file
 *  name. Non-media tracks and Telegram rows are never copy sources. */
export function driveToTelegramInputForFolderTrack(
  track: Track,
): DriveToTelegramFileInput | null {
  if (track.source === "telegram") return null;
  if (isHhpandaTrack(track) || isHhpandaSyntheticId(track.id)) return null;
  const fileName = track.originalName?.trim() || track.title.trim();
  if (fileName === "" || !isPlayableMediaFile(fileName)) return null;
  const resourceKey = track.resourceKey?.trim();
  return {
    driveFileId: track.id,
    ...(resourceKey ? { resourceKey } : {}),
    fileName,
    mimeType: mimeTypeForPath(fileName),
    totalSize: track.size ?? 0,
    ...(track.parentId !== undefined ? { parentId: track.parentId } : {}),
  };
}

export interface CollectedFolderCopyInputs {
  inputs: DriveToTelegramFileInput[];
  truncated: boolean;
}

/** Walks a Drive folder tree with the shared folder collector and returns one
 *  flat input per unique playable media file (safety caps stay in the walker). */
export async function collectDriveToTelegramFolderInputs(
  token: string,
  folderId: string,
  folderName: string,
  signal?: AbortSignal,
): Promise<CollectedFolderCopyInputs> {
  // Synthetic HHPanda folders are never Drive folders.
  if (isHhpandaSyntheticId(folderId)) {
    return { inputs: [], truncated: false };
  }
  const { tracks, truncated } = await collectFolderTracks(
    token,
    folderId,
    folderName,
    signal,
  );
  const seen = new Set<string>();
  const inputs: DriveToTelegramFileInput[] = [];
  for (const track of tracks) {
    const input = driveToTelegramInputForFolderTrack(track);
    if (input === null || seen.has(input.driveFileId)) continue;
    seen.add(input.driveFileId);
    inputs.push(input);
  }
  return { inputs, truncated };
}

export interface DriveToTelegramFolderSummary {
  total: number;
  queued: number;
  skipped: number;
  failed: number;
  truncated: boolean;
  empty: boolean;
}

/** Enqueues one input per file, continuing after a per-file enqueue failure so
 *  one bad row never aborts the whole folder. Duplicates already in the queue
 *  are skipped by the queue itself (returns no id). */
export function enqueueDriveToTelegramFolderInputs(
  inputs: DriveToTelegramFileInput[],
  target: DriveToTelegramTarget,
  parentId: string,
): Pick<DriveToTelegramFolderSummary, "queued" | "skipped" | "failed"> {
  let queued = 0;
  let skipped = 0;
  let failed = 0;
  for (const input of inputs) {
    try {
      const ids = enqueueDriveToTelegramCopies(
        [{ ...input, target }],
        input.parentId ?? parentId,
      );
      if (ids.length > 0) queued += 1;
      else skipped += 1;
    } catch (err: unknown) {
      failed += 1;
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `drive-telegram-folder-enqueue-failed:${input.fileName}:${
          err instanceof Error ? err.name : typeof err
        }`,
      });
    }
  }
  return { queued, skipped, failed };
}

/** Scans a Drive folder and queues one copy job per playable media file. */
export async function copyDriveToTelegramFolder(
  token: string,
  folder: { id: string; title: string; parentId?: string | undefined },
  target: DriveToTelegramTarget,
  parentId: string,
  signal?: AbortSignal,
): Promise<DriveToTelegramFolderSummary> {
  const { inputs, truncated } = await collectDriveToTelegramFolderInputs(
    token,
    folder.id,
    folder.title,
    signal,
  );
  if (inputs.length === 0) {
    return {
      total: 0,
      queued: 0,
      skipped: 0,
      failed: 0,
      truncated,
      empty: true,
    };
  }
  const counts = enqueueDriveToTelegramFolderInputs(
    inputs,
    target,
    parentId,
  );
  return {
    total: inputs.length,
    ...counts,
    truncated,
    empty: false,
  };
}
