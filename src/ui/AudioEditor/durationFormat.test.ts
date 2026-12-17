import { describe, expect, it } from "vitest";
import { formatEpisodeDuration } from "./durationFormat";

describe("formatEpisodeDuration", () => {
  it("formats whole minutes and seconds as m:ss", () => {
    expect(formatEpisodeDuration(1)).toBe("0:01");
    expect(formatEpisodeDuration(60)).toBe("1:00");
    expect(formatEpisodeDuration(754)).toBe("12:34");
  });

  it("keeps one decimal digit when the fractional second is significant", () => {
    expect(formatEpisodeDuration(12.34)).toBe("0:12.3");
    expect(formatEpisodeDuration(59.9)).toBe("0:59.9");
    expect(formatEpisodeDuration(3599.5)).toBe("59:59.5");
  });

  it("switches to h:mm:ss at one hour and carries rounded tenths", () => {
    expect(formatEpisodeDuration(3600)).toBe("1:00:00");
    expect(formatEpisodeDuration(3661.2)).toBe("1:01:01.2");
    expect(formatEpisodeDuration(59.96)).toBe("1:00");
  });

  it("rejects invalid or non-positive durations instead of guessing", () => {
    expect(formatEpisodeDuration(0)).toBeNull();
    expect(formatEpisodeDuration(-5)).toBeNull();
    expect(formatEpisodeDuration(Number.NaN)).toBeNull();
    expect(formatEpisodeDuration(Number.POSITIVE_INFINITY)).toBeNull();
  });
});
