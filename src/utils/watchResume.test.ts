import { beforeEach, describe, expect, it, vi } from "vitest";
import { getWatchPositions } from "./history";
import { captureError } from "./errorLog";
import {
  WATCH_RESUME_END_GUARD_SEC,
  getWatchResumeStart,
  resolveWatchResumeStart,
} from "./watchResume";

vi.mock("./history", () => ({
  getWatchPositions: vi.fn(),
}));

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedGetWatchPositions = vi.mocked(getWatchPositions);
const mockedCaptureError = vi.mocked(captureError);

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetWatchPositions.mockResolvedValue(new Map());
  mockedCaptureError.mockResolvedValue(undefined);
});

describe("resolveWatchResumeStart — which stored positions are engine input", () => {
  it("resumes from a position well before the end", () => {
    expect(resolveWatchResumeStart(120, 600)).toBe(120);
  });

  it("resumes from a position just inside the end guard", () => {
    // 600 - 5 = 595 is the first guarded second: 594 is still resumable.
    expect(resolveWatchResumeStart(594, 600)).toBe(594);
  });

  it("drops a position inside the last seconds of the file", () => {
    expect(resolveWatchResumeStart(596, 600)).toBeUndefined();
    expect(resolveWatchResumeStart(600, 600)).toBeUndefined();
  });

  it("treats the guard boundary itself as the end", () => {
    expect(resolveWatchResumeStart(595, 600)).toBeUndefined();
  });

  it("drops a missing, non-finite or non-positive position", () => {
    expect(resolveWatchResumeStart(undefined, 600)).toBeUndefined();
    expect(resolveWatchResumeStart(0, 600)).toBeUndefined();
    expect(resolveWatchResumeStart(-1, 600)).toBeUndefined();
    expect(resolveWatchResumeStart(Number.NaN, 600)).toBeUndefined();
    expect(
      resolveWatchResumeStart(Number.POSITIVE_INFINITY, 600),
    ).toBeUndefined();
  });

  it("keeps the position when the stored duration cannot be trusted", () => {
    expect(resolveWatchResumeStart(120, 0)).toBe(120);
    expect(resolveWatchResumeStart(120, Number.NaN)).toBe(120);
    expect(resolveWatchResumeStart(120, undefined)).toBe(120);
  });

  it("exposes the end guard as seconds", () => {
    expect(WATCH_RESUME_END_GUARD_SEC).toBe(5);
  });
});

describe("getWatchResumeStart — stored playhead lookup", () => {
  it("returns the resolved position of a stored row", async () => {
    mockedGetWatchPositions.mockResolvedValue(
      new Map([["t1", { watchPosition: 120, watchDuration: 600 }]]),
    );

    await expect(getWatchResumeStart("t1")).resolves.toBe(120);
    expect(mockedGetWatchPositions).toHaveBeenCalledWith(["t1"]);
  });

  it("returns undefined when the file has no stored playhead", async () => {
    await expect(getWatchResumeStart("t1")).resolves.toBeUndefined();
    expect(mockedGetWatchPositions).toHaveBeenCalledWith(["t1"]);
  });

  it("returns undefined for an empty id without touching the store", async () => {
    await expect(getWatchResumeStart("")).resolves.toBeUndefined();
    expect(mockedGetWatchPositions).not.toHaveBeenCalled();
  });

  it("logs and returns undefined when the read rejects", async () => {
    mockedGetWatchPositions.mockRejectedValue(new TypeError("db gone"));

    await expect(getWatchResumeStart("t1")).resolves.toBeUndefined();
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "watchResume",
      message: "watch-resume-read-failed:TypeError",
    });
  });
});
