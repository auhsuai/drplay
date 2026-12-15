import { FOLDER_MIME } from "./driveTypes";

// Pure duplicate-name rules for uploads (Slice 4a).
//
// Nothing here touches Drive, the queue, the UI or i18n: every decision is a
// function of the entries the caller already fetched plus the local file name
// or identity. That keeps the conflict policy testable without a token and
// gives Slice 4b one place to ask "what would keep-both call this file?" or
// "is this existing Drive entry the same bytes?".

/** Minimal Drive entry shape these rules need (lookup rows are assignable). */
export interface UploadConflictEntry {
  id: string;
  name: string;
  mimeType: string;
  /** Drive returns int64 as a string; lookup rows normalize it to a number. */
  size?: number | string | undefined;
  md5Checksum?: string | undefined;
  modifiedTime?: string | undefined;
}

/** Local identity used by the "identical file" check. */
export interface LocalFileIdentity {
  totalSize: number;
  /** Local content md5; empty/absent means "cannot prove identical". */
  md5?: string | null | undefined;
}

// Every Google-native item (folder, Docs, Sheets...) is not an uploaded binary
// and can never be byte-identical to a local file.
const GOOGLE_NATIVE_MIME_PREFIX = "application/vnd.google-apps.";

// "name (1)" style counter at the end of a stem. Greedy so the LAST
// parenthesized number wins ("a (1) (2)" increments 2 -> 3).
const COUNTER_SUFFIX_PATTERN = /^(.*) \((\d+)\)$/;

export function isFolderEntry(entry: UploadConflictEntry): boolean {
  return entry.mimeType === FOLDER_MIME;
}

/** Split the final extension only; dotfiles like ".env" have no extension. */
function splitExtension(fileName: string): { stem: string; extension: string } {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) {
    return { stem: fileName, extension: "" };
  }
  return {
    stem: fileName.slice(0, dot),
    extension: fileName.slice(dot),
  };
}

/**
 * Starting counter for a stem: "report (1)" continues at 2, "report" at 1.
 * A non-numeric parenthesis ("report (final)") is part of the base name.
 */
function splitCounter(stem: string): { base: string; start: number } {
  const match = COUNTER_SUFFIX_PATTERN.exec(stem);
  if (match === null) return { base: stem, start: 1 };
  const parsed = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { base: stem, start: 1 };
  }
  return { base: match[1] ?? stem, start: parsed + 1 };
}

/**
 * First `base (n).ext` not present in `existingNames` (exact, case-sensitive
 * match). Starts from `n + 1` when the name already ends in a numeric suffix,
 * so "report (1).txt" becomes "report (2).txt" instead of looping back to 1.
 * Never mutates the input set.
 */
export function nextKeepBothFileName(
  fileName: string,
  existingNames: ReadonlySet<string>,
): string {
  const { stem, extension } = splitExtension(fileName);
  const { base, start } = splitCounter(stem);
  for (let n = start; ; n += 1) {
    const candidate = `${base} (${String(n)})${extension}`;
    if (!existingNames.has(candidate)) return candidate;
  }
}

function modifiedTimestamp(entry: UploadConflictEntry): number {
  if (typeof entry.modifiedTime !== "string" || entry.modifiedTime === "") {
    return Number.NEGATIVE_INFINITY;
  }
  const parsed = Date.parse(entry.modifiedTime);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/**
 * Deterministic ordering when Drive already holds duplicates in one parent:
 * newest parseable modifiedTime first, then id descending. Missing/invalid
 * timestamps rank below any valid one.
 */
function compareCandidates(
  a: UploadConflictEntry,
  b: UploadConflictEntry,
): number {
  const timeA = modifiedTimestamp(a);
  const timeB = modifiedTimestamp(b);
  if (timeA > timeB) return -1;
  if (timeA < timeB) return 1;
  if (a.id > b.id) return -1;
  if (a.id < b.id) return 1;
  return 0;
}

/** Deterministic winner among entries; null for an empty list. */
export function pickConflictCandidate(
  entries: readonly UploadConflictEntry[],
): UploadConflictEntry | null {
  let best: UploadConflictEntry | null = null;
  for (const entry of entries) {
    if (best === null || compareCandidates(entry, best) < 0) {
      best = entry;
    }
  }
  return best;
}

/**
 * Existing NON-folder entry with the exact same name, or null. A folder with
 * the same name never counts as a file conflict.
 */
export function findFileConflict(
  entries: readonly UploadConflictEntry[],
  name: string,
): UploadConflictEntry | null {
  return pickConflictCandidate(
    entries.filter((entry) => entry.name === name && !isFolderEntry(entry)),
  );
}

/**
 * Existing folder with the exact same name, or null. A file with the same name
 * never counts as a folder merge target.
 */
export function findFolderMergeTarget(
  entries: readonly UploadConflictEntry[],
  name: string,
): UploadConflictEntry | null {
  return pickConflictCandidate(
    entries.filter((entry) => entry.name === name && isFolderEntry(entry)),
  );
}

function parseExistingSize(
  size: number | string | undefined,
): number | undefined {
  if (typeof size === "number") {
    return Number.isFinite(size) ? size : undefined;
  }
  if (typeof size !== "string" || size.trim() === "") return undefined;
  const parsed = Number(size);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * True only when the existing Drive entry is a regular file whose checksum and
 * byte size both match the local file. Folders, Google-native docs (no md5/size)
 * and a missing local md5 are always false: "can't prove identical" must never
 * let a replace action overwrite a different file.
 */
export function isIdenticalFile(
  existing: UploadConflictEntry,
  local: LocalFileIdentity,
): boolean {
  if (existing.mimeType.startsWith(GOOGLE_NATIVE_MIME_PREFIX)) return false;
  if (typeof existing.md5Checksum !== "string") return false;
  const existingMd5 = existing.md5Checksum.trim();
  const localMd5 = typeof local.md5 === "string" ? local.md5.trim() : "";
  if (existingMd5 === "" || localMd5 === "") return false;
  const existingSize = parseExistingSize(existing.size);
  if (existingSize === undefined) return false;
  if (!Number.isFinite(local.totalSize) || existingSize !== local.totalSize) {
    return false;
  }
  return existingMd5.toLowerCase() === localMd5.toLowerCase();
}
