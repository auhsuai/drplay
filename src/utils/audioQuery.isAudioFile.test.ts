import { describe, it, expect } from "vitest";
import { hasAudioExtension, isAudioFile } from "./audioQuery";

describe("isAudioFile", () => {
  it("is extension-based only: playable extension wins regardless of mime", () => {
    expect(isAudioFile(undefined, "song.mp3")).toBe(true);
    expect(isAudioFile("application/octet-stream", "song.mp3")).toBe(true);
    expect(isAudioFile("audio/mpeg", "song.mp3")).toBe(true);
  });

  it("rejects audio mime without a playable extension (deliberate edge)", () => {
    expect(isAudioFile("audio/mpeg", "song")).toBe(false);
    expect(isAudioFile("audio/flac", "noext")).toBe(false);
  });

  it("rejects non-playable extensions even when the mime says audio", () => {
    expect(isAudioFile("audio/x-monkeys-audio", "song.shn")).toBe(false);
    expect(isAudioFile("audio/x-wavpack", "song.wvx")).toBe(false);
  });

  // .ape/.wv/.tak/.dsf/.dff: extension wins over the mime Drive reports,
  // exactly like every other libmpv container.
  it("accepts .ape/.wv/.tak/.dsf/.dff regardless of the mime Drive reports", () => {
    expect(isAudioFile("audio/x-ape", "song.ape")).toBe(true);
    expect(isAudioFile("audio/x-wavpack", "song.wv")).toBe(true);
    expect(isAudioFile("audio/x-tak", "song.tak")).toBe(true);
    expect(isAudioFile("audio/x-dsf", "song.dsf")).toBe(true);
    expect(isAudioFile("audio/x-dff", "song.dff")).toBe(true);
    expect(isAudioFile("application/octet-stream", "song.ape")).toBe(true);
    expect(isAudioFile(undefined, "song.dff")).toBe(true);
  });

  it("accepts .wma/.aiff regardless of the mime Drive reports", () => {
    expect(isAudioFile("audio/x-ms-wma", "song.wma")).toBe(true);
    expect(isAudioFile("audio/x-aiff", "song.aiff")).toBe(true);
    expect(isAudioFile(undefined, "song.wma")).toBe(true);
    expect(isAudioFile("application/octet-stream", "song.aiff")).toBe(true);
  });

  it("rejects non-audio names", () => {
    expect(isAudioFile("application/octet-stream", "song")).toBe(false);
    expect(isAudioFile(undefined, "folder")).toBe(false);
  });

  // The audio allowlist is NOT widened by the video phase: a video container
  // is a different media kind, and the audio helpers must keep saying so. This
  // is the pre-existing `song.mp4` assertion, restated here as the explicit
  // audio/video separation contract.
  it("a video container is NOT audio (the audio allowlist is not widened)", () => {
    expect(hasAudioExtension("movie.mp4")).toBe(false);
    expect(hasAudioExtension("movie.mkv")).toBe(false);
    expect(isAudioFile("video/mp4", "movie.mp4")).toBe(false);
    expect(isAudioFile("video/x-matroska", "movie.mkv")).toBe(false);
  });
});