import { describe, expect, it } from "vitest";
import {
  chapterReadOutcome,
  isChapterReadStale,
  toChapterReadTrack,
} from "./chapterReadModel";

describe("usePlayerSkipSegments chapterReadModel", () => {
  it.each([
    ["none", "settled"],
    ["retryable", "retry"],
    ["skipped", "retry"],
  ] as const)("maps reader status %s to %s", (status, expected) => {
    expect(chapterReadOutcome(status)).toBe(expected);
  });

  it.each([
    [
      { cancelled: false, currentTrackId: "t1", loadedTrackId: "t1", trackId: "t1" },
      false,
    ],
    [
      { cancelled: true, currentTrackId: "t1", loadedTrackId: "t1", trackId: "t1" },
      true,
    ],
    [
      { cancelled: false, currentTrackId: "t2", loadedTrackId: "t1", trackId: "t1" },
      true,
    ],
    [
      { cancelled: false, currentTrackId: "t1", loadedTrackId: "t2", trackId: "t1" },
      true,
    ],
    [
      { cancelled: false, currentTrackId: undefined, loadedTrackId: "t1", trackId: "t1" },
      true,
    ],
  ])("detects stale chapter reads %o", (args, expected) => {
    expect(isChapterReadStale(args)).toBe(expected);
  });

  it("copies only the identity and version fields of a track", () => {
    const track = toChapterReadTrack({
      id: "t1",
      title: "Episode",
      originalName: "ep.mp3",
      size: 123,
      modifiedTime: "2024-01-01T00:00:00.000Z",
      // Extra fields are dropped by the narrowing copy.
      streamUrl: "/drive-stream/t1",
    } as {
      id: string;
      title: string;
      originalName: string;
      size: number;
      modifiedTime: string;
    });
    expect(track).toEqual({
      id: "t1",
      title: "Episode",
      originalName: "ep.mp3",
      size: 123,
      modifiedTime: "2024-01-01T00:00:00.000Z",
    });
    expect(track).not.toHaveProperty("streamUrl");
  });
});
