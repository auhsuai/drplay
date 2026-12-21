import type { ChapterDto } from "./types";

/**
 * One chapter as the Rust command serialises it.
 *
 * `titles` deliberately FOLLOWS the `title` override: every consumer picks the
 * display title out of `titles`, so a factory that let the two disagree would
 * make each test assert against a value the code under test never sees.
 */
export function dto(overrides: Partial<ChapterDto> = {}): ChapterDto {
  const title = overrides.title ?? "Intro";
  return {
    title,
    start: 0,
    end: 90,
    duration: 1400,
    titles: overrides.titles ?? [{ title, language: "eng" }],
    ...overrides,
  };
}
