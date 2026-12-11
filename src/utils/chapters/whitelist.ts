/**
 * Main-content whitelist for chapter-title classification, split out of
 * `./classify` so the veto table can be reviewed on its own.
 */

import type { LanguageGroup } from "./keywords";

/**
 * Main content: titles that describe the episode itself, never a segment to
 * skip. Matched EXACTLY (whole title, after normalisation) and checked BEFORE
 * any keyword is scored.
 *
 * Why exact-only and why first:
 * - Exact-only because a whitelist entry that matched a substring would
 *   neutralise real segments: `序章` is main content while `序章曲` (the OP
 *   theme) is an intro, and a substring whitelist would veto both.
 * - First because the cost is asymmetric. A whitelist miss can paint main
 *   content as a skip (unforgivable); a whitelist over-match merely loses a
 *   skip (the user can draw the segment by hand).
 *
 * `part`, `chapter`, `scene`, `section`, `episode`, `cap` and friends are here
 * in their BASE form because normalisation already stripped the trailing
 * ordinal: `Part 1` arrives as `part`. The numbered forms are kept as well so
 * the table reads like the requirement it implements.
 *
 * The Vietnamese collision, resolved here deliberately: `phần tiếp theo` can
 * mean "the next part" (a preview) but is far more often the label of the main
 * part of the episode. It is ONLY in this whitelist and NOT in the preview
 * table, because painting main content as a next-episode preview would offer to
 * skip the episode the user is watching.
 */
export const WHITELIST: readonly LanguageGroup[] = [
  {
    language: "en",
    phrases: [
      "avant",
      "avant title",
      "cold open",
      "prologue",
      "main story",
      "main part",
      "part",
      "part 1",
      "part 2",
      "part a",
      "part b",
      "part c",
      "c part",
      "a-part",
      "b-part",
      "c-part",
      "epilogue",
      "afterword",
      "after credits",
      "after-credits",
      "post credits",
      "post-credits",
      "mid credits",
      "mid-credits",
      "stinger",
      "special",
      "ova",
      "extra scene",
      "bonus scene",
      "chapter",
      "chap",
      "ch",
      "scene",
      "section",
      "episode",
      "ep",
      "cap",
    ],
  },
  {
    language: "ja",
    phrases: [
      "アバン",
      "アバンタイトル",
      "序章",
      "本編",
      "前編",
      "後編",
      "前篇",
      "後篇",
      "後日談",
      "スペシャル",
      "ミニアニメ",
      "ショートアニメ",
    ],
  },
  {
    language: "zh",
    phrases: [
      "正片",
      "正篇",
      "前篇",
      "后篇",
      "上篇",
      "下篇",
      "彩蛋",
      "番外",
      "番外篇",
      "外传",
      "外傳",
      "特別篇",
      "特别篇",
      "小剧场",
      "小劇場",
      "短剧场",
      "迷你剧场",
      "序幕剧情",
      "劇終",
      "剧终",
      "章",
      "章节",
      "章節",
    ],
  },
  {
    language: "ko",
    phrases: [
      "본편",
      "1부",
      "2부",
      "에필로그",
      "쿠키",
      "스페셜",
      "특전",
      "메이킹",
      "챕터",
    ],
  },
  {
    language: "vi",
    phrases: ["phần chính", "nội dung chính", "phần tiếp theo"],
  },
  {
    language: "ru",
    phrases: ["основная часть", "эпилог", "постскриптум"],
  },
  {
    language: "es",
    phrases: ["parte principal", "parte a", "parte b", "parte 1", "parte 2"],
  },
  {
    language: "fr",
    phrases: ["partie principale", "partie a", "partie b"],
  },
  {
    language: "tr",
    phrases: ["bölüm a", "bölüm b"],
  },
];
