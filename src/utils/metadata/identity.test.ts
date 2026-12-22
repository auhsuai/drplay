import { describe, expect, it } from "vitest";
import {
  identityFromFile,
  isCacheIdentityMatch,
  isEnrichmentCurrent,
  isMetadataFreshForFile,
  normalizeMd5Checksum,
} from "./identity";
import type { CachedMetadata } from "./types";

function entry(overrides: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "Song",
    artist: "Artist",
    duration: 120,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    size: 1000,
    md5Checksum: "abc123",
    modifiedTime: "2025-01-01T00:00:00.000Z",
    enrichmentVersion: 1,
    ...overrides,
  };
}

describe("metadata cache identity", () => {
  it("accepts a matching size/md5/modifiedTime identity", () => {
    const identity = identityFromFile({
      size: 1000,
      md5Checksum: "ABC123",
      modifiedTime: "2025-01-01T00:00:00.000Z",
    });
    expect(isCacheIdentityMatch(entry(), identity)).toBe(true);
    expect(isMetadataFreshForFile(entry(), identity)).toBe(true);
  });

  it("invalidates when the file size changes", () => {
    expect(
      isCacheIdentityMatch(entry(), { size: 2000, md5Checksum: undefined }),
    ).toBe(false);
    expect(isCacheIdentityMatch(entry(), { size: 2000 })).toBe(false);
  });

  it("invalidates when md5 changes even with the same size", () => {
    const identity = identityFromFile({ size: 1000, md5Checksum: "def456" });
    expect(isCacheIdentityMatch(entry(), identity)).toBe(false);
  });

  it("treats an equal md5 as authoritative over modifiedTime changes", () => {
    const identity = identityFromFile({
      size: 1000,
      md5Checksum: "abc123",
      modifiedTime: "2026-02-02T00:00:00.000Z",
    });
    expect(isCacheIdentityMatch(entry(), identity)).toBe(true);
  });

  it("falls back to size/modifiedTime when md5 is missing on either side", () => {
    const legacyEntry = entry();
    delete legacyEntry.md5Checksum;
    expect(
      isCacheIdentityMatch(legacyEntry, {
        size: 1000,
        md5Checksum: "abc123",
        modifiedTime: "2025-01-01T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      isCacheIdentityMatch(legacyEntry, {
        size: 1000,
        md5Checksum: "abc123",
        modifiedTime: "2026-02-02T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isCacheIdentityMatch(entry(), {
        size: 1000,
        modifiedTime: "2026-02-02T00:00:00.000Z",
      }),
    ).toBe(false);
  });

  it("requires a size when the strict IDB rule is used but tolerates missing size in memory", () => {
    const legacyNoSize = entry();
    delete legacyNoSize.size;
    expect(isCacheIdentityMatch(legacyNoSize, { size: 1000 })).toBe(false);
    expect(
      isCacheIdentityMatch(
        legacyNoSize,
        { size: 1000 },
        { requireSize: false },
      ),
    ).toBe(true);
  });

  it("treats old rows without an enrichment version and placeholders as not fresh", () => {
    const oldVersion = entry();
    delete oldVersion.enrichmentVersion;
    expect(isEnrichmentCurrent(oldVersion)).toBe(false);
    expect(isEnrichmentCurrent(entry({ v: 9 }))).toBe(false);
    expect(isMetadataFreshForFile(entry(), { size: 1000 })).toBe(true);
    expect(isMetadataFreshForFile(oldVersion, { size: 1000 })).toBe(false);
  });

  it("normalizes md5 casing and blanks", () => {
    expect(normalizeMd5Checksum("  AbC123 ")).toBe("abc123");
    expect(normalizeMd5Checksum("")).toBeUndefined();
    expect(normalizeMd5Checksum(undefined)).toBeUndefined();
  });
});
