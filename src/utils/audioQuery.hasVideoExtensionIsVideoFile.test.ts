import { describe, it, expect } from "vitest";
import { PLAYABLE_AUDIO_EXTENSIONS, getMediaQuery, getFolderMediaQuery, getFolderVideoQuery, getVideoQuery, hasVideoExtension, isVideoFile } from "./audioQuery";
import { classifyMediaKind, isPlayableMediaFile } from "./mediaKind";
import { NOT_ENABLED_VIDEO_EXTENSIONS } from "./audioQuery.testUtils";

describe("hasVideoExtension / isVideoFile", () => {
  it("is extension-based only, case-insensitively", () => {
    expect(hasVideoExtension("movie.mkv")).toBe(true);
    expect(hasVideoExtension("movie.MKV")).toBe(true);
    expect(hasVideoExtension("movie.mp4")).toBe(true);
    expect(hasVideoExtension("movie.MP4")).toBe(true);
    expect(isVideoFile(undefined, "movie.mp4")).toBe(true);
    expect(isVideoFile("video/mp4", "movie.mp4")).toBe(true);
    expect(isVideoFile("application/octet-stream", "movie.mkv")).toBe(true);
  });

  it("rejects audio containers (a file is one kind, never both)", () => {
    for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
      expect(hasVideoExtension(`song${ext}`)).toBe(false);
      expect(isVideoFile("audio/mpeg", `song${ext}`)).toBe(false);
    }
  });

  it("rejects a video mime without a playable extension (deliberate edge)", () => {
    expect(isVideoFile("video/mp4", "movie")).toBe(false);
    expect(hasVideoExtension("movie")).toBe(false);
  });

  it("accepts no other video container in this phase", () => {
    for (const ext of NOT_ENABLED_VIDEO_EXTENSIONS) {
      expect(hasVideoExtension(`movie${ext}`)).toBe(false);
      expect(getVideoQuery()).not.toContain(ext);
      expect(getFolderVideoQuery("abc123")).not.toContain(ext);
      expect(getMediaQuery()).not.toContain(ext);
      expect(getFolderMediaQuery("abc123")).not.toContain(ext);
    }
  });

  // '.3g2' is not enabled, but it DOES occur in the video query — as one of
  // the '.3gp' exclusions. Enabling it would require removing that exclusion,
  // so pin both halves: the suffix is not video, and its only appearance is
  // the exclusion clause.
  it("keeps '.3g2' excluded-and-disabled rather than silently enabled", () => {
    expect(hasVideoExtension("clip.3g2")).toBe(false);
    expect(classifyMediaKind("clip.3g2")).toBe("audio");
    expect(isPlayableMediaFile("clip.3g2")).toBe(false);
    expect(getVideoQuery()).toContain("not name contains '.3g2'");
    expect(getVideoQuery()).not.toContain("name contains '.3g2' or");
  });
});