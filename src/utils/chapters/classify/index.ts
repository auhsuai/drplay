/**
 * Classify a video file's EMBEDDED chapter titles into the app's skip kinds.
 *
 * Why this module exists: an MKV/MP4 chapter list from a fansub or a streaming
 * rip carries titles like
 *
 *     Intro | Opening 03 - "Hikari E" por The Babystars | Parte A | Parte B
 *     Ending 08 - "Shining ray" por Janne Da Arc | Adelanto
 *
 * The user wants the four skippable ones painted on the seek rail and jumped,
 * and the two main-content ones left alone. `Parte A` painted as a skip is the
 * exact bug this file prevents, which drives three decisions:
 *
 * 1. `"other"` is NEVER emitted. `other` is the catch-all for segments a user
 *    draws by hand; a title classifier that could emit it would paint
 *    `Parte A` the moment a keyword table grew a sloppy entry. Excluding it
 *    from `ChapterKind` (in `./types`) makes the mistake a compile error.
 * 2. The whitelist of main-content titles runs FIRST and bails out before any
 *    keyword is scored. `Parte A` contains no skip keyword today, but
 *    `epilogue`/`prologue`/`special`/`本編` are one table edit away from being
 *    matched by a future keyword, and a veto is cheaper than a retraction.
 * 3. Scoring with a threshold, not boolean matching. A single weak signal
 *    (a two-character CJK word inside a longer title) is not enough; it has to
 *    be corroborated by the container's own timing. A wrong skip interrupts
 *    playback and makes the user distrust every marker; a missed skip just
 *    means nothing happened. Asymmetric cost, asymmetric evidence requirement.
 *
 * Pure: no React, no I/O, no clock, no player handle. Every entry point takes
 * plain data and returns plain data, so the folder scan (which classifies
 * chapters long before a player exists) and the tests use the same function.
 */

export type { ChapterLanguage } from "../keywords";
export {
  CLASSIFICATION_THRESHOLD,
  EXACT_TITLE_WEIGHT,
  ORDINAL_PREFIX_WEIGHT,
  PHRASE_WEIGHT,
  POSITION_BOOST_WEIGHT,
  TOKEN_WEIGHT,
  classifyChapter,
} from "./scoring";
export { normalizeChapterTitle } from "./normalize";
