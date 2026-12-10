import { describe, expect, it } from "vitest";
import { UPLOAD_ETA_MAX_SECONDS, formatUploadEta } from "./uploadThroughput";

// Pure arithmetic, no clock, no socket, no React. The invariants that matter
// are "no estimate is ever NaN or Infinity" and "a finished transfer reads 0:00
// instead of a negative clock". The measurement half (sliding-window speed) was
// removed on purpose: the engine's own EWMA is the single speed source, so only
// the formatting is left to prove here.

describe("formatUploadEta", () => {
  it("returns null when there is no estimate to show", () => {
    expect(formatUploadEta(1024, 0)).toBeNull();
    expect(formatUploadEta(1024, -5)).toBeNull();
    expect(formatUploadEta(1024, Number.NaN)).toBeNull();
    expect(formatUploadEta(Number.POSITIVE_INFINITY, 1024)).toBeNull();
    // Beyond a day is noise, not information.
    expect(formatUploadEta(1024 * 1024 * 1024, 1)).toBeNull();
    expect(UPLOAD_ETA_MAX_SECONDS).toBe(24 * 60 * 60);
  });

  it("formats a clock the surrounding label can use", () => {
    // 1000 bytes at 100 B/s = 10 s.
    expect(formatUploadEta(1000, 100)).toBe("0:10");
    // 60 s stays `m:ss`; an hour and beyond grows to `h:mm:ss`.
    expect(formatUploadEta(60 * 1000, 1000)).toBe("1:00");
    expect(formatUploadEta(60 * 60 * 1000, 1000)).toBe("1:00:00");
    expect(
      formatUploadEta(2 * 60 * 60 * 1000 + 5 * 60 * 1000 + 3000, 1000),
    ).toBe("2:05:03");
  });

  it("clamps a finished transfer to 0:00 instead of a negative clock", () => {
    expect(formatUploadEta(0, 1024)).toBe("0:00");
    expect(formatUploadEta(-10, 1024)).toBe("0:00");
  });

  it("pins the boundary: one second under the cap still formats", () => {
    const justUnder = UPLOAD_ETA_MAX_SECONDS - 1;
    expect(formatUploadEta(justUnder, 1)).toBe("23:59:59");
  });
});
