import { METADATA_ENRICHMENT_VERSION, V_PLACEHOLDER } from "./constants";
import type { CachedMetadata, MetadataFileIdentity } from "./types";

export function normalizeMd5Checksum(
  value: string | null | undefined,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? undefined : trimmed;
}

export function normalizeModifiedTime(
  value: string | null | undefined,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function identityFromFile(file: {
  size?: number | undefined;
  md5Checksum?: string | undefined;
  modifiedTime?: string | undefined;
}): MetadataFileIdentity {
  const identity: MetadataFileIdentity = {};
  if (typeof file.size === "number" && Number.isFinite(file.size)) {
    identity.size = file.size;
  }
  const md5 = normalizeMd5Checksum(file.md5Checksum);
  if (md5 !== undefined) identity.md5Checksum = md5;
  const modifiedTime = normalizeModifiedTime(file.modifiedTime);
  if (modifiedTime !== undefined) identity.modifiedTime = modifiedTime;
  return identity;
}

/**
 * Validates a cached entry against the caller's file identity.
 *
 * - A known expected size must match the stored size (strict IDB rule; memory
 *   callers may opt out for legacy rows without a size).
 * - When both sides carry md5, md5 is authoritative; a mismatch is stale even
 *   with the same byte size.
 * - When md5 is missing on either side, size + modifiedTime are the fallback.
 */
export function isCacheIdentityMatch(
  entry: CachedMetadata,
  identity: MetadataFileIdentity,
  options: { requireSize?: boolean } = {},
): boolean {
  const requireSize = options.requireSize ?? true;
  if (
    requireSize &&
    typeof identity.size === "number" &&
    identity.size > 0 &&
    entry.size !== identity.size
  ) {
    return false;
  }
  if (
    !requireSize &&
    typeof identity.size === "number" &&
    identity.size > 0 &&
    typeof entry.size === "number" &&
    entry.size !== identity.size
  ) {
    return false;
  }
  const entryMd5 = normalizeMd5Checksum(entry.md5Checksum);
  const expectedMd5 = normalizeMd5Checksum(identity.md5Checksum);
  if (entryMd5 !== undefined && expectedMd5 !== undefined) {
    return entryMd5 === expectedMd5;
  }
  const entryModified = normalizeModifiedTime(entry.modifiedTime);
  const expectedModified = normalizeModifiedTime(identity.modifiedTime);
  if (
    entryModified !== undefined &&
    expectedModified !== undefined &&
    entryModified !== expectedModified
  ) {
    return false;
  }
  return true;
}

export function isEnrichmentCurrent(entry: CachedMetadata): boolean {
  return (
    entry.v < V_PLACEHOLDER &&
    entry.enrichmentVersion === METADATA_ENRICHMENT_VERSION
  );
}

export function isMetadataFreshForFile(
  entry: CachedMetadata,
  identity: MetadataFileIdentity,
): boolean {
  return isEnrichmentCurrent(entry) && isCacheIdentityMatch(entry, identity);
}
