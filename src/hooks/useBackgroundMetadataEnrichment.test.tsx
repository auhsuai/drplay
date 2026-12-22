// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type DriveFile, type MetadataCacheRow } from "../db/db";
import { useBackgroundMetadataEnrichment } from "./useBackgroundMetadataEnrichment";
import { getTrackMetadata } from "../utils/metadata";
import { metadataRowPrefix } from "../utils/metadata/cacheKeys";
import {
  setMetadataFetchEnabled,
  METADATA_FETCH_STORAGE_KEY,
} from "../utils/metadata/settings";
import { useAuthStore } from "../store/authStore";
import { USER_EMAIL_KEY } from "../utils/storageKeys";

vi.mock("../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
}));
vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(() => undefined),
}));
vi.mock("../utils/metadata/backgroundScheduler", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../utils/metadata/backgroundScheduler")
    >();
  return {
    ...actual,
    BACKGROUND_METADATA_START_DELAY_MS: 5,
    runBackgroundMetadataEnrichment: (
      candidates: Parameters<typeof actual.runBackgroundMetadataEnrichment>[0],
      options: Parameters<typeof actual.runBackgroundMetadataEnrichment>[1],
    ) =>
      actual.runBackgroundMetadataEnrichment(candidates, {
        ...options,
        gapMs: 0,
      }),
  };
});

const mockedFetch = vi.mocked(getTrackMetadata);
const OWNER = "owner@example.com";

function driveFile(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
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

function cacheRow(
  id: string,
  entry: Record<string, unknown>,
): MetadataCacheRow {
  return {
    key: `${metadataRowPrefix(OWNER)}${id}`,
    entry: {
      version: 2,
      ts: Date.now(),
      data: {
        title: "Cached",
        artist: "Artist",
        duration: 120,
        durationEstimated: false,
        pictureData: null,
        pictureDataFull: null,
        v: 8,
        ...entry,
      },
    },
  };
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem(USER_EMAIL_KEY, OWNER);
  useAuthStore.setState({ activeAccountId: OWNER });
  await db.files.clear();
  await db.metadataCache.clear();
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue({
    title: "ok",
    artist: "a",
    duration: 1,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
  });
});

afterEach(async () => {
  cleanup();
  await db.files.clear();
  await db.metadataCache.clear();
  localStorage.clear();
});

describe("useBackgroundMetadataEnrichment", () => {
  it("skips fresh cache and enriches only missing/changed files at background priority", async () => {
    await db.files.bulkPut([
      driveFile("fresh"),
      driveFile("missing"),
      driveFile("changed", { md5Checksum: "md5-new" }),
    ]);
    await db.metadataCache.put(
      cacheRow("fresh", {
        size: 1000,
        md5Checksum: "md5-fresh",
        modifiedTime: "2025-01-01T00:00:00.000Z",
        enrichmentVersion: 1,
      }),
    );
    await db.metadataCache.put(
      cacheRow("changed", {
        size: 1000,
        md5Checksum: "md5-old",
        modifiedTime: "2025-01-01T00:00:00.000Z",
        enrichmentVersion: 1,
      }),
    );
    renderHook(() => {
      useBackgroundMetadataEnrichment({ token: "tok" });
    });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    const ids = mockedFetch.mock.calls.map((call) => call[0]);
    expect(ids).not.toContain("fresh");
    expect(ids).toContain("missing");
    expect(ids).toContain("changed");
    for (const call of mockedFetch.mock.calls) {
      expect(call[5]).toBe(true);
      expect(call[6]).toBe("background");
      expect(typeof call[7]?.md5Checksum).toBe("string");
    }
  });

  it("does not fetch when the metadata toggle is off", async () => {
    setMetadataFetchEnabled(false);
    await db.files.put(driveFile("missing"));
    renderHook(() => {
      useBackgroundMetadataEnrichment({ token: "tok" });
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(METADATA_FETCH_STORAGE_KEY)).toBe("false");
  });

  it("does not fetch without a token or when disabled", async () => {
    await db.files.put(driveFile("missing"));
    renderHook(() => {
      useBackgroundMetadataEnrichment({ token: null, enabled: true });
    });
    renderHook(() => {
      useBackgroundMetadataEnrichment({ token: "tok", enabled: false });
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("cancels pending background work on unmount", async () => {
    await db.files.put(driveFile("missing"));
    const view = renderHook(() => {
      useBackgroundMetadataEnrichment({ token: "tok" });
    });
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});
