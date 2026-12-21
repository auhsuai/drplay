import { describe, it, expect } from "vitest";
import { PLAYABLE_AUDIO_EXTENSIONS, getAudioQuery, getMediaQuery } from "./audioQuery";
import { NON_PLAYABLE_EXTENSIONS, VIDEO_EXTENSIONS } from "./audioQuery.testUtils";

describe("getMediaQuery (library union)", () => {
  it("contains every audio AND every video extension", () => {
    const q = getMediaQuery();
    for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
      expect(q).toContain(`name contains '${ext}'`);
    }
    for (const ext of VIDEO_EXTENSIONS) {
      expect(q).toContain(`name contains '${ext}'`);
    }
    expect(
      q.startsWith(
        "trashed=false and (mimeType='application/vnd.google-apps.folder' or (",
      ),
    ).toBe(true);
  });

  it("keeps the audio clause byte-identical to getAudioQuery (union only appends)", () => {
    const audio = getAudioQuery();
    const union = getMediaQuery();
    const audioNameClause = audio.slice(
      audio.indexOf("or (") + "or (".length,
      audio.length - 2,
    );
    expect(union).toContain(audioNameClause);
  });

  it("still excludes every non-playable audio extension", () => {
    const q = getMediaQuery();
    for (const ext of NON_PLAYABLE_EXTENSIONS) {
      expect(q).not.toContain(ext);
    }
  });

  it("stays mime-agnostic at the top level (mirrors getAudioQuery)", () => {
    expect(getMediaQuery()).not.toContain("mimeType contains 'audio/'");
    expect(getMediaQuery()).not.toContain("application/octet-stream");
  });
});