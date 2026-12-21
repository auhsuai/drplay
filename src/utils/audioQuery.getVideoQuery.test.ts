import { describe, it, expect } from "vitest";
import { getVideoQuery } from "./audioQuery";

describe("getVideoQuery", () => {
  it("matches the verified video containers, mime-agnostic like getAudioQuery", () => {
    const q = getVideoQuery();
    expect(q).toBe(
      "trashed=false and (mimeType='application/vnd.google-apps.folder' or (name contains '.mkv' or name contains '.mp4' or (name contains '.webm' and not name contains '.webmanifest') or name contains '.m4v' or (name contains '.mov' and not name contains '.movie') or (name contains '.avi' and not name contains '.avif') or name contains '.wmv' or name contains '.flv' or (name contains '.mpeg' and not name contains '.mpeg4') or (name contains '.mpg' and not name contains '.mpga') or name contains '.ogv' or (name contains '.3gp' and not name contains '.3gpp' and not name contains '.3g2') or (name contains '.vob' and not name contains '.vobs') or name contains '.asf' or (name contains '.ts' and not name contains '.tsx' and not name contains '.d.ts' and not name contains '.ts.map' and not name contains '.tsv')))",
    );
    expect(q).not.toContain("mimeType contains 'video/'");
  });
});