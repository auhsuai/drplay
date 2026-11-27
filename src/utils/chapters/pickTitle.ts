/**
 * Choosing WHICH of a chapter's title variants to show, for the language the app
 * is running in.
 *
 * WHY this is its own module with its own test: it is the one decision in the
 * chapter pipeline that is invisible when it goes wrong. A container that ships
 * `eng` + `jpn` titles renders perfectly either way — the bug is that a Spanish
 * user sees Japanese, or that an English user sees a translation the release
 * group only added for the French dub. Nothing crashes, no log fires, and the
 * only symptom is "the titles are in the wrong language sometimes", which is
 * exactly the class of regression a small pure function plus a table of cases
 * catches and an integration test does not.
 *
 * Pure: no i18next import, no clock, no I/O. The caller passes the locale, so
 * the folder scan (which runs in a worker with no i18next instance) and the
 * player use the same function.
 */

import type { ChapterTitleVariant } from "./types";

/**
 * Pick the best title variant for `locale`.
 *
 * Matching runs in three passes, and the first pass to find anything wins:
 *
 * 1. EXACT: the variant's tag equals the locale, case-insensitively (`pt` vs
 *    `pt`). Checked first so a file shipping both `pt` and `pt-PT` gives a
 *    `pt` user the generic title they asked for rather than a regional one.
 * 2. SAME LANGUAGE: the tags name the same language under BCP 47 or ISO 639-2
 *    rules — see `isSameLanguage`. This covers the three shapes containers
 *    actually write: `en` vs `en-US`, `pt-BR` vs `pt`, and `eng` vs `en`.
 * 3. FALLBACK: `titles[0]`, the first variant the file wrote, which is the
 *    container's own primary title (the Rust side documents the DTO's `title`
 *    field as exactly that). An unrecognised language tag must fall back to
 *    what the file says is primary, never to "whatever sorted first".
 *
 * `titles` being empty (a hand-made file with no display strings) falls back to
 * `fallbackTitle`, i.e. the DTO's own `title` field. That value can legitimately
 * be `""` (a chapter with no title at all), so an empty result is possible and
 * the CALLER decides how to render it — this helper never invents placeholder
 * text, because a placeholder is a locale decision and this module has no
 * business knowing the user's language.
 */
export function pickChapterTitle(
  titles: readonly ChapterTitleVariant[],
  locale: string,
  fallbackTitle: string,
): string {
  const wanted = locale.trim().toLowerCase();

  // Pass 1: exact tag.
  for (const variant of titles) {
    if (
      variant.language !== null &&
      variant.language.trim().toLowerCase() === wanted
    ) {
      return variant.title;
    }
  }

  // Pass 2: same language, written differently.
  for (const variant of titles) {
    if (variant.language === null) continue;
    if (isSameLanguage(variant.language, wanted)) return variant.title;
  }

  // Pass 3: the file's own primary title, then the DTO's title field.
  const first = titles[0];
  if (first !== undefined) return first.title;
  return fallbackTitle;
}

/**
 * Every language the chapter classifier has keyword tables for, mapped from its
 * ISO 639-2 code to its ISO 639-1 (two-letter) code.
 *
 * WHY a table instead of comparing the first two letters: that heuristic works
 * by luck for `eng`/`en` and `por`/`pt`, and fails exactly where the feature
 * matters most — Japanese is `jpn` against `ja`, Chinese is `chi`/`zho` against
 * `zh`. A wrong guess there means an English user gets Japanese titles, which is
 * the bug this helper exists to prevent. The list is the classifier's own
 * `ChapterLanguage` union, so a language without a keyword table has no entry
 * and simply falls back.
 *
 * Both 639-2 forms are listed where they differ: Matroska writers use the
 * B (bibliographic) form as often as the T (terminological) one — `fre` and
 * `fra` both appear in the wild, as do `ger`/`deu` and `chi`/`zho`.
 */
const ISO_639_2_TO_1: Readonly<Record<string, string>> = {
  eng: "en",
  jpn: "ja",
  chi: "zh",
  zho: "zh",
  kor: "ko",
  vie: "vi",
  spa: "es",
  por: "pt",
  fre: "fr",
  fra: "fr",
  ger: "de",
  deu: "de",
  ita: "it",
  rus: "ru",
  tur: "tr",
  ara: "ar",
  hin: "hi",
  pol: "pl",
  dut: "nl",
  nld: "nl",
  tha: "th",
  ind: "id",
};

/** A tag's language as a two-letter code, resolving the 639-2 form when known. */
function languageCode(tag: string): string {
  const primary = primarySubtag(tag);
  return ISO_639_2_TO_1[primary] ?? primary;
}

/**
 * Whether two language tags name the same language across the two code systems
 * containers actually use.
 *
 * - BCP 47 (`en`, `pt-BR`, `zh-Hans-CN`): compare the PRIMARY subtag, so script
 *   and region are ignored. Which region a user is in never changes which title
 *   they want; only the language does.
 * - ISO 639-2 (`eng`, `jpn`, `por`): Matroska files routinely write the
 *   three-letter form while the app speaks in two-letter tags, so both sides are
 *   resolved through `ISO_639_2_TO_1` before comparing.
 */
function isSameLanguage(left: string, right: string): boolean {
  const a = languageCode(left);
  const b = languageCode(right);
  return a !== "" && a === b;
}

/**
 * The language part of a BCP 47 tag, lowercased: `pt-BR` → `pt`, `EN` → `en`.
 * A tag with no subtag (`eng`) comes back unchanged — stripping it to two
 * letters would collapse every ISO 639-2 code into an ambiguous stem.
 */
function primarySubtag(tag: string): string {
  const lower = tag.trim().toLowerCase();
  const separator = lower.indexOf("-");
  return separator === -1 ? lower : lower.slice(0, separator);
}
