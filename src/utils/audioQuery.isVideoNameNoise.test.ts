import { describe, it, expect } from "vitest";
import { isVideoNameNoise } from "./audioQuery";

describe("isVideoNameNoise", () => {
  it("rejects the Drive-substring false positives, case-insensitively", () => {
    expect(isVideoNameNoise("photo.avif")).toBe(true);
    expect(isVideoNameNoise("photo.AVIF")).toBe(true);
    expect(isVideoNameNoise("App.tsx")).toBe(true);
    expect(isVideoNameNoise("index.d.ts")).toBe(true);
    expect(isVideoNameNoise("bundle.ts.map")).toBe(true);
    expect(isVideoNameNoise("data.tsv")).toBe(true);
    expect(isVideoNameNoise("rec.3gpp")).toBe(true);
    expect(isVideoNameNoise("rec.3g2")).toBe(true);
    expect(isVideoNameNoise("render.mpeg4")).toBe(true);
    expect(isVideoNameNoise("Holiday.movie")).toBe(true);
    expect(isVideoNameNoise("holiday.MOVIE")).toBe(true);
    expect(isVideoNameNoise("VIDEO_TS.vobs")).toBe(true);
    expect(isVideoNameNoise("site.webmanifest")).toBe(true);
    expect(isVideoNameNoise("SITE.WEBMANIFEST")).toBe(true);
  });

  it("keeps real playable names — including a legitimate .ts sample", () => {
    for (const name of [
      "movie.mkv",
      "movie.MKV",
      "movie.mp4",
      "clip.ts",
      "clip.TS",
      "documentary.about.movies.mkv",
      "song.mp3",
      "notes.txt",
      "",
    ]) {
      expect(isVideoNameNoise(name), name).toBe(false);
    }
  });
});