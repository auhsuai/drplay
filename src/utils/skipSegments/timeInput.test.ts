import { describe, expect, it } from "vitest";
import { formatTimeInput, parseTimeInput } from "./timeInput";

describe("parseTimeInput", () => {
  it("parses bare seconds", () => {
    expect(parseTimeInput("83")).toBe(83);
  });

  it("parses fractional seconds", () => {
    expect(parseTimeInput("83.5")).toBe(83.5);
  });

  it("parses m:ss", () => {
    expect(parseTimeInput("1:23")).toBe(83);
  });

  it("parses m:ss.s", () => {
    expect(parseTimeInput("1:23.5")).toBe(83.5);
  });

  it("parses h:mm:ss", () => {
    expect(parseTimeInput("1:02:03")).toBe(3723);
  });

  it("parses h:mm:ss with a fraction", () => {
    expect(parseTimeInput("1:02:03.25")).toBe(3723.25);
  });

  it("trims surrounding whitespace", () => {
    expect(parseTimeInput("  1:23  ")).toBe(83);
  });

  it("rounds to millisecond precision", () => {
    expect(parseTimeInput("1:23.4567")).toBe(83.457);
  });

  it("allows a zero-padded group", () => {
    expect(parseTimeInput("01:02:03")).toBe(3723);
  });

  it("rejects an empty string", () => {
    expect(parseTimeInput("")).toBeNull();
    expect(parseTimeInput("   ")).toBeNull();
  });

  it("rejects negatives", () => {
    expect(parseTimeInput("-1")).toBeNull();
    expect(parseTimeInput("-1:23")).toBeNull();
  });

  it("rejects non-numeric junk", () => {
    expect(parseTimeInput("abc")).toBeNull();
    expect(parseTimeInput("1m23s")).toBeNull();
    expect(parseTimeInput("12abc")).toBeNull();
    expect(parseTimeInput("1.2.3")).toBeNull();
  });

  it("rejects a bare colon and empty groups", () => {
    expect(parseTimeInput(":")).toBeNull();
    expect(parseTimeInput("1::2")).toBeNull();
    expect(parseTimeInput(":23")).toBeNull();
    expect(parseTimeInput("1:")).toBeNull();
  });

  it("rejects more than three groups", () => {
    expect(parseTimeInput("1:2:3:4")).toBeNull();
  });

  it("rejects an out-of-range non-leading group", () => {
    expect(parseTimeInput("1:75")).toBeNull();
    expect(parseTimeInput("1:60:00")).toBeNull();
  });

  it("accepts 59 in a non-leading group", () => {
    expect(parseTimeInput("1:59")).toBe(119);
  });

  it("rejects a value past the known duration", () => {
    expect(parseTimeInput("2:00", 100)).toBeNull();
    expect(parseTimeInput("1:40", 100)).toBe(100);
  });

  it("tolerates sub-millisecond duration overshoot", () => {
    expect(parseTimeInput("100.0005", 100)).toBe(100.001);
  });

  it("ignores an unusable duration", () => {
    expect(parseTimeInput("2:00", Number.NaN)).toBe(120);
    expect(parseTimeInput("2:00", 0)).toBe(120);
    expect(parseTimeInput("2:00", -1)).toBe(120);
  });

  it("rejects a non-finite numeric result", () => {
    // Matches the digit pattern but overflows to Infinity.
    expect(parseTimeInput("9".repeat(400))).toBeNull();
  });

  it("rejects exponent notation as junk", () => {
    expect(parseTimeInput("1e3")).toBeNull();
  });
});

describe("formatTimeInput", () => {
  it("formats zero as 0:00", () => {
    expect(formatTimeInput(0)).toBe("0:00");
  });

  it("formats sub-minute values with a padded seconds field", () => {
    expect(formatTimeInput(5)).toBe("0:05");
    expect(formatTimeInput(59)).toBe("0:59");
  });

  it("formats m:ss", () => {
    expect(formatTimeInput(83)).toBe("1:23");
  });

  it("formats h:mm:ss", () => {
    expect(formatTimeInput(3723)).toBe("1:02:03");
  });

  it("pads the hour field's trailing parts but not the leading hour", () => {
    expect(formatTimeInput(36000)).toBe("10:00:00");
  });

  it("floors fractional seconds, consistent with the second-precision display", () => {
    expect(formatTimeInput(83.9)).toBe("1:23");
  });

  it("returns an empty string for unusable input", () => {
    expect(formatTimeInput(Number.NaN)).toBe("");
    expect(formatTimeInput(-1)).toBe("");
    expect(formatTimeInput(Number.POSITIVE_INFINITY)).toBe("");
  });

  it("round-trips through parseTimeInput", () => {
    const samples = [0, 5, 59, 60, 83, 599, 3599, 3600, 3723, 36000];
    for (const sample of samples) {
      expect(parseTimeInput(formatTimeInput(sample))).toBe(sample);
    }
  });
});
