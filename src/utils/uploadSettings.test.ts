// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UPLOAD_CHUNK_MIB,
  DEFAULT_UPLOAD_STREAMS,
  MAX_UPLOAD_STREAMS,
  MIN_UPLOAD_STREAMS,
  UPLOAD_CHUNK_OPTIONS,
  UPLOAD_RAM_BUDGET_BYTES,
  effectiveChunkBytes,
  getUploadChunkMib,
  getUploadStreams,
  setUploadChunkMib,
  setUploadStreams,
  uploadChunkBytes,
} from "./uploadSettings";
import { UPLOAD_CHUNK_MIB_KEY, UPLOAD_STREAMS_KEY } from "./storageKeys";

const MIB = 1024 * 1024;

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn(() => Promise.resolve()),
}));

vi.mock("./errorLog", () => ({ captureError: captureErrorMock }));

beforeEach(() => {
  localStorage.clear();
  captureErrorMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("uploadSettings — streams", () => {
  it("falls back to the default when nothing is stored", () => {
    expect(getUploadStreams()).toBe(DEFAULT_UPLOAD_STREAMS);
  });

  it("round-trips a valid value through storage", () => {
    setUploadStreams(6);
    expect(localStorage.getItem(UPLOAD_STREAMS_KEY)).toBe("6");
    expect(getUploadStreams()).toBe(6);
  });

  it("clamps stored values into 1..8 instead of trusting them", () => {
    localStorage.setItem(UPLOAD_STREAMS_KEY, "100");
    expect(getUploadStreams()).toBe(MAX_UPLOAD_STREAMS);
    localStorage.setItem(UPLOAD_STREAMS_KEY, "0");
    expect(getUploadStreams()).toBe(MIN_UPLOAD_STREAMS);
    localStorage.setItem(UPLOAD_STREAMS_KEY, "-7");
    expect(getUploadStreams()).toBe(MIN_UPLOAD_STREAMS);
  });

  it("clamps the setter too, so a caller cannot persist garbage", () => {
    setUploadStreams(99);
    expect(getUploadStreams()).toBe(MAX_UPLOAD_STREAMS);
    setUploadStreams(0);
    expect(getUploadStreams()).toBe(MIN_UPLOAD_STREAMS);
  });

  it("treats non-numeric garbage as absent", () => {
    localStorage.setItem(UPLOAD_STREAMS_KEY, "abc");
    expect(getUploadStreams()).toBe(DEFAULT_UPLOAD_STREAMS);
    localStorage.setItem(UPLOAD_STREAMS_KEY, "NaN");
    expect(getUploadStreams()).toBe(DEFAULT_UPLOAD_STREAMS);
    localStorage.setItem(UPLOAD_STREAMS_KEY, "");
    expect(getUploadStreams()).toBe(DEFAULT_UPLOAD_STREAMS);
  });

  it("does not crash when localStorage throws (privacy mode)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(getUploadStreams()).toBe(DEFAULT_UPLOAD_STREAMS);
    expect(() => {
      setUploadStreams(5);
    }).not.toThrow();
    expect(getUploadChunkMib()).toBe(DEFAULT_UPLOAD_CHUNK_MIB);
    expect(() => {
      setUploadChunkMib(16);
    }).not.toThrow();
    expect(captureErrorMock).toHaveBeenCalled();
  });
});

describe("uploadSettings — chunk size", () => {
  it("only ever returns one of the offered options", () => {
    expect(UPLOAD_CHUNK_OPTIONS).toEqual([8, 16, 32]);
    expect(getUploadChunkMib()).toBe(DEFAULT_UPLOAD_CHUNK_MIB);
    setUploadChunkMib(16);
    expect(getUploadChunkMib()).toBe(16);
    setUploadChunkMib(32);
    expect(getUploadChunkMib()).toBe(32);
  });

  it("falls back to the default for a value outside the options", () => {
    localStorage.setItem(UPLOAD_CHUNK_MIB_KEY, "12");
    expect(getUploadChunkMib()).toBe(DEFAULT_UPLOAD_CHUNK_MIB);
    localStorage.setItem(UPLOAD_CHUNK_MIB_KEY, "abc");
    expect(getUploadChunkMib()).toBe(DEFAULT_UPLOAD_CHUNK_MIB);
    localStorage.setItem(UPLOAD_CHUNK_MIB_KEY, "-16");
    expect(getUploadChunkMib()).toBe(DEFAULT_UPLOAD_CHUNK_MIB);
  });

  it("converts MiB to bytes", () => {
    expect(uploadChunkBytes()).toBe(DEFAULT_UPLOAD_CHUNK_MIB * MIB);
    setUploadChunkMib(32);
    expect(uploadChunkBytes()).toBe(32 * MIB);
  });
});

describe("uploadSettings — RAM budget", () => {
  it("keeps the chunk when the product fits the budget", () => {
    expect(effectiveChunkBytes(8, 32)).toBe(32 * MIB);
    expect(32 * MIB * 8).toBeLessThanOrEqual(UPLOAD_RAM_BUDGET_BYTES);
  });

  it("halves the chunk until chunk × streams fits the budget", () => {
    // 32 MiB × 32 streams = 1 GiB → 16 MiB (512 MiB) → 8 MiB (256 MiB, fits).
    const bytes = effectiveChunkBytes(32, 32);
    expect(bytes * 32).toBeLessThanOrEqual(UPLOAD_RAM_BUDGET_BYTES);
    expect(bytes).toBe(8 * MIB);
  });

  it("never returns a nonsensical chunk for hostile input", () => {
    expect(effectiveChunkBytes(1, 8)).toBe(8 * MIB);
    expect(effectiveChunkBytes(Number.NaN, 8)).toBeGreaterThan(0);
    // An absurd stream count still yields a positive, bounded chunk.
    const bytes = effectiveChunkBytes(Number.MAX_SAFE_INTEGER, 8);
    expect(bytes).toBeGreaterThan(0);
    expect(Number.isFinite(bytes)).toBe(true);
  });
});
