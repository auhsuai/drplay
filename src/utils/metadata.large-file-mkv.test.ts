import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache } from "./metadata";
import { HEAD_BYTES } from "./driveRangeTokenizer";
import { REAL_METADATA_VERSION } from "./metadata/constants";
import { captureError } from "./errorLog";
import {
  buildMinimalMkv,
  makeFetchMock,
  memoryStore,
} from "./metadata.testUtils";

const { filesUpdate, postCoverToCacheMock } = vi.hoisted(() => ({
  filesUpdate: vi.fn(() => 1),
  postCoverToCacheMock: vi.fn(() => Promise.resolve()),
}));
vi.mock("./coverStore", () => ({
  postCoverToCache: postCoverToCacheMock,
}));
vi.mock("../db/db", () => ({
  db: {
    metadataCache: {
      get: (key: string) => Promise.resolve(memoryStore.get(key)),
      put: (row: MetadataCacheRow) => {
        memoryStore.set(row.key, row);
        return Promise.resolve();
      },
      delete: (key: string) => {
        memoryStore.delete(key);
        return Promise.resolve();
      },
    },
    files: {
      update: filesUpdate,
    },
  },
}));
vi.mock("./errorLog", () => ({
  captureError: vi.fn(() => undefined),
}));
const { refreshAccessTokenOnceMock, waitForSwTokenPushMock } = vi.hoisted(
  () => ({
    refreshAccessTokenOnceMock: vi.fn<() => Promise<string | null>>(() =>
      Promise.resolve(null),
    ),
    waitForSwTokenPushMock: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  }),
);
vi.mock("./metadata/authRecovery", () => ({
  AUTH_TOKEN_PUSH_SETTLE_MS: 250,
  refreshAccessTokenOnce: refreshAccessTokenOnceMock,
  waitForSwTokenPush: waitForSwTokenPushMock,
}));

beforeEach(async () => {
  memoryStore.clear();
  filesUpdate.mockClear();
  vi.mocked(captureError).mockClear();
  refreshAccessTokenOnceMock.mockReset();
  refreshAccessTokenOnceMock.mockImplementation(() => Promise.resolve(null));
  waitForSwTokenPushMock.mockReset();
  waitForSwTokenPushMock.mockImplementation(() => Promise.resolve());
  clearAllMetadataCache();
  const { resetDriveCircuitBreakerForTests } =
    await import("./driveRangeTokenizer");
  resetDriveCircuitBreakerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getTrackMetadata large-file head-clamped Matroska parse", () => {
  const fresh = () => import("./metadata");
  const LARGE_VIRTUAL_SIZE = 150 * 1024 * 1024;

  it("attachment crossing the 128KB clamp keeps parsed MKV metadata instead of a fatal EndOfStreamError", async () => {
    const fixture = buildMinimalMkv({
      title: "Large MKV Title",
      attachmentBytes: 200 * 1024,
    });
    const { calls } = makeFetchMock(fixture, {
      virtualSize: LARGE_VIRTUAL_SIZE,
    });
    const { getTrackMetadata } = await fresh();

    const r = await getTrackMetadata(
      "large-mkv",
      "tok",
      LARGE_VIRTUAL_SIZE,
      "large.mkv",
    );

    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Large MKV Title");
    expect(r.codec).toBe("hevc");
    expect(r.videoWidth).toBe(1920);
    expect(r.videoHeight).toBe(1080);
    expect(r.duration).toBe(8);
    // Head-only: the clamped parse never leaves the 128KB window.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.range).toBe(`bytes=0-${String(HEAD_BYTES - 1)}`);
    expect(vi.mocked(captureError)).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "metadata-fetch-failed",
        ) as unknown as string,
      }),
    );
  });
});
