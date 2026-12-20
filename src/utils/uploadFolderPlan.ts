// Folder upload plan (P12b): the pure translation from "what the OS tree looks
// like" to "what Drive has to be told".
//
// Drive has no "upload this folder" endpoint, so a folder upload is a sequence
// of folder creates followed by per-file uploads into the folder each file
// belongs to. This module owns the DECISION (which files are uploaded, which
// directory each one goes into, which directories must exist); creating them and
// uploading the bytes happens elsewhere, so the decision is testable without a
// single IPC call.
//
// Two rules are worth stating because they are contracts with the rest of the
// feature:
//
// 1. `dirs` is passed through UNCHANGED. The Rust scan already emits every
//    directory parent-before-child (empty ones included), and that order is what
//    lets the create step resolve a parent id it has just been handed. Sorting
//    or filtering here would silently break it.
// 2. Every regular file the scan reports is uploaded, whatever its extension:
//    the upload feature does not restrict file types (display-side playability
//    filters are separate and unchanged).

/** Mirrors `file_upload::tree::UploadTree` (Rust, `camelCase` on the wire). */
export interface UploadTree {
  /** Relative, `/`-separated, parent before child, never includes the root. */
  dirs: string[];
  files: UploadTreeFile[];
  /** The walk stopped early on a limit: the upload is partial. */
  truncated: boolean;
  /** Entries left out by the scan (symlinks, specials, unreadable branches). */
  skipped: number;
}

/** Mirrors `file_upload::tree::UploadTreeFile`. */
export interface UploadTreeFile {
  /** Relative to the picked root, `/`-separated on every OS. */
  relativePath: string;
  size: number;
}

export interface UploadFolderPlanEntry {
  /** "Album/Disc 1/01.mp3" — as reported by the scan. */
  relativePath: string;
  size: number;
  /** Parent folder, relative to the batch root. `""` = the batch root itself. */
  relativeDir: string;
}

export interface UploadFolderPlan {
  /** Directory list for the create step, in the scan's parent-first order. */
  dirs: string[];
  files: UploadFolderPlanEntry[];
  /** Always 0 now that every regular file is planned; kept for the outcome shape. */
  skippedFiles: number;
}

/**
 * Parent of a relative path, `""` for a top-level entry.
 *
 * `relativePath` comes from the Rust walk, which normalises every separator to
 * `/` — unlike `uploadPicker`'s OS-path helpers, which must also handle `\`.
 */
export function parentDirOf(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index <= 0 ? "" : relativePath.slice(0, index);
}

/** Last segment of a relative path ("Album/01.mp3" -> "01.mp3"). */
export function fileNameOf(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index < 0 ? relativePath : relativePath.slice(index + 1);
}

/**
 * Splits a scanned tree into "directories to create" and "files to upload".
 *
 * A file whose directory the scan did not list (a tree that lost an entry) is
 * KEPT: `relativeDir` is reported as-is, and the create step adds the missing
 * ancestor rather than the file being dropped or filed at the batch root.
 */
export function planFolderUpload(tree: UploadTree): UploadFolderPlan {
  const files = tree.files.map(
    (file): UploadFolderPlanEntry => ({
      relativePath: file.relativePath,
      size: file.size,
      relativeDir: parentDirOf(file.relativePath),
    }),
  );

  return { dirs: [...tree.dirs], files, skippedFiles: 0 };
}
