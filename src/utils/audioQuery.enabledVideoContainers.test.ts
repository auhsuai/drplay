import { describe, it, expect } from "vitest";
import { DRIVE_SUBSTRING_FALSE_POSITIVES, buildNameOnlyClause, getMediaQuery, getVideoQuery, hasAudioExtension, hasVideoExtension, isVideoFile, isVideoNameNoise } from "./audioQuery";
import { classifyMediaKind, isPlayableMediaFile } from "./mediaKind";
import { VIDEO_EXTENSIONS } from "./audioQuery.testUtils";

describe("enabled video containers", () => {
  for (const ext of VIDEO_EXTENSIONS) {
    it(`discovers and classifies ${ext} as video`, () => {
      expect(hasVideoExtension(`Movie${ext}`)).toBe(true);
      expect(hasVideoExtension(`Movie${ext.toUpperCase()}`)).toBe(true);
      expect(classifyMediaKind(`Movie${ext}`)).toBe("video");
      expect(classifyMediaKind(`Movie${ext.toUpperCase()}`)).toBe("video");
      expect(isPlayableMediaFile(`Movie${ext}`)).toBe(true);
      expect(isPlayableMediaFile(`Movie${ext.toUpperCase()}`)).toBe(true);
      expect(getVideoQuery()).toContain(`name contains '${ext}'`);
      expect(getMediaQuery()).toContain(`name contains '${ext}'`);
      expect(isVideoFile(undefined, `Movie${ext}`)).toBe(true);
    });
  }

  it("keeps the '.ts' exclusions inside its own clause", () => {
    const exclusions = DRIVE_SUBSTRING_FALSE_POSITIVES[".ts"] ?? [];
    expect(exclusions).toEqual([".tsx", ".d.ts", ".ts.map", ".tsv"]);
    // The whole clause, exclusions included, must be emitted verbatim.
    const clause = buildNameOnlyClause(".ts", DRIVE_SUBSTRING_FALSE_POSITIVES);
    expect(clause.startsWith("(name contains '.ts'")).toBe(true);
    for (const excluded of exclusions) {
      expect(clause).toContain(`and not name contains '${excluded}'`);
    }
    expect(getVideoQuery()).toContain(clause);
    expect(getMediaQuery()).toContain(clause);
    // The extension itself must never be excluded: a real clip.ts still matches.
    expect(clause).not.toMatch(/not name contains '\.ts'\)/);
  });

  // '.ts' is the one enabled container whose suffix is ALSO the suffix of real
  // source files (`index.d.ts` genuinely ends with '.ts'), so the allowlist
  // alone cannot separate them. The query exclusions narrow Drive's substring
  // match and `isPlayableMediaFile` (the ingest gate) vetoes the rest.
  it("plays a real .ts while rejecting the .ts source-file look-alikes", () => {
    expect(hasVideoExtension("clip.ts")).toBe(true);
    expect(hasVideoExtension("clip.TS")).toBe(true);
    expect(classifyMediaKind("clip.ts")).toBe("video");
    expect(isPlayableMediaFile("clip.ts")).toBe(true);
    expect(isPlayableMediaFile("clip.TS")).toBe(true);

    expect(isPlayableMediaFile("index.d.ts")).toBe(false);
    expect(isPlayableMediaFile("App.tsx")).toBe(false);
    expect(isPlayableMediaFile("bundle.ts.map")).toBe(false);
    expect(isPlayableMediaFile("data.tsv")).toBe(false);
    // '.tsx'/'.ts.map' do not end with '.ts' at all; '.d.ts' does, which is
    // exactly why the runtime veto — not the suffix test — has to catch it.
    expect(hasVideoExtension("App.tsx")).toBe(false);
    expect(hasVideoExtension("bundle.ts.map")).toBe(false);
    expect(hasVideoExtension("index.d.ts")).toBe(true);
    expect(isVideoNameNoise("index.d.ts")).toBe(true);
  });

  // '.ogv' (video/ogg) and '.ogg' (audio/ogg) are distinct suffixes in BOTH
  // directions — the one asymmetry the audit called clean. Now that '.ogv' is
  // enabled, lock the pair: enabling the video container must not swallow the
  // audio one, and the audio container must not classify as video.
  it("separates the '.ogv' video container from the '.ogg' audio container", () => {
    expect(hasVideoExtension("movie.ogv")).toBe(true);
    expect(hasVideoExtension("movie.OGV")).toBe(true);
    expect(classifyMediaKind("movie.ogv")).toBe("video");
    expect(isPlayableMediaFile("movie.ogv")).toBe(true);

    expect(hasVideoExtension("song.ogg")).toBe(false);
    expect(classifyMediaKind("song.ogg")).toBe("audio");
    expect(isPlayableMediaFile("song.ogg")).toBe(true);
    expect(hasAudioExtension("song.ogg")).toBe(true);

    // No cross-matching in the discovery clause either: '.ogg' is an audio
    // clause, not a video one, and '.ogv' is never excluded.
    expect(getVideoQuery()).not.toContain("name contains '.ogg'");
    expect(buildNameOnlyClause(".ogv", DRIVE_SUBSTRING_FALSE_POSITIVES)).toBe(
      "name contains '.ogv'",
    );
  });
});