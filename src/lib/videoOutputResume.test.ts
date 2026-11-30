import { describe, expect, it } from "vitest";
import {
  videoOutputResumeTarget,
  VIDEO_OUTPUT_RESUME_EDGE_SECS,
} from "./mpvAudio/derive";

/**
 * The video-output watchdog's retry reload must put the user back where they
 * were watching instead of at 0:00. The target is derived here (pure) so the
 * clamping rules are testable without driving the whole engine: `null` means
 * "no seek" (never a seek back to the top), a value means an absolute seek.
 */
describe("videoOutputResumeTarget", () => {
  it("keeps a live playhead as-is when the duration is still unknown", () => {
    expect(videoOutputResumeTarget(137.5, 0)).toBe(137.5);
  });

  it("returns null at the stream start (no seek, never a seek 0)", () => {
    expect(videoOutputResumeTarget(0, 300)).toBeNull();
    expect(videoOutputResumeTarget(0, 0)).toBeNull();
  });

  it("returns null for a non-finite playhead", () => {
    expect(videoOutputResumeTarget(Number.NaN, 300)).toBeNull();
    expect(videoOutputResumeTarget(Number.POSITIVE_INFINITY, 300)).toBeNull();
  });

  it("clamps a target inside the duration by the EOF edge margin", () => {
    expect(VIDEO_OUTPUT_RESUME_EDGE_SECS).toBe(0.5);
    expect(videoOutputResumeTarget(99.9, 100)).toBe(99.5);
    expect(videoOutputResumeTarget(100, 100)).toBe(99.5);
    expect(videoOutputResumeTarget(5000, 100)).toBe(99.5);
  });

  it("leaves a target that is already inside the window alone", () => {
    expect(videoOutputResumeTarget(42, 100)).toBe(42);
    expect(videoOutputResumeTarget(99.5, 100)).toBe(99.5);
  });

  it("returns null when the duration leaves no room for a resume", () => {
    expect(videoOutputResumeTarget(0.2, 0.3)).toBeNull();
  });
});
