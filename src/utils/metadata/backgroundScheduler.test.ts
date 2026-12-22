import { describe, expect, it, vi } from "vitest";
import type { DriveFile, MetadataCacheRow } from "../../db/db";
import {
  runBackgroundMetadataEnrichment,
  selectBackgroundEnrichmentCandidates,
} from "./backgroundScheduler";
import type { BackgroundMetadataCandidate } from "./backgroundScheduler";
import { METADATA_CACHE_TTL_MS } from "./constants";
import type { CachedMetadata } from "./types";

const OWNER = "owner@example.com";

function file(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parentId: "root",
    size: 1000,
    modifiedTime: "2025-01-01T00:00:00.000Z",
    md5Checksum: `md5-${id}`,
    trashed: false,
    isFolder: false,
    userEmail: OWNER,
    ...overrides,
  };
}

function meta(overrides: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "Song",
    artist: "Artist",
    duration: 120,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    size: 1000,
    md5Checksum: "md5-a",
    modifiedTime: "2025-01-01T00:00:00.000Z",
    enrichmentVersion: 1,
    ...overrides,
  };
}

function row(
  id: string,
  data: CachedMetadata,
  ts = Date.now(),
  owner = OWNER,
): MetadataCacheRow {
  return {
    key: `metadata_${owner}_${id}`,
    entry: { version: 3, data, ts },
  };
}

describe("background metadata enrichment candidate selection", () => {
  it("skips fresh enriched cache rows and selects missing, re-enriched, changed and expired rows", () => {
    const now = 1_700_000_000_000;
    const files = [
      file("fresh"),
      file("missing"),
      file("old-version"),
      file("size-changed", { size: 2222 }),
      file("md5-changed", { md5Checksum: "md5-new" }),
      file("expired"),
      file("folder", { isFolder: true }),
      file("trashed", { trashed: true }),
      file("other-owner", { userEmail: "other@example.com" }),
    ];
    const oldVersionMeta = meta({ md5Checksum: "md5-old-version" });
    delete oldVersionMeta.enrichmentVersion;
    const rows = [
      row("fresh", meta({ md5Checksum: "md5-fresh" }), now),
      row("old-version", oldVersionMeta, now),
      row("size-changed", meta({ md5Checksum: "md5-size-changed" }), now),
      row("md5-changed", meta({ md5Checksum: "md5-old", size: 1000 }), now),
      row(
        "expired",
        meta({ md5Checksum: "md5-expired" }),
        now - METADATA_CACHE_TTL_MS - 1,
      ),
    ];
    const candidates = selectBackgroundEnrichmentCandidates({
      files,
      metadataRows: rows,
      ownerEmail: OWNER,
      nowMs: now,
    });
    expect(candidates.map((c) => c.fileId)).toEqual([
      "missing",
      "old-version",
      "size-changed",
      "md5-changed",
      "expired",
    ]);
    expect(candidates[0]).toMatchObject({
      fileId: "missing",
      name: "missing.mp3",
      size: 1000,
      md5Checksum: "md5-missing",
      modifiedTime: "2025-01-01T00:00:00.000Z",
    });
  });

  it("ignores metadata rows from another owner or with malformed envelopes", () => {
    const now = Date.now();
    const candidates = selectBackgroundEnrichmentCandidates({
      files: [file("a"), file("b")],
      metadataRows: [
        row("a", meta({ md5Checksum: "md5-a" }), now, "other@example.com"),
        {
          key: `metadata_${OWNER}_b`,
          entry: { version: 99, data: meta(), ts: now },
        },
      ],
      ownerEmail: OWNER,
      nowMs: now,
    });
    expect(candidates.map((c) => c.fileId)).toEqual(["a", "b"]);
  });
});

describe("background metadata enrichment runner", () => {
  function candidates(ids: string[]): BackgroundMetadataCandidate[] {
    return ids.map((id) => ({
      fileId: id,
      name: `${id}.mp3`,
      size: 1000,
      md5Checksum: `md5-${id}`,
      modifiedTime: "2025-01-01T00:00:00.000Z",
    }));
  }

  it("fetches each candidate sequentially at most once with the background signal", async () => {
    const order: string[] = [];
    const fetchMetadata = vi.fn(
      (candidate: BackgroundMetadataCandidate, signal: AbortSignal) => {
        expect(signal.aborted).toBe(false);
        order.push(candidate.fileId);
        return Promise.resolve();
      },
    );
    const result = await runBackgroundMetadataEnrichment(
      candidates(["a", "b", "c"]),
      {
        signal: new AbortController().signal,
        fetchMetadata,
        isEnabled: () => true,
        gapMs: 0,
      },
    );
    expect(order).toEqual(["a", "b", "c"]);
    expect(fetchMetadata).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ processed: 3, skipped: 0 });
  });

  it("does nothing when the metadata toggle is off or turns off mid-run", async () => {
    let enabled = true;
    const fetchMetadata = vi.fn(() => {
      enabled = false;
      return Promise.resolve();
    });
    const result = await runBackgroundMetadataEnrichment(
      candidates(["a", "b", "c"]),
      {
        signal: new AbortController().signal,
        fetchMetadata,
        isEnabled: () => enabled,
        gapMs: 0,
      },
    );
    expect(fetchMetadata).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ processed: 1, skipped: 0 });

    fetchMetadata.mockClear();
    await runBackgroundMetadataEnrichment(candidates(["a"]), {
      signal: new AbortController().signal,
      fetchMetadata,
      isEnabled: () => false,
      gapMs: 0,
    });
    expect(fetchMetadata).not.toHaveBeenCalled();
  });

  it("skips files in cooldown and stops when the app-wide circuit breaker is open", async () => {
    let circuitOpen = false;
    const fetched: string[] = [];
    const fetchMetadata = vi.fn((candidate: BackgroundMetadataCandidate) => {
      fetched.push(candidate.fileId);
      circuitOpen = true;
      return Promise.resolve();
    });
    const result = await runBackgroundMetadataEnrichment(
      candidates(["a", "b", "c"]),
      {
        signal: new AbortController().signal,
        fetchMetadata,
        isEnabled: () => true,
        isCooldownActive: (id) => id === "a",
        isCircuitOpen: () => circuitOpen,
        gapMs: 0,
      },
    );
    expect(fetched).toEqual(["b"]);
    expect(fetchMetadata).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ processed: 1, skipped: 1 });
  });

  it("cancels between candidates on abort and reports errors without retrying", async () => {
    const controller = new AbortController();
    const onError = vi.fn();
    const error = new Error("boom");
    const fetchMetadata = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockImplementationOnce(() => {
        controller.abort();
        return Promise.resolve();
      });
    const result = await runBackgroundMetadataEnrichment(
      candidates(["a", "b", "c"]),
      {
        signal: controller.signal,
        fetchMetadata,
        isEnabled: () => true,
        gapMs: 0,
        onError,
      },
    );
    expect(fetchMetadata).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith("a", error);
    expect(result).toEqual({ processed: 2, skipped: 0 });
  });
});
