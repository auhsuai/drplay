// Which icon an upload row shows (P8). The choice is by MIME type, so it also
// covers files the OS typed for us without a usable extension.
import { describe, expect, it } from "vitest";

import { iconForMime } from "./uploadFileIcon";

describe("iconForMime", () => {
  it("gives an audio file the music icon", () => {
    expect(iconForMime("audio/mpeg")).toBe("music");
    expect(iconForMime("audio/flac")).toBe("music");
  });

  it("gives a video file the film icon", () => {
    expect(iconForMime("video/mp4")).toBe("film");
    expect(iconForMime("video/quicktime")).toBe("film");
  });

  it("falls back to the plain file icon", () => {
    expect(iconForMime("application/pdf")).toBe("file");
    expect(iconForMime("image/png")).toBe("file");
    expect(iconForMime("")).toBe("file");
  });

  it("ignores case and MIME parameters", () => {
    // Browsers and Drive differ here: `AUDIO/MP3; charset=binary` is still audio.
    expect(iconForMime("AUDIO/MP3; charset=binary")).toBe("music");
    expect(iconForMime(" Video/MP4 ; codecs=avc1")).toBe("film");
  });
});
