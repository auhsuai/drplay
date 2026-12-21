import { describe, it, expect } from "vitest";
import type { Track } from "../../types";
import { expandTelegramSelectionToPlan } from ".";

describe("expandTelegramSelectionToPlan", () => {
  const track = (id: string, extra: Partial<Track> = {}): Track => ({
    id,
    title: "Title",
    artist: "",
    streamUrl: "",
    ...extra,
  });

  it("maps Telegram items, de-duplicates names, and reports unresolved items", () => {
    const plan = expandTelegramSelectionToPlan([
      {
        id: "123:1",
        title: "Loose title",
        isFolder: false,
        size: 10,
        trackInfo: track("123:1", { originalName: "Song.mp3", size: 20 }),
      },
      {
        id: "123:2",
        title: "Song.mp3",
        isFolder: false,
        trackInfo: track("123:2", { originalName: "  " }),
      },
      { id: "-1001:3", title: "Missing", isFolder: false },
      { id: "drive-file", title: "Not telegram", isFolder: false },
    ]);

    expect(plan.files).toEqual([
      {
        rootSegments: [],
        file: {
          id: "123:1",
          name: "Song.mp3",
          mimeType: "audio/mpeg",
          size: 10,
          relativeDir: [],
          telegram: { peerId: "123", messageId: 1 },
          destName: "Song.mp3",
          destRelativePath: ["Song.mp3"],
        },
      },
      {
        rootSegments: [],
        file: {
          id: "123:2",
          name: "Song.mp3",
          mimeType: "audio/mpeg",
          size: undefined,
          relativeDir: [],
          telegram: { peerId: "123", messageId: 2 },
          destName: "Song (1).mp3",
          destRelativePath: ["Song (1).mp3"],
        },
      },
    ]);
    expect(plan.unavailable).toEqual([
      { name: "Missing", kind: "not_found" },
    ]);
    expect(plan.skipped).toEqual([]);
    expect(plan.roots).toEqual([]);
    expect(plan.truncated).toBe(false);
    expect(plan.totalFiles).toBe(2);
    expect(plan.totalBytes).toBe(10);
  });
});