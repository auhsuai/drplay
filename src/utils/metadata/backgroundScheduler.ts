import type { DriveFile, MetadataCacheRow } from "../../db/db";
import { METADATA_CACHE_TTL_MS } from "./constants";
import { identityFromFile, isMetadataFreshForFile } from "./identity";
import { metadataRowPrefix } from "./cacheKeys";
import { isRealCacheEntry } from "./pipelineHelpers";

export const BACKGROUND_METADATA_START_DELAY_MS = 1500;
export const BACKGROUND_METADATA_GAP_MS = 250;

export interface BackgroundMetadataCandidate {
  fileId: string;
  name: string;
  size?: number | undefined;
  md5Checksum?: string | undefined;
  modifiedTime?: string | undefined;
}

export interface SelectBackgroundCandidatesInput {
  readonly files: readonly DriveFile[];
  readonly metadataRows: readonly MetadataCacheRow[];
  readonly ownerEmail: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

function isRowFreshForFile(
  row: MetadataCacheRow | undefined,
  file: DriveFile,
  nowMs: number,
  ttlMs: number,
): boolean {
  if (row === undefined) return false;
  if (!isRealCacheEntry(row.entry)) return false;
  const ts = row.entry.ts;
  if (typeof ts !== "number" || !Number.isFinite(ts) || nowMs - ts > ttlMs) {
    return false;
  }
  return isMetadataFreshForFile(row.entry.data, identityFromFile(file));
}

/**
 * Pure selection of library files that still need low-priority background
 * metadata enrichment: no cached row, legacy/un-enriched row, changed
 * identity (size/md5/modified), or expired TTL.
 */
export function selectBackgroundEnrichmentCandidates(
  input: SelectBackgroundCandidatesInput,
): BackgroundMetadataCandidate[] {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? METADATA_CACHE_TTL_MS;
  const prefix = metadataRowPrefix(input.ownerEmail);
  const rowsByFileId = new Map<string, MetadataCacheRow>();
  for (const row of input.metadataRows) {
    if (!row.key.startsWith(prefix)) continue;
    const fileId = row.key.slice(prefix.length);
    if (fileId === "") continue;
    rowsByFileId.set(fileId, row);
  }
  const candidates: BackgroundMetadataCandidate[] = [];
  for (const file of input.files) {
    if (file.isFolder || file.trashed) continue;
    if (file.userEmail !== input.ownerEmail) continue;
    const row = rowsByFileId.get(file.id);
    if (isRowFreshForFile(row, file, nowMs, ttlMs)) continue;
    candidates.push({
      fileId: file.id,
      name: file.name,
      ...(file.size !== undefined ? { size: file.size } : {}),
      ...(file.md5Checksum !== undefined
        ? { md5Checksum: file.md5Checksum }
        : {}),
      ...(file.modifiedTime !== undefined
        ? { modifiedTime: file.modifiedTime }
        : {}),
    });
  }
  return candidates;
}

export interface RunBackgroundEnrichmentOptions {
  readonly signal: AbortSignal;
  readonly fetchMetadata: (
    candidate: BackgroundMetadataCandidate,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly isEnabled: () => boolean;
  readonly isCooldownActive?: (fileId: string) => boolean;
  readonly isCircuitOpen?: () => boolean;
  readonly gapMs?: number;
  readonly onError?: (fileId: string, error: unknown) => void;
}

export interface RunBackgroundEnrichmentResult {
  readonly processed: number;
  readonly skipped: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Low-priority enrichment loop: one candidate at a time, bounded by the
 * caller's signal, gated by the metadata toggle / cooldown / circuit breaker.
 * Every candidate is attempted at most once per run (no retry loop).
 */
export async function runBackgroundMetadataEnrichment(
  candidates: readonly BackgroundMetadataCandidate[],
  options: RunBackgroundEnrichmentOptions,
): Promise<RunBackgroundEnrichmentResult> {
  let processed = 0;
  let skipped = 0;
  const gapMs = options.gapMs ?? BACKGROUND_METADATA_GAP_MS;
  const signal = options.signal;
  const isAborted = (): boolean => signal.aborted;
  for (const candidate of candidates) {
    if (isAborted()) break;
    if (!options.isEnabled()) break;
    if (options.isCooldownActive?.(candidate.fileId) === true) {
      skipped += 1;
      continue;
    }
    if (options.isCircuitOpen?.() === true) break;
    processed += 1;
    try {
      await options.fetchMetadata(candidate, signal);
    } catch (error: unknown) {
      options.onError?.(candidate.fileId, error);
    }
    if (isAborted()) break;
    await sleep(gapMs, signal);
  }
  return { processed, skipped };
}
