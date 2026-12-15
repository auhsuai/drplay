import {
  UPLOAD_CHUNK_MIB_KEY,
  UPLOAD_CONFLICT_MODE_KEY,
  UPLOAD_STREAMS_KEY,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "./storageKeys";

// Upload queue settings (P4) — the single source of truth for "how many files
// upload at once" and "how big is one chunk".
//
// Both values sit in localStorage because they are device-local transfer knobs,
// not account state: a laptop on wifi and a desktop on fibre want different
// numbers, and neither belongs in the synced config. Every read is defensive
// (storage can throw in privacy mode, and the value can be hand-edited or left
// over from an older build): garbage degrades to the default instead of
// reaching the Rust engine.
//
// RAM budget: the engine keeps one chunk buffer per in-flight upload, so
// `chunk × streams` is the real memory ceiling of the queue. 256 MiB leaves
// room for the audio pipeline + WebView on a 8 GB machine; a combination over
// budget is lowered (never rejected) by `effectiveChunkBytes`, so raising the
// stream count can never OOM the app.

export const DEFAULT_UPLOAD_STREAMS = 4;
export const MIN_UPLOAD_STREAMS = 1;
export const MAX_UPLOAD_STREAMS = 8;

/** Chunk sizes offered in Settings, in MiB. Each is a legal Drive chunk size
 * (multiple of 256 KiB) and matches the engine's MIN/MAX chunk bounds. */
export const UPLOAD_CHUNK_OPTIONS = [8, 16, 32] as const;
export const DEFAULT_UPLOAD_CHUNK_MIB = 8;

/** How the upload flow should handle a file whose name already exists. */
export const UPLOAD_CONFLICT_MODES = [
  "ask",
  "skip",
  "replace",
  "keepBoth",
] as const;
export type UploadConflictMode = (typeof UPLOAD_CONFLICT_MODES)[number];
export const DEFAULT_UPLOAD_CONFLICT_MODE: UploadConflictMode = "ask";

/** Upper bound for `chunk × streams`, in bytes. */
export const UPLOAD_RAM_BUDGET_BYTES = 256 * 1024 * 1024;

const MIB = 1024 * 1024;
// Floor for the budget-halving loop: 256 KiB is the engine's MIN_CHUNK_SIZE,
// so the result is still a chunk size Drive accepts.
const MIN_CHUNK_BYTES = 256 * 1024;

const LOG_SOURCE = "uploadSettings";

/** Parses a stored integer, or null when the value is absent/garbage. */
function readStoredNumber(key: string, label: string): number | null {
  const raw = safeLocalStorageGet(key, label, LOG_SOURCE);
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampStreams(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UPLOAD_STREAMS;
  return Math.min(
    MAX_UPLOAD_STREAMS,
    Math.max(MIN_UPLOAD_STREAMS, Math.round(value)),
  );
}

function isChunkOption(value: number): boolean {
  return (UPLOAD_CHUNK_OPTIONS as readonly number[]).includes(value);
}

function isUploadConflictMode(value: unknown): value is UploadConflictMode {
  return (
    typeof value === "string" &&
    (UPLOAD_CONFLICT_MODES as readonly string[]).includes(value)
  );
}

/** Number of files uploaded concurrently, always within 1..8. */
export function getUploadStreams(): number {
  const stored = readStoredNumber(UPLOAD_STREAMS_KEY, "upload-streams-read");
  if (stored === null) return DEFAULT_UPLOAD_STREAMS;
  return clampStreams(stored);
}

export function setUploadStreams(n: number): void {
  safeLocalStorageSet(
    UPLOAD_STREAMS_KEY,
    String(clampStreams(n)),
    "upload-streams-write",
    LOG_SOURCE,
  );
}

/** Chunk size in MiB; only ever one of UPLOAD_CHUNK_OPTIONS. */
export function getUploadChunkMib(): number {
  const stored = readStoredNumber(UPLOAD_CHUNK_MIB_KEY, "upload-chunk-read");
  if (stored === null || !isChunkOption(stored))
    return DEFAULT_UPLOAD_CHUNK_MIB;
  return stored;
}

export function setUploadChunkMib(n: number): void {
  const next = isChunkOption(n) ? n : DEFAULT_UPLOAD_CHUNK_MIB;
  safeLocalStorageSet(
    UPLOAD_CHUNK_MIB_KEY,
    String(next),
    "upload-chunk-write",
    LOG_SOURCE,
  );
}

/** Stored conflict policy; missing/garbage values degrade to "ask". */
export function getUploadConflictMode(): UploadConflictMode {
  const raw = safeLocalStorageGet(
    UPLOAD_CONFLICT_MODE_KEY,
    "upload-conflict-mode-read",
    LOG_SOURCE,
  );
  if (raw === null) return DEFAULT_UPLOAD_CONFLICT_MODE;
  const trimmed = raw.trim();
  return isUploadConflictMode(trimmed) ? trimmed : DEFAULT_UPLOAD_CONFLICT_MODE;
}

export function setUploadConflictMode(mode: UploadConflictMode): void {
  const next = isUploadConflictMode(mode) ? mode : DEFAULT_UPLOAD_CONFLICT_MODE;
  safeLocalStorageSet(
    UPLOAD_CONFLICT_MODE_KEY,
    next,
    "upload-conflict-mode-write",
    LOG_SOURCE,
  );
}

/** The configured chunk size in bytes, for `UploadRequest.chunk_size`. */
export function uploadChunkBytes(): number {
  return getUploadChunkMib() * MIB;
}

/**
 * The chunk size actually usable with `streams` concurrent uploads: halves the
 * configured chunk until `chunk × streams` fits UPLOAD_RAM_BUDGET_BYTES, with
 * MIN_CHUNK_BYTES as the floor. Never throws and never returns 0, so the engine
 * always receives a legal chunk size.
 */
export function effectiveChunkBytes(streams: number, chunkMib: number): number {
  const safeStreams =
    Number.isFinite(streams) && streams > 0 ? Math.floor(streams) : 1;
  const safeChunkMib = isChunkOption(chunkMib)
    ? chunkMib
    : DEFAULT_UPLOAD_CHUNK_MIB;
  let bytes = safeChunkMib * MIB;
  while (
    bytes * safeStreams > UPLOAD_RAM_BUDGET_BYTES &&
    bytes > MIN_CHUNK_BYTES
  ) {
    bytes = Math.max(MIN_CHUNK_BYTES, Math.floor(bytes / 2));
  }
  return bytes;
}
