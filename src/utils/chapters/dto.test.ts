import { describe, expect, it } from "vitest";
import {
  filterChapterDtos,
  isChapterDto,
  isChapterTitleVariant,
  usableTitleVariants,
} from "./dto";
import type { ChapterDto } from "./types";

/**
 * This module is the ONE place the untrusted chapter payload is checked, so its
 * tests are about the two failure modes that would otherwise reach the rail:
 * a `NaN` timestamp (an unpaintable band) and an absent `titles` list (a throw
 * inside the mapper, which the read path deliberately cannot afford).
 */

function dto(overrides: Partial<ChapterDto> = {}): ChapterDto {
  return {
    title: "Intro",
    start: 0,
    end: 90,
    duration: 1400,
    titles: [{ title: "Intro", language: "eng" }],
    ...overrides,
  };
}

describe("isChapterDto", () => {
  it("accepts a well-formed chapter", () => {
    expect(isChapterDto(dto())).toBe(true);
  });

  it("accepts a chapter whose start and end coincide (length unknown)", () => {
    // The Rust side documents `end === start` as "length unknown", not zero.
    expect(isChapterDto(dto({ start: 100, end: 100 }))).toBe(true);
  });

  it("rejects a non-finite timestamp", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isChapterDto(dto({ start: bad }))).toBe(false);
      expect(isChapterDto(dto({ end: bad }))).toBe(false);
      expect(isChapterDto(dto({ duration: bad }))).toBe(false);
    }
  });

  it("rejects a missing or non-string title", () => {
    expect(isChapterDto({ ...dto(), title: 42 })).toBe(false);
    expect(isChapterDto({ ...dto(), title: undefined })).toBe(false);
  });

  it("rejects an absent titles field (the mapper must not throw)", () => {
    const withoutTitles: Record<string, unknown> = { ...dto() };
    delete withoutTitles["titles"];
    expect(isChapterDto(withoutTitles)).toBe(false);
  });

  it("rejects a non-array titles field", () => {
    expect(isChapterDto({ ...dto(), titles: "Intro" })).toBe(false);
  });

  it("rejects null and primitives", () => {
    for (const bad of [null, undefined, 3, "x", true]) {
      expect(isChapterDto(bad)).toBe(false);
    }
  });
});

describe("isChapterTitleVariant", () => {
  it("accepts a named and an unnamed variant", () => {
    expect(isChapterTitleVariant({ title: "OP", language: "jpn" })).toBe(true);
    expect(isChapterTitleVariant({ title: "OP", language: null })).toBe(true);
  });

  it("rejects a non-string language", () => {
    expect(isChapterTitleVariant({ title: "OP", language: 3 })).toBe(false);
  });

  it("rejects a missing language field (null is the explicit form)", () => {
    expect(isChapterTitleVariant({ title: "OP" })).toBe(false);
  });
});

describe("filterChapterDtos", () => {
  it("keeps the usable entries in their original order", () => {
    const dtos = filterChapterDtos([
      dto({ title: "A" }),
      { title: "broken", start: Number.NaN, end: 1, duration: 1, titles: [] },
      dto({ title: "B" }),
    ]);

    expect(dtos.map((item) => item.title)).toEqual(["A", "B"]);
  });

  it("returns an empty list for an all-broken payload", () => {
    expect(filterChapterDtos([null, 1, "x"])).toEqual([]);
  });
});

describe("usableTitleVariants", () => {
  it("drops one malformed variant but keeps the good ones", () => {
    const variants = usableTitleVariants({
      ...dto(),
      titles: [
        { title: "Opening", language: "eng" },
        { title: "broken", language: 7 } as never,
        { title: "オープニング", language: "jpn" },
      ],
    });

    // Losing the whole chapter over one bad variant would lose a usable title.
    expect(variants.map((variant) => variant.title)).toEqual([
      "Opening",
      "オープニング",
    ]);
  });

  it("returns an empty list for an absent field (the caller falls back to title)", () => {
    const withoutTitles: Record<string, unknown> = { ...dto() };
    delete withoutTitles["titles"];

    expect(usableTitleVariants(withoutTitles as unknown as ChapterDto)).toEqual(
      [],
    );
  });

  it("returns an empty list for a non-array field", () => {
    expect(
      usableTitleVariants({ ...dto(), titles: "OP" } as unknown as ChapterDto),
    ).toEqual([]);
  });
});
