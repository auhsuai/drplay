/**
 * Keyword tables for chapter-title classification, split out of `../classify`.
 *
 * Data only: every entry below is scored by the matcher in `../classify`, so a
 * table edit never has to touch scoring logic and vice versa.
 */

import type { ChapterKind } from "../types";
import { INTRO_KEYWORDS } from "./intro";
import { OUTRO_KEYWORDS } from "./outro";
import { PREVIEW_KEYWORDS } from "./preview";
import { RECAP_KEYWORDS } from "./recap";
import { SPONSOR_KEYWORDS } from "./sponsor";
import type { LanguageGroup } from "./types";

export type { ChapterLanguage, LanguageGroup } from "./types";

/** All table groups for one kind. One language per entry, alphabetised inside. */
const KEYWORDS: Readonly<Record<ChapterKind, readonly LanguageGroup[]>> = {
  intro: INTRO_KEYWORDS,
  outro: OUTRO_KEYWORDS,
  recap: RECAP_KEYWORDS,
  sponsor: SPONSOR_KEYWORDS,
  preview: PREVIEW_KEYWORDS,
};

export { KEYWORDS };
