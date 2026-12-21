import { describe, it, expect } from "vitest";
import { PLAYABLE_AUDIO_EXTENSIONS, getAudioQuery, getMediaListChains, getVideoQuery } from "./audioQuery";
import { NON_PLAYABLE_EXTENSIONS, VIDEO_EXTENSIONS, FOLDER_CLAUSE, NON_FOLDER_CLAUSE, chainQuery, extConditionOf } from "./audioQuery.testUtils";

describe("getMediaListChains", () => {
  it("emits folders, audio, video in that order, each exactly once", () => {
    expect(getMediaListChains().map((chain) => chain.id)).toEqual([
      "folders",
      "audio",
      "video",
    ]);
  });

  it("lists folders alone, with no name clause", () => {
    expect(chainQuery("folders")).toBe(`trashed=false and ${FOLDER_CLAUSE}`);
    expect(chainQuery("folders")).not.toContain("name contains");
  });

  it("excludes the folder mime from the audio and video chains", () => {
    for (const id of ["audio", "video"] as const) {
      expect(chainQuery(id)).toContain(NON_FOLDER_CLAUSE);
      expect(chainQuery(id)).not.toContain(FOLDER_CLAUSE);
    }
  });

  it("keeps the audio chain byte-identical to getAudioQuery's extension clause", () => {
    expect(chainQuery("audio")).toBe(
      `trashed=false and ${NON_FOLDER_CLAUSE} and (${extConditionOf(getAudioQuery())})`,
    );
  });

  it("keeps the video chain byte-identical to getVideoQuery's extension clause", () => {
    expect(chainQuery("video")).toBe(
      `trashed=false and ${NON_FOLDER_CLAUSE} and (${extConditionOf(getVideoQuery())})`,
    );
  });

  it("routes every playable audio extension into the audio chain", () => {
    for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
      expect(chainQuery("audio"), ext).toContain(`name contains '${ext}'`);
    }
  });

  it("routes every playable video extension into the video chain", () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(chainQuery("video"), ext).toContain(`name contains '${ext}'`);
    }
  });

  it("never routes an audio name into the video chain (or the reverse)", () => {
    // `x.mp3` matches only the audio chain: the video chain carries no '.mp3'
    // clause at all. `x.mkv` is the mirror case.
    expect(chainQuery("video")).not.toContain("name contains '.mp3'");
    expect(chainQuery("audio")).not.toContain("name contains '.mkv'");
    for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
      expect(chainQuery("video"), ext).not.toContain(`name contains '${ext}'`);
    }
    for (const ext of VIDEO_EXTENSIONS) {
      expect(chainQuery("audio"), ext).not.toContain(`name contains '${ext}'`);
    }
  });

  it("keeps the '.tsx' exclusion inside the video chain", () => {
    expect(chainQuery("video")).toContain("not name contains '.tsx'");
  });

  it("still excludes every non-playable audio extension from the audio chain", () => {
    for (const ext of NON_PLAYABLE_EXTENSIONS) {
      expect(chainQuery("audio"), ext).not.toContain(ext);
    }
  });
});