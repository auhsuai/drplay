import { describe, expect, it } from "vitest";
import { ERROR_MESSAGE_KEYS, GENERIC_ERROR_KEY } from "./constants";
import {
  describeValue,
  errorMessageKey,
  isOneOf,
  parseProgress,
  parseStatus,
  parseWireError,
} from "./model";

describe("FallbackEngineSection model", () => {
  it("narrows allowed string values", () => {
    expect(isOneOf(["a", "b"] as const, "a")).toBe(true);
    expect(isOneOf(["a", "b"] as const, "c")).toBe(false);
    expect(isOneOf(["a", "b"] as const, 1)).toBe(false);
  });

  it("describes strings, errors and serializable values", () => {
    expect(describeValue("text")).toBe("text");
    expect(describeValue(new Error("boom"))).toBe("boom");
    expect(describeValue({ a: 1 })).toBe('{"a":1}');
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(typeof describeValue(circular)).toBe("string");
  });

  it("parses a coded wire error and falls back to unknown", () => {
    expect(parseWireError("network: connection reset")).toEqual({
      code: "network",
      raw: "network: connection reset",
    });
    expect(parseWireError("no separator")).toEqual({
      code: "unknown",
      raw: "no separator",
    });
    expect(parseWireError(": leading separator")).toEqual({
      code: "unknown",
      raw: ": leading separator",
    });
  });

  it("maps known error codes and falls back to generic", () => {
    expect(errorMessageKey("network")).toBe(ERROR_MESSAGE_KEYS.network);
    expect(errorMessageKey("brand_new")).toBe(GENERIC_ERROR_KEY);
  });

  it.each([
    [null, null],
    [{ stage: "nope", engine: "libmpv", pinnedVersion: "v" }, null],
    [{ stage: "installed", engine: "nope", pinnedVersion: "v" }, null],
    [{ stage: "installed", engine: "libmpv", pinnedVersion: 1 }, null],
  ])("rejects malformed status %o", (value, expected) => {
    expect(parseStatus(value)).toBe(expected);
  });

  it("parses a status with optional fields omitted or present", () => {
    expect(
      parseStatus({
        stage: "installed",
        engine: "legacy",
        pinnedVersion: "v1",
        version: "0.40",
        size: 10,
        reason: "ok",
        unavailableReason: "libmpvFailedNoSidecar",
      }),
    ).toEqual({
      stage: "installed",
      engine: "legacy",
      pinnedVersion: "v1",
      version: "0.40",
      size: 10,
      reason: "ok",
      unavailableReason: "libmpvFailedNoSidecar",
    });
    expect(
      parseStatus({
        stage: "notInstalled",
        engine: "unavailable",
        pinnedVersion: "v1",
      }),
    ).toEqual({
      stage: "notInstalled",
      engine: "unavailable",
      pinnedVersion: "v1",
    });
  });

  it("keeps null progress fields as null and rejects malformed progress", () => {
    expect(parseProgress({ stage: "downloading" })).toEqual({
      stage: "downloading",
      downloaded: null,
      total: null,
      percent: null,
    });
    expect(
      parseProgress({
        stage: "verifying",
        downloaded: 1,
        total: 2,
        percent: 50,
      }),
    ).toEqual({
      stage: "verifying",
      downloaded: 1,
      total: 2,
      percent: 50,
    });
    expect(parseProgress({ stage: "nope" })).toBeNull();
    expect(parseProgress(null)).toBeNull();
  });
});
