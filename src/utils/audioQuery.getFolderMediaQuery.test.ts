import { describe, it, expect } from "vitest";
import { getFolderAudioQuery, getFolderMediaQuery } from "./audioQuery";
import { NON_PLAYABLE_EXTENSIONS } from "./audioQuery.testUtils";

describe("getFolderMediaQuery (folder union)", () => {
  it("matches the frozen union contract: audio clauses verbatim, then the video clauses", () => {
    expect(getFolderMediaQuery("abc123")).toBe(
      "'abc123' in parents and trashed=false and (mimeType='application/vnd.google-apps.folder' or (name contains '.mp3' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.flac' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.wav' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.ogg' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.m4a' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.aac' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.opus' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.wma' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.aif' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.aiff' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.oga' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.m4b' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.ape' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.wv' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.tak' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.dsf' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.dff' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.mkv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mp4' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.webm' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.m4v' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mov' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.avi' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.wmv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.flv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mpeg' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.mpg' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.ogv' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.3gp' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.vob' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.asf' and (mimeType contains 'video/' or mimeType='application/octet-stream')) or (name contains '.ts' and (mimeType contains 'video/' or mimeType='application/octet-stream')))",
    );
  });

  it("keeps the whole audio query as a prefix (union only appends the video clauses)", () => {
    const audio = getFolderAudioQuery("abc123");
    const union = getFolderMediaQuery("abc123");
    // getFolderAudioQuery closes with "))"; the union replaces the final ")".
    expect(union.startsWith(audio.slice(0, -1))).toBe(true);
  });

  it("still excludes every non-playable audio extension", () => {
    const q = getFolderMediaQuery("abc123");
    for (const ext of NON_PLAYABLE_EXTENSIONS) {
      expect(q).not.toContain(ext);
    }
  });
});