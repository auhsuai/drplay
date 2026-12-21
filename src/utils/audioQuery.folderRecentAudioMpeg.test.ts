import { describe, it, expect } from "vitest";
import { PLAYABLE_AUDIO_EXTENSIONS, getAudioQuery, getFolderAudioQuery } from "./audioQuery";
import { NON_PLAYABLE_EXTENSIONS } from "./audioQuery.testUtils";

describe("folder/recent query keeps audio/mpeg coverage (regression v2)", () => {
  // A Drive upload via the web UI or app stores .mp3 as audio/mpeg, not
  // application/octet-stream. v1 dropped the `mimeType contains 'audio/'`
  // clause and these files silently stopped matching folder/recent queries.
  // Each per-extension clause must now be: name contains '.ext' AND
  // (mimeType contains 'audio/' OR mimeType='application/octet-stream').
  for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
    const expectedClause = `name contains '${ext}' and (mimeType contains 'audio/' or mimeType='application/octet-stream')`;

    it(`folder query matches ${ext} files stored as audio/mpeg`, () => {
      expect(getFolderAudioQuery("abc123")).toContain(expectedClause);
    });
  }

  it("non-playable extensions never appear in the folder query", () => {
    const folderQuery = getFolderAudioQuery("abc123");
    for (const ext of NON_PLAYABLE_EXTENSIONS) {
      expect(folderQuery).not.toContain(ext);
    }
  });

  it("top-level getAudioQuery stays mime-agnostic (name-only, as in v1)", () => {
    expect(getAudioQuery()).not.toContain("mimeType contains 'audio/'");
    expect(getAudioQuery()).not.toContain("application/octet-stream");
  });
});