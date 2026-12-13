import { invoke } from "@tauri-apps/api/core";

import {
  PLAYABLE_AUDIO_EXTENSIONS,
  PLAYABLE_VIDEO_EXTENSIONS,
} from "./audioQuery";
import { captureError } from "./errorLog";
import {
  MAX_UPLOAD_FILE_BYTES,
  type UploadFileInput,
  type UploadJobError,
} from "./uploadJobTypes";
import { registerUploadPath } from "./uploadPathGate";

// Turning picked/dropped OS paths into queue inputs (P7).
//
// Everything the upload UI needs to answer one question: "given these absolute
// paths, what may the queue actually try?". Three rules, all enforced HERE so
// the button and the drop zone cannot disagree:
//
// 1. The size must come from disk. `UploadFileInput.totalSize` is what the
//    engine plans chunks against (`start_file_upload` re-checks it), so a
//    guessed 0/length-of-name would either be rejected as empty or plan the
//    wrong chunk count. `@tauri-apps/plugin-fs` IS a JS dependency now (the
//    export saves through it), but this `stat` still goes through the core IPC
//    directly: its payload is the shape `readProbeResult` checks, and swapping
//    in the wrapper would change that shape without buying anything here.
// 2. A file the engine is guaranteed to refuse (0 byte, over the 5 TiB
//    ceiling) is dropped here with a toast instead of taking a queue slot and
//    failing asynchronously.
// 3. A path that is not a file (a dropped folder) is skipped QUIETLY: dropping
//    a folder is a normal mistake, not an upload error, and the queue is
//    file-only.
//
// Nothing here throws: a whole drop batch must survive one unreadable path, and
// every skip is logged with a name (never a full path) so the error log can
// explain a "nothing happened" report.

const LOG_SOURCE = "uploadPicker";

/**
 * The fs plugin's `stat` command, called through the core IPC (see the header).
 * Kept identical to the restore path's constant: one command name for one
 * capability.
 */
export const FS_STAT_COMMAND = "plugin:fs|stat";

/** Audio extension -> MIME type. Deliberately explicit instead of
 *  `mimeType = "audio/" + ext`: Drive stores the type it is given, and the
 *  browser/player later decides how to serve the file from it. `audio/mp3` is
 *  not the registered type (`audio/mpeg`), `.m4a` is an MP4 container
 *  (`audio/mp4`), and `.wma`/`.ape`/`.wv`/`.tak`/`.dsf`/`.dff` have no
 *  `audio/<ext>` form at all. */
export const AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".wma": "audio/x-ms-wma",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".oga": "audio/ogg",
  ".m4b": "audio/mp4",
  ".ape": "audio/x-ape",
  ".wv": "audio/x-wavpack",
  ".tak": "audio/x-tak",
  ".dsf": "audio/x-dsf",
  ".dff": "audio/x-dff",
};

/** Video extension -> MIME type, same reasoning as the audio table. */
export const VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".mkv": "video/x-matroska",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".ogv": "video/ogg",
  ".3gp": "video/3gpp",
  ".vob": "video/dvd",
  ".asf": "video/x-ms-asf",
  ".ts": "video/mp2t",
};

/** What an unknown extension becomes. Drive accepts anything, and the engine
 *  streams bytes: a wrong-but-inert type is better than refusing a file whose
 *  extension this build has never heard of. */
export const FALLBACK_UPLOAD_MIME = "application/octet-stream";

/** The single picker filter, built from the SAME lists the library uses, so a
 *  file the app can play is a file the user can upload. */
export const UPLOAD_DIALOG_FILTERS: readonly {
  name: string;
  extensions: string[];
}[] = [
  {
    name: "Media",
    extensions: [
      ...PLAYABLE_AUDIO_EXTENSIONS,
      ...PLAYABLE_VIDEO_EXTENSIONS,
    ].map((extension) => extension.replace(/^\./, "")),
  },
];

/** The last path segment, for both Windows (`\`) and POSIX (`/`) separators —
 *  a path arrives from the OS dialog or a Tauri drop event, not from us. */
export function basenameFromPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/** Lower-cased extension INCLUDING the dot, or `""` when there is none.
 *  A leading-dot name (`.nomedia`) has no extension. */
export function extensionFromPath(fileName: string): string {
  const name = basenameFromPath(fileName);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot).toLowerCase();
}

/** MIME type for a file name, from the two named tables above. */
export function mimeTypeForPath(fileName: string): string {
  const extension = extensionFromPath(fileName);
  if (extension === "") return FALLBACK_UPLOAD_MIME;
  return (
    AUDIO_MIME_BY_EXT[extension] ??
    VIDEO_MIME_BY_EXT[extension] ??
    FALLBACK_UPLOAD_MIME
  );
}

/** A path the caller may queue, or the reason it was skipped. */
export type UploadProbe =
  | { kind: "file"; size: number }
  | { kind: "not-a-file" }
  | { kind: "unreadable" };

/**
 * "Is this path a readable file, and how big is it?"
 *
 * The scope registration runs first: `stat` needs the path in scope anyway, and
 * `register_upload_path` canonicalises it (a missing path is rejected there),
 * so one call answers both "does it exist" and "may we read it".
 */
export async function probeUploadPath(filePath: string): Promise<UploadProbe> {
  const inScope = await registerUploadPath(filePath);
  if (!inScope) return { kind: "unreadable" };
  try {
    const info = await invoke<unknown>(FS_STAT_COMMAND, { path: filePath });
    if (typeof info !== "object" || info === null)
      return { kind: "unreadable" };
    const record = info as { isFile?: unknown; size?: unknown };
    if (record.isFile === false) return { kind: "not-a-file" };
    const size =
      typeof record.size === "number" ? record.size : Number(record.size);
    if (!Number.isFinite(size)) return { kind: "unreadable" };
    return { kind: "file", size };
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-stat-failed:${basenameFromPath(filePath)}:${describe(err)}`,
    });
    return { kind: "unreadable" };
  }
}

/** What a batch of paths became. `rejection` is the FIRST reason a path was
 *  skipped, so the caller can show one toast instead of one per file. */
export interface UploadPickOutcome {
  files: UploadFileInput[];
  rejection: UploadJobError | null;
}

/** Reason for a file the pre-flight gate refuses, in the engine's vocabulary
 *  (`uploadErrorKey` already translates both codes). */
function rejectionForSize(size: number): UploadJobError | null {
  if (size <= 0) {
    return { code: "empty_file", message: "empty_file: the file is 0 bytes" };
  }
  if (size > MAX_UPLOAD_FILE_BYTES) {
    return {
      code: "too_large",
      message: `too_large: ${String(size)} bytes`,
    };
  }
  return null;
}

/**
 * Maps absolute paths to queue inputs. Never throws; never queues a path that
 * is not a usable file. Directories are skipped without a rejection reason
 * (see the header): only real problems become a toast.
 */
export async function toUploadFileInputs(
  paths: readonly string[],
): Promise<UploadPickOutcome> {
  const files: UploadFileInput[] = [];
  let rejection: UploadJobError | null = null;

  for (const filePath of paths) {
    const probe = await probeUploadPath(filePath);
    if (probe.kind === "not-a-file") {
      void captureError({
        level: "info",
        source: LOG_SOURCE,
        message: `upload-skipped-not-a-file:${basenameFromPath(filePath)}`,
      });
      continue;
    }
    if (probe.kind === "unreadable") {
      rejection ??= {
        code: "io",
        message: `io: cannot read ${basenameFromPath(filePath)}`,
      };
      continue;
    }
    const refusal = rejectionForSize(probe.size);
    if (refusal) {
      rejection ??= refusal;
      continue;
    }
    const fileName = basenameFromPath(filePath);
    files.push({
      filePath,
      fileName,
      mimeType: mimeTypeForPath(fileName),
      totalSize: probe.size,
    });
  }

  return { files, rejection };
}

function describe(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}
