import { describe, it, expect } from "vitest";
import { PLAYABLE_AUDIO_EXTENSIONS, getAudioQuery, getMediaQuery, hasAudioExtension, isAudioFile } from "./audioQuery";
import { classifyMediaKind, isPlayableMediaFile } from "./mediaKind";

describe("enabled audio containers", () => {
  for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
    it(`discovers and classifies ${ext} as audio`, () => {
      expect(hasAudioExtension(`Song${ext}`)).toBe(true);
      expect(hasAudioExtension(`Song${ext.toUpperCase()}`)).toBe(true);
      expect(isAudioFile(undefined, `Song${ext}`)).toBe(true);
      expect(classifyMediaKind(`Song${ext}`)).toBe("audio");
      expect(classifyMediaKind(`Song${ext.toUpperCase()}`)).toBe("audio");
      expect(isPlayableMediaFile(`Song${ext}`)).toBe(true);
      expect(isPlayableMediaFile(`Song${ext.toUpperCase()}`)).toBe(true);
      expect(getAudioQuery()).toContain(`name contains '${ext}'`);
      expect(getMediaQuery()).toContain(`name contains '${ext}'`);
    });
  }
});