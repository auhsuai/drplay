import { V_PLACEHOLDER } from "./constants";
import type { CachedMetadata } from "./types";

/**
 * Input of the "copied tag" heuristic. Everything the decision needs is passed
 * in: the caller supplies the sibling candidates (the queue snapshot) and a
 * SYNCHRONOUS cache reader, so this module stays free of React, the store and
 * any IDB/network work. The playback path must never wait on those.
 */
export interface DuplicateTagTitleInput {
  /** File the metadata was just parsed for. */
  fileId: string;
  /** Direct containing folder of that file. */
  parentId: string | undefined;
  /** Title the parser extracted (`metadata.common.title`). */
  title: string;
  /** Other tracks that could carry the SAME copied tag (the current queue). */
  siblings: ReadonlyArray<{ id: string; parentId?: string | undefined }>;
  /** Synchronous cache reader; a miss/placeholder must return undefined or the row. */
  getEntry: (fileId: string) => CachedMetadata | undefined;
}

/**
 * True when `title` looks like a tag that was COPIED across a folder: another,
 * different file in the SAME folder already carries a REAL cached entry with
 * exactly this title. Such a title is not trustworthy for this file, so the
 * caller must keep the filename-derived title instead.
 *
 * Deliberate tradeoff (accepted): two genuinely different files of the same
 * folder whose tags really are identical (e.g. a flac + m4a of one song, or a
 * multi-disc set whose tracks all say "Album") are ALSO flagged — they fall
 * back to their filenames. One file with a unique-but-wrong tag cannot be
 * detected by any in-RAM signal here; that stays out of scope.
 *
 * Conservative by construction — anything unproven is NOT a duplicate:
 * - missing/empty folder id on either side,
 * - the sibling being the file itself,
 * - a placeholder/non-real cache row (v missing or >= V_PLACEHOLDER),
 * - a different (or missing) cached title,
 * - an empty parsed title (there is no tag to judge).
 */
export function isDuplicateTagTitle({
  fileId,
  parentId,
  title,
  siblings,
  getEntry,
}: DuplicateTagTitleInput): boolean {
  if (!title) return false;
  if (typeof parentId !== "string" || parentId.length === 0) return false;
  for (const sibling of siblings) {
    if (sibling.id === fileId) continue;
    // A sibling without a folder cannot be proven to share this one.
    if (sibling.parentId !== parentId) continue;
    const entry = getEntry(sibling.id);
    if (!entry) continue;
    if (typeof entry.v !== "number" || entry.v >= V_PLACEHOLDER) continue;
    if (entry.title !== title) continue;
    return true;
  }
  return false;
}
