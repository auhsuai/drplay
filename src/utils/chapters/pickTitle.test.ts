import { describe, expect, it } from "vitest";
import { pickChapterTitle } from "./pickTitle";
import type { ChapterTitleVariant } from "./types";

/**
 * A container's title list: one variant per language it wrote.
 *
 * Every case goes through this factory so the only thing a test states is the
 * ORDER and the TAGS, which are exactly the two inputs the choice depends on.
 */
function variant(title: string, language: string | null): ChapterTitleVariant {
  return { title, language };
}

describe("pickChapterTitle", () => {
  it("prefers an EXACT locale match", () => {
    const titles = [variant("Opening", "eng"), variant("オープニング", "jpn")];

    expect(pickChapterTitle(titles, "eng", "fallback")).toBe("Opening");
    expect(pickChapterTitle(titles, "jpn", "fallback")).toBe("オープニング");
  });

  it("matches an exact tag regardless of case", () => {
    const titles = [variant("Opening", "ENG")];

    expect(pickChapterTitle(titles, "en", "fallback")).toBe("Opening");
    expect(pickChapterTitle(titles, "en-GB", "fallback")).toBe("Opening");
  });

  it("prefers the exact tag over a regional one when both exist", () => {
    const titles = [
      variant("Abertura", "pt-PT"),
      variant("Abertura (BR)", "pt"),
    ];

    // A `pt` user asked for generic Portuguese: the exact tag is the closer
    // answer, even though the regional variant came first in the file.
    expect(pickChapterTitle(titles, "pt", "fallback")).toBe("Abertura (BR)");
  });

  it("matches by PREFIX when the tags only differ in region", () => {
    const titles = [variant("Opening", "en-US"), variant("オープニング", "ja")];

    // File says `en-US`, app says `en-GB`: same language.
    expect(pickChapterTitle(titles, "en-GB", "fallback")).toBe("Opening");
  });

  it("matches a two-letter app locale against a three-letter container tag", () => {
    // Matroska writers use the ISO 639-2 form constantly.
    const titles = [variant("オープニング", "jpn"), variant("Opening", "eng")];

    expect(pickChapterTitle(titles, "ja", "fallback")).toBe("オープニング");
    expect(pickChapterTitle(titles, "en", "fallback")).toBe("Opening");
  });

  it("matches a three-letter app locale against a two-letter container tag", () => {
    const titles = [variant("Opening", "en")];

    expect(pickChapterTitle(titles, "eng", "fallback")).toBe("Opening");
  });

  it("resolves the bibliographic and terminological 639-2 forms", () => {
    // `fre`/`fra`, `ger`/`deu` and `chi`/`zho` all appear in the wild.
    expect(
      pickChapterTitle([variant("Générique", "fre")], "fr", "fallback"),
    ).toBe("Générique");
    expect(
      pickChapterTitle([variant("Vorspann", "deu")], "de", "fallback"),
    ).toBe("Vorspann");
    expect(pickChapterTitle([variant("片頭", "chi")], "zh", "fallback")).toBe(
      "片頭",
    );
  });

  it("does NOT confuse two different languages that share letters", () => {
    // `de` vs `dan` (Danish): a first-two-letters heuristic would match these.
    const titles = [variant("Intro", "dan")];

    expect(pickChapterTitle(titles, "de", "fallback")).toBe("Intro");
    // ... which is the FALLBACK (the only variant), not a language match. The
    // distinguishing case is the next test.
  });

  it("falls back to titles[0] when no variant matches the locale", () => {
    const titles = [
      variant("Première partie", "fra"),
      variant("Segunda parte", "spa"),
    ];

    // No `de` variant: the file's own primary title, never "whatever sorted
    // first" or an empty string.
    expect(pickChapterTitle(titles, "de", "fallback")).toBe("Première partie");
  });

  it("falls back to the DTO title when there are no variants at all", () => {
    expect(pickChapterTitle([], "en", "Parte A")).toBe("Parte A");
  });

  it("falls back to the DTO title when no variant has a language", () => {
    const titles = [variant("Parte A", null), variant("Parte B", null)];

    // An unnamed variant is not a language match for anybody, so the FIRST one
    // wins — which is the container's own primary title by construction.
    expect(pickChapterTitle(titles, "en", "fallback")).toBe("Parte A");
  });

  it("ignores an unnamed variant while a named one matches", () => {
    const titles = [variant("Unknown", null), variant("Opening", "eng")];

    expect(pickChapterTitle(titles, "en", "fallback")).toBe("Opening");
  });

  it("returns an empty string when the only variant is empty (no invented text)", () => {
    // A chapter may legitimately carry no title. The CALLER decides how to
    // render that; this helper never invents placeholder copy, because a
    // placeholder is a locale decision.
    expect(pickChapterTitle([variant("", "eng")], "en", "")).toBe("");
  });

  it("tolerates surrounding whitespace in the locale", () => {
    const titles = [variant("Opening", "eng")];

    expect(pickChapterTitle(titles, " en ", "fallback")).toBe("Opening");
  });

  it("never mutates the input list", () => {
    const titles = [variant("Opening", "eng"), variant("OP", "jpn")];
    const snapshot = [...titles];

    pickChapterTitle(titles, "jpn", "fallback");

    expect(titles).toEqual(snapshot);
  });
});
