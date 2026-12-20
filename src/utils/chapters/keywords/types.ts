/** Languages the tables cover; the tag ends up in `reason` for debugging. */
export type ChapterLanguage =
  | "en"
  | "ja"
  | "zh"
  | "ko"
  | "vi"
  | "es"
  | "pt"
  | "fr"
  | "de"
  | "it"
  | "ru"
  | "tr"
  | "ar"
  | "hi"
  | "pl"
  | "nl"
  | "th"
  | "id";

/** One language's group of phrases inside a kind's table. */
export interface LanguageGroup {
  readonly language: ChapterLanguage;
  readonly phrases: readonly string[];
}
