import { describe, it, expect } from "vitest";
import { PLAYABLE_AUDIO_EXTENSIONS, hasAudioExtension } from "./audioQuery";
import { AUDIO_QUERY, FOLDER_AUDIO_QUERY, NON_PLAYABLE_EXTENSIONS } from "./audioQuery.testUtils";

describe("hasAudioExtension", () => {
  it("recognizes every playable extension case-insensitively", () => {
    for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
      expect(hasAudioExtension(`song${ext}`), ext).toBe(true);
    }
    expect(hasAudioExtension("song.MP3")).toBe(true);
    expect(hasAudioExtension("song.M4A")).toBe(true);
    expect(hasAudioExtension("song.WMA")).toBe(true);
    expect(hasAudioExtension("song.AIFF")).toBe(true);
    expect(hasAudioExtension("song.OGA")).toBe(true);
    expect(hasAudioExtension("song.M4B")).toBe(true);
    expect(hasAudioExtension("song.APE")).toBe(true);
    expect(hasAudioExtension("song.WV")).toBe(true);
    expect(hasAudioExtension("song.TAK")).toBe(true);
    expect(hasAudioExtension("song.DSF")).toBe(true);
    expect(hasAudioExtension("song.DFF")).toBe(true);
  });

  it("rejects every remaining non-playable audio extension (alac/shn/tta/mka/wvx/tak2)", () => {
    for (const ext of NON_PLAYABLE_EXTENSIONS) {
      expect(hasAudioExtension(`song${ext}`)).toBe(false);
    }
  });

  it("accepts both .aif and .aiff (prefix overlap is harmless: both are audio)", () => {
    expect(hasAudioExtension("t.aif")).toBe(true);
    expect(hasAudioExtension("t.AIF")).toBe(true);
    expect(hasAudioExtension("t.aiff")).toBe(true);
    expect(hasAudioExtension("t.AIFF")).toBe(true);
    // '.aiff' also ends with the '.aif' clause — expected, and still audio.
    expect(hasAudioExtension("t.aiff") && hasAudioExtension("t.aif")).toBe(
      true,
    );
    expect(PLAYABLE_AUDIO_EXTENSIONS).toContain(".aif");
    expect(PLAYABLE_AUDIO_EXTENSIONS).toContain(".aiff");
  });

  it("rejects non-audio names", () => {
    expect(hasAudioExtension("folder")).toBe(false);
    expect(hasAudioExtension("song.mp4")).toBe(false);
    expect(hasAudioExtension("song.txt")).toBe(false);
    expect(hasAudioExtension("")).toBe(false);
  });

  it("PLAYABLE_AUDIO_EXTENSIONS covers every ext used in the queries", () => {
    for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
      expect(AUDIO_QUERY).toContain(`name contains '${ext}'`);
    }
  });

  it("non-playable extensions never appear in any sync query", () => {
    for (const ext of NON_PLAYABLE_EXTENSIONS) {
      expect(AUDIO_QUERY).not.toContain(ext);
      expect(FOLDER_AUDIO_QUERY).not.toContain(ext);
    }
  });
});