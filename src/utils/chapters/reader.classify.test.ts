import { describe, expect, it } from "vitest";
import type { ChapterDto } from "./types";
import {
  classifyChapterDtos,
  containerHintForTrack,
  containerHintFromName,
  isFileVerdict,
} from "./reader";
import { dto } from "./reader.testUtils";

describe("classifyChapterDtos", () => {
  it("classifies each chapter against the chosen display title", () => {
    const chapters = classifyChapterDtos(
      [
        dto({
          title: "Opening",
          titles: [{ title: "Opening", language: "eng" }],
        }),
      ],
      "en",
    );

    // The title is main-content-adjacent in this fixture, so the assertion is on
    // the shape rather than the verdict: the verdict itself is `classify`'s
    // suite.
    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.title).toBe("Opening");
    expect(chapters[0]).toHaveProperty("kind");
    expect(chapters[0]).toHaveProperty("score");
    expect(chapters[0]).toHaveProperty("reason");
  });

  it("picks the locale variant BEFORE classifying", () => {
    // The Japanese title says "preview"; the English one says "Parte A". A
    // classifier fed the wrong variant would paint main content.
    const chapters = classifyChapterDtos(
      [
        dto({
          title: "Parte A",
          start: 100,
          end: 700,
          titles: [
            { title: "予告", language: "jpn" },
            { title: "Parte A", language: "eng" },
          ],
        }),
      ],
      "en",
    );

    expect(chapters[0]?.title).toBe("Parte A");
    expect(chapters[0]?.kind).toBeNull();
  });

  it("preserves container order", () => {
    const chapters = classifyChapterDtos(
      [
        dto({ title: "A", start: 0, end: 10 }),
        dto({ title: "B", start: 10, end: 20 }),
        dto({ title: "C", start: 20, end: 30 }),
      ],
      "en",
    );

    expect(chapters.map((chapter) => chapter.title)).toEqual(["A", "B", "C"]);
  });

  it("drops nothing: a main-content chapter stays in the list for the tooltip", () => {
    const chapters = classifyChapterDtos(
      [
        dto({
          title: "Parte A",
          titles: [{ title: "Parte A", language: "vi" }],
        }),
      ],
      "vi",
    );

    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.kind).toBeNull();
  });

  it("tolerates a payload without a titles array", () => {
    const withoutTitles = {
      title: "Intro",
      start: 0,
      end: 10,
      duration: 100,
    } as unknown as ChapterDto;

    const chapters = classifyChapterDtos([withoutTitles], "en");

    expect(chapters[0]?.title).toBe("Intro");
  });
});

describe("containerHintFromName", () => {
  it("lowercases the extension", () => {
    expect(containerHintFromName("Movie.MKV", undefined)).toBe("mkv");
  });

  it("prefers originalName over title", () => {
    expect(containerHintFromName("Episode.mp4", "Episode.mkv")).toBe("mp4");
  });

  it("falls back to the title when there is no originalName", () => {
    expect(containerHintFromName(undefined, "Episode.mkv")).toBe("mkv");
  });

  it("returns undefined for a name with no extension", () => {
    expect(containerHintFromName("Episode", undefined)).toBeUndefined();
    expect(containerHintFromName(undefined, undefined)).toBeUndefined();
  });

  it("does not read a dotfile as an extension", () => {
    expect(containerHintFromName(".mkv", undefined)).toBeUndefined();
  });

  it("returns undefined for a trailing dot", () => {
    expect(containerHintFromName("Episode.", undefined)).toBeUndefined();
  });

  it("reads the LAST dot (a dotted name keeps its real extension)", () => {
    expect(containerHintFromName("S01E01.1080p.mkv", undefined)).toBe("mkv");
  });

  it("is exposed for a Track object through containerHintForTrack", () => {
    expect(
      containerHintForTrack({ originalName: "Clip.MP4", title: "Clip" }),
    ).toBe("mp4");
    expect(containerHintForTrack({ title: "Clip" })).toBeUndefined();
  });
});

describe("isFileVerdict", () => {
  it("treats a verdict about the FILE as cacheable", () => {
    for (const code of [
      "no_chapters",
      "unsupported_container",
      "not_matroska",
      "not_mp4",
      "missing_element",
      "malformed",
      "oversized_value",
      "mp4_quicktime_chapters",
    ]) {
      expect(isFileVerdict(code)).toBe(true);
    }
  });

  it("treats a transient failure as retryable", () => {
    for (const code of [
      "unauthorized",
      "http_status",
      "network",
      "timeout",
      "short_read",
    ]) {
      expect(isFileVerdict(code)).toBe(false);
    }
  });

  it("retries an unknown slug rather than caching it as 'no chapters'", () => {
    // A slug from a newer Rust build must not hide real chapters forever.
    expect(isFileVerdict("something_new")).toBe(false);
  });
});
