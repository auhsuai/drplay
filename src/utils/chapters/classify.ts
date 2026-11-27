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

import type { ChapterClassification, ChapterInput, ChapterKind } from "./types";

/**
 * Kinds this classifier can emit, in the SAME order `SKIP_CATEGORIES` declares
 * them (minus `other`). The order is load-bearing twice: it makes the final
 * tie-break deterministic, and it is the order the editor lists categories in,
 * so a tie resolves to whatever the user sees first.
 */
const KIND_PRIORITY: readonly ChapterKind[] = [
  "intro",
  "outro",
  "recap",
  "sponsor",
  "preview",
];

/**
 * Score at or above which a kind is emitted.
 *
 * The weights are chosen around this number, not the other way round:
 * - one unambiguous phrase anywhere in the title (`PHRASE_WEIGHT` = 8) clears
 *   it on its own, because "Previously on ..." needs no corroboration;
 * - one WEAK token alone (`TOKEN_WEIGHT` = 3) does not, because a 2-character
 *   CJK word turns up inside titles that are not that kind (`第5話 提供` where
 *   `提供` is part of a line of dialogue or a sponsor mention in the title);
 * - the same weak token PLUS one position boost (`POSITION_BOOST_WEIGHT` = 3)
 *   reaches exactly 6, i.e. the container's own timing confirms what the title
 *   only hinted at.
 *
 * 6 is therefore the smallest threshold that is above every lone weak signal
 * and at or below every phrase match. Round numbers, nothing to tune by feel.
 */
export const CLASSIFICATION_THRESHOLD = 6;

/**
 * The whole title IS a table entry. Highest weight because nothing is being
 * inferred: the encoder wrote exactly the word.
 */
export const EXACT_TITLE_WEIGHT = 10;

/**
 * The title STARTS with a table entry followed by a chapter number, e.g.
 * `Opening 03 - "Hikari E" por The Babystars`. Almost as certain as an exact
 * match (the kind word leads and the number proves it is a numbered feature),
 * so it keeps one point less than an exact match to let a true exact match win.
 */
export const ORDINAL_PREFIX_WEIGHT = 9;

/**
 * A multi-word phrase (or a 3+ character no-space-script word) found INSIDE a
 * longer title. `previously on` in `previously on one piece`. Unambiguous
 * because the phrase itself is several tokens long.
 */
export const PHRASE_WEIGHT = 8;

/**
 * A two-character CJK word found inside a longer title: real evidence, never
 * enough on its own. See `CLASSIFICATION_THRESHOLD`.
 */
export const TOKEN_WEIGHT = 3;

/**
 * Added when the container's timing agrees with the keyword. Equal to
 * `TOKEN_WEIGHT` on purpose: corroboration is worth exactly one weak signal.
 */
export const POSITION_BOOST_WEIGHT = 3;

/**
 * `intro`: a chapter that starts in the first 40% of the track...
 * 40% rather than 50% because cold opens and recaps push the OP past the
 * quarter mark in long anime episodes.
 */
const INTRO_EARLY_START_RATIO = 0.4;

/**
 * `intro` HARD veto at 60%: an opening title sequence cannot live in the back
 * half. Without this, a Spanish `Apertura` chapter in a compilation or a
 * title like "Opening of the finale" would be jumped over mid-episode.
 */
const INTRO_VETO_START_RATIO = 0.6;

/**
 * `intro` boost ceiling: a real OP is 60-150s; anything longer is an episode
 * part that merely mentions "opening". 180s leaves room for older TV rips and
 * for chapters that glue OP + sponsor bumper together.
 */
const INTRO_MAX_LENGTH_SECONDS = 180;

/** `outro`: a chapter starting past 60% is plausibly the ending. */
const OUTRO_LATE_START_RATIO = 0.6;

/**
 * `outro` HARD veto before 50%: protects main content whose title merely
 * mentions an ending ("The Ending Begins", `Parte A` in a title that says
 * `Ending`), and protects a recap or cold open from being read as credits.
 * An ED in the first half of a 24-minute episode would be unprecedented.
 */
const OUTRO_VETO_START_RATIO = 0.5;

/**
 * `recap`: "previously on" material lives in the first 15%. 15% of a 24-minute
 * episode is ~3.5 minutes, which is already longer than any real recap.
 */
const RECAP_EARLY_START_RATIO = 0.15;

/**
 * `recap` length window: shorter than 20s is a card, not a recap; longer than
 * 120s is a clip episode (a `総集編`), which is main content rather than a
 * segment to skip.
 */
const RECAP_MIN_LENGTH_SECONDS = 20;
const RECAP_MAX_LENGTH_SECONDS = 120;

/** `preview`: a next-episode trailer sits in the last 15% of the track. */
const PREVIEW_LATE_START_RATIO = 0.85;

/**
 * `preview` length window: real next-episode previews are 15-60s. A 5s
 * "preview" card is a bumper, a 3-minute "preview" is a bonus feature.
 */
const PREVIEW_MIN_LENGTH_SECONDS = 15;
const PREVIEW_MAX_LENGTH_SECONDS = 60;

/**
 * `sponsor`: eyecatches and bumpers are 3-30s. A "commercial break" chapter
 * longer than this is a full ad block or a mislabelled part of the episode, and
 * position would not help either way.
 */
const SPONSOR_MAX_LENGTH_SECONDS = 30;

/**
 * Entries at least this many code points long may be recognised as a prefix
 * followed by a chapter number (`Opening 03 - ...`). Shorter ones (`op`, `ed`,
 * `cm`) must not: a 2-3 character abbreviation followed by digits is exactly
 * what codec and quality tags look like.
 */
const MIN_ORDINAL_PREFIX_CODE_POINTS = 4;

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
interface LanguageGroup {
  readonly language: ChapterLanguage;
  readonly phrases: readonly string[];
}

// ---------------------------------------------------------------------------
// NORMALISATION
// ---------------------------------------------------------------------------

/**
 * Surrounding bracket pairs that encoders wrap a chapter label in: `[OP]`,
 * `【予告】`, `(Ending)`, `「提供」`, `『アバン』`, `{CM}`.
 *
 * Stripped from BOTH ends only, repeatedly, so `【 予告 】` and `(( ending ))`
 * both reduce to the bare label. Stripping brackets ANYWHERE would destroy
 * `Opening (TV size)`, which carries meaning for the caller's display label.
 */
const BRACKET_CHARACTERS = "[]【】()（）「」『』{}";

/**
 * Letters NFKC/NFD do not fold but that encoders type both ways. `đ`/`ı`/`ł`/
 * `ø` have no canonical decomposition (the repo's `utils/normalizeText` folds
 * `đ` for the same reason), and `ß` only folds case-insensitively. Kept
 * explicit and small: a match-only fold, never written back anywhere.
 */
const EXTRA_LATIN_FOLDS: Readonly<Record<string, string>> = {
  đ: "d",
  ı: "i",
  ł: "l",
  ø: "o",
  ß: "ss",
  æ: "ae",
  œ: "oe",
};

/**
 * Separators that encoders use between the kind and its qualifier:
 * `END/ED`, `cm・1`, `part_a`, `op - 2`, `次回・予告`, `Opening: "Hikari E"`.
 * Replaced with a space so `part_a` and `part a` are the same string.
 */
const SEPARATORS = /[_.:·・～~/\\-]+/gu;

/**
 * A title that is nothing but a number (`01`, `#2`) — generic chapter numbering
 * written as a bare number. Never stripped, because there is no base left.
 */
const BARE_NUMBER = /^#?\d+$/u;

/**
 * Trailing ordinals stripped by step 7: `chapter 01`, `op #2`, `op2`,
 * `opening 03`, `Part II`. Digits must be at the END, so `Opening 03 - Hikari E`
 * keeps its number (the classifier needs it for the ordinal-prefix rule).
 * Roman numerals stop at XII: they are the ones that appear in chapter titles,
 * and stopping there keeps a stray `V` in a real title safe (`Spy x Family V`
 * losing its `V` is acceptable; a word losing a letter is not).
 */
const TRAILING_ORDINAL =
  /(?:\s*#?\d+|\s+(?:i{1,3}|iv|v|vi{1,3}|ix|x|xi{1,2}))$/u;

/**
 * Characters removed from the EDGE of each whitespace token when building the
 * canonical form: quotes, commas, exclamation marks — punctuation the separator
 * list does not cover but that must not defeat a phrase match
 * (`"Hikari E"`, `Adelanto!`). Unicode-aware so CJK is never touched.
 */
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/**
 * Scripts written without spaces between words. For these, a phrase is matched
 * as a substring because token-by-token comparison can never align
 * `第5話提供` with `提供`. Latin/Cyrillic/Arabic are space-delimited and use the
 * token-run matcher instead.
 */
const NO_SPACE_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Devanagari}]/u;

/** Bracket/punctuation characters stripped from both ends of a title, repeatedly. */
function stripSurroundingBrackets(value: string): string {
  let start = 0;
  let end = value.length;
  // Two independent cursors so `(【 ending 】)` unwraps in one pass, and so the
  // loop cannot run forever: each iteration moves a cursor inward.
  for (;;) {
    const before = start;
    if (start < end && BRACKET_CHARACTERS.includes(value.charAt(start))) {
      start += 1;
    }
    if (start < end && BRACKET_CHARACTERS.includes(value.charAt(end - 1))) {
      end -= 1;
    }
    if (start === before) return value.slice(start, end);
  }
}

/**
 * The ONLY combining marks removed by normalisation: the Latin diacritic
 * blocks. Deliberately NOT `\p{M}`.
 *
 * WHY: `\p{M}` as a category also matches the Japanese voiced-sound mark
 * (U+3099), Thai vowel signs, Hangul jamo tails and Devanagari matras. Using it
 * blindly turned `アバン` into `アハン` and `เพลงเปิด` into a different word — a
 * real bug this suite caught. The ranges below are exactly the blocks that
 * carry Latin accents, so `mở đầu` folds to `mo dau` and Japanese is untouched.
 */
const LATIN_COMBINING_MARKS =
  /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20f0\ufe20-\ufe2f]+/gu; // eslint-disable-line no-misleading-character-class
/** Collapse whitespace runs to one space and trim. */
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/** Code points, not UTF-16 units: `終` is one, an emoji is one, `op` is two. */
function codePointLength(value: string): number {
  // `Array.from` splits by code point, which is exactly the granularity here.
  // NOT `[...value]`: the linter flags spread-on-string because it decomposes
  // grapheme clusters, and a grapheme count would be wrong for this purpose
  // (we want the number of symbols a matcher compares, not rendered clusters).
  return Array.from(value).length;
}

/**
 * Normalise a raw chapter title into the match key. Steps run in this order and
 * each one exists for a reason:
 *
 * 1. NFKC — anime/MKV rips routinely use full-width `ＯＰ`, `ＥＤ`, `ＣＭ`,
 *    `ＯＰ１`, `２`; NFKC folds them (and Roman numerals) to their ASCII forms.
 *    Without it the whole table would need a full-width twin of every entry.
 * 2. Strip surrounding brackets — titles arrive as `[OP]`, `【予告】`,
 *    `(Ending)`; the wrapper is formatting, not meaning.
 * 3. Lowercase — locale-independent `toLowerCase()`. `toLocaleLowerCase` would
 *    make the result depend on the OS locale, i.e. the same file would classify
 *    differently on a Turkish machine (`I` -> `ı`) for no benefit.
 * 4. NFD then drop `\p{M}` combining marks, plus the explicit fold map — so
 *    `mở đầu` matches the keyword `mo dau` and `açılış` matches `acilis`.
 *    Match-only: the stored title is never mutated, because the caller shows it
 *    to the user verbatim.
 * 5. Collapse whitespace — `commercial    break` and `opening\t03` are one form.
 * 6. Separators become one space — `part_a`, `END/ED`, `cm・1`, `op - 2` are
 *    the same words as `part a`, `end ed`, `cm 1`, `op 2`.
 * 7. Drop a trailing ordinal — `chapter 01`, `op #2`, `opening 03`, `op 2`,
 *    `Part II` reduce to their base. A bare number that IS the whole title is
 *    kept, because it is the only information the title carries.
 *
 * Steps 1-6 are what the keyword tables are compiled with (`normalizeForTable`),
 * so a table entry can be written naturally and still match.
 */
function normalizeForTable(raw: string): string {
  const folded = raw.normalize("NFKC");
  const unbraced = stripSurroundingBrackets(folded);
  const lowercased = unbraced.toLowerCase();
  const undiacriticised = lowercased
    .normalize("NFD")
    .replace(LATIN_COMBINING_MARKS, "")
    // Fold AFTER NFD: the dot above `İ` is already gone, and what remains is
    // the base letter this map knows about.
    .replace(
      /[đıłøßæœ]/gu,
      (character) => EXTRA_LATIN_FOLDS[character] ?? character,
    )
    // Recompose: NFD split every non-Latin precomposed character too, so
    // without NFC the Japanese voiced-sound mark (`ハ` + U+3099) would stay
    // apart and `アバン` would no longer equal the table entry.
    .normalize("NFC");
  const collapsed = collapseWhitespace(undiacriticised);
  const separated = collapseWhitespace(collapsed.replace(SEPARATORS, " "));
  return separated;
}

/**
 * Step 7 of the pipeline: drop a trailing ordinal, keeping a bare ordinal.
 *
 * Split from `normalizeForTable` because table entries must NOT be truncated:
 * `op1` and `ending 2` are real entries, and this step would eat them.
 *
 * A title that is ONLY the ordinal (`01`, `#2`, `Ⅱ`) keeps it: stripping would
 * leave nothing, and a bare number is the only information such a chapter has
 * (it is then rejected as generic numbering, not as "empty").
 */
function stripTrailingOrdinal(value: string): string {
  if (value === "" || BARE_NUMBER.test(value)) return value;
  const stripped = value.replace(TRAILING_ORDINAL, "");
  // Nothing left to keep: the title WAS the ordinal.
  if (stripped === "") return value;
  return stripped === value ? value : collapseWhitespace(stripped);
}

/**
 * The full normalisation pipeline. Exported because a caller iterating
 * multiple DISPLAY languages for the rail needs the same key it classifies on,
 * and because the pipeline itself is part of the contract (tests pin each
 * step).
 */
export function normalizeChapterTitle(raw: string): string {
  return stripTrailingOrdinal(normalizeForTable(raw));
}

// ---------------------------------------------------------------------------
// TOKENISATION AND MATCHING
// ---------------------------------------------------------------------------

/**
 * A normalised title prepared for matching: the canonical form plus its tokens.
 *
 * `canonical` is the token-joined form, i.e. edge punctuation removed and
 * whitespace collapsed. Both exact and phrase matching use it, so
 * `Adelanto!` and `Adelanto` are the same input.
 */
interface PreparedTitle {
  readonly canonical: string;
  readonly tokens: readonly string[];
}

function prepareTitle(value: string): PreparedTitle {
  const tokens: string[] = [];
  for (const rawToken of value.split(" ")) {
    const token = rawToken.replace(EDGE_PUNCTUATION, "");
    if (token !== "") tokens.push(token);
  }
  return { canonical: tokens.join(" "), tokens };
}

/** Whether `needle` appears as a contiguous run of whole tokens in `haystack`. */
function hasTokenRun(
  haystack: readonly string[],
  needle: readonly string[],
): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Does `prepared` start with `phrase` followed by a chapter number?
 * `opening 03 hikari e por the babystars` does; `opening night` does not.
 */
function hasOrdinalPrefix(prepared: PreparedTitle, phrase: string): boolean {
  if (prepared.canonical === phrase) return false;
  if (!prepared.canonical.startsWith(phrase)) return false;
  const rest = prepared.canonical.slice(phrase.length);
  if (!rest.startsWith(" ")) return false;
  return /^\s+#?\d+(?:\s|$)/u.test(rest);
}

// ---------------------------------------------------------------------------
// COMPILED TABLES
// ---------------------------------------------------------------------------

/**
 * How a compiled phrase may match. Modelled as data, not as a keyword test at
 * the call site, so the "short tokens are exact-only" rule is impossible to
 * bypass by accident.
 *
 * - `exact`        — the whole title must equal the phrase.
 * - `phrase`       — may also appear inside a longer title, weight 8.
 * - `weak`         — may appear inside a longer title, weight 3 (too short to
 *                    be trusted alone).
 *
 * Why the short tokens (`op`, `ed`, `cm`, `ad`, `pv`, `end`, `fin`) are
 * `exact`-only and never substring/token-run matched: `op` sits inside `Stop`,
 * `Hope`, `Episode`... `ed` inside `Red`, `Added`, `Episode`; `cm` inside
 * nothing safe; `end` inside `Ending the War`. Whole-word matching does not
 * save `Stop` either — `op` IS a whole word there only if you slice it, and a
 * word-run matcher that accepted 2-letter needles would still fire on
 * `The CM Song`. Requiring the title to BE the token is the only rule that
 * cannot false-positive, and a release that writes exactly `op` is unambiguous.
 */
type MatchMode = "exact" | "phrase" | "weak";

interface CompiledPhrase {
  readonly phrase: string;
  readonly tokens: readonly string[];
  readonly language: ChapterLanguage;
  readonly mode: MatchMode;
  /** Whether a chapter number may follow the phrase (`Opening 03 ...`). */
  readonly ordinalPrefixAllowed: boolean;
  /** No-space scripts are matched as a substring, not a token run. */
  readonly noSpaceScript: boolean;
}

/** Pick the match mode from the phrase's own shape. */
function modeFor(
  phrase: string,
  tokens: readonly string[],
  noSpaceScript: boolean,
): MatchMode {
  // Multi-word phrase: the words themselves are the evidence.
  if (tokens.length >= 2) return "phrase";
  // A no-space-script word of 3+ code points is specific (`オープニング`);
  // a 2-character one (`提供`) is too common inside compounds.
  if (noSpaceScript) return codePointLength(phrase) >= 3 ? "phrase" : "weak";
  // Single space-delimited word (latin, cyrillic, arabic): exact-only.
  return "exact";
}

/**
 * Compile one kind's language groups into a flat, deduplicated list.
 *
 * Deduplication is by normalised phrase and keeps the FIRST language that
 * declared it (`créditos` is listed under both Spanish and French; the reason
 * string must be stable, so the first wins). Cross-kind duplicates (`jenerik`
 * is both Turkish "opening" and "ending") are kept in both tables and resolved
 * by position: a `jenerik` at 20s is vetoed as an outro, one at 1300s is vetoed
 * as an intro, so the timing decides which sense the encoder meant.
 */
function compileGroups(
  groups: readonly LanguageGroup[],
): readonly CompiledPhrase[] {
  const compiled: CompiledPhrase[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const raw of group.phrases) {
      const phrase = normalizeForTable(raw);
      if (phrase === "" || seen.has(phrase)) continue;
      seen.add(phrase);
      const prepared = prepareTitle(phrase);
      const noSpaceScript =
        !phrase.includes(" ") && NO_SPACE_SCRIPT.test(phrase);
      compiled.push({
        phrase: prepared.canonical,
        tokens: prepared.tokens,
        language: group.language,
        mode: modeFor(prepared.canonical, prepared.tokens, noSpaceScript),
        ordinalPrefixAllowed:
          codePointLength(prepared.canonical) >= MIN_ORDINAL_PREFIX_CODE_POINTS,
        noSpaceScript,
      });
    }
  }
  return compiled;
}

/** All table groups for one kind. One language per entry, alphabetised inside. */
const KEYWORDS: Readonly<Record<ChapterKind, readonly LanguageGroup[]>> = {
  intro: [
    {
      language: "en",
      phrases: [
        "intro",
        "introduction",
        "opening",
        "opening theme",
        "opening song",
        "opening credits",
        "opening sequence",
        "opening title",
        "opening titles",
        "opening animation",
        "opening video",
        "opening 1",
        "opening 2",
        "intro 1",
        "main title",
        "main titles",
        "main theme",
        "title sequence",
        "title credits",
        "title screen",
        "title card",
        "title animation",
        "titles",
        "theme song",
        "theme intro",
        "ncop",
        "ncop1",
        "ncop2",
        "op theme",
        "op song",
        "op video",
        "op1",
        "op2",
        "op",
        "creditless op",
        "clean op",
        "textless op",
        "series intro",
        "show intro",
        "season intro",
        "cold open title",
        "logo intro",
      ],
    },
    {
      language: "ja",
      phrases: [
        "オープニング",
        "オープニングテーマ",
        "オープニング映像",
        "オープニングタイトル",
        "オープニングアニメ",
        "主題歌",
        "主題歌映像",
        "タイトルバック",
        "タイトルコール",
        "番組タイトル",
        "opテーマ",
        "op映像",
        "ノンクレジットオープニング",
        "ノンテロップop",
      ],
    },
    {
      language: "zh",
      phrases: [
        "片头",
        "片頭",
        "片头曲",
        "片頭曲",
        "片头动画",
        "片頭動畫",
        "片头视频",
        "片头字幕",
        "片头片段",
        "片头mv",
        "片頭mv",
        "片头logo",
        "主题曲",
        "主題曲",
        "主题歌",
        "主題歌",
        "开场",
        "開場",
        "开场曲",
        "開場曲",
        "序幕",
        "开篇",
        "開篇",
        "序章曲",
      ],
    },
    {
      language: "ko",
      phrases: [
        "오프닝",
        "인트로",
        "오프닝 타이틀",
        "오프닝 시퀀스",
        "오프닝 크레딧",
        "오프닝 곡",
        "오프닝곡",
        "오프닝 송",
        "오프닝 영상",
        "오프닝 애니메이션",
        "타이틀 시퀀스",
        "타이틀 곡",
        "타이틀 영상",
        "주제곡",
        "주제가",
        "인트로 영상",
        "논크레딧 오프닝",
        "시그널",
        "시그널 송",
      ],
    },
    {
      language: "vi",
      phrases: [
        "mở đầu",
        "nhạc mở đầu",
        "nhạc đầu phim",
        "nhạc phim đầu",
        "ca khúc mở đầu",
        "đoạn mở đầu",
        "đoạn đầu phim",
        "giới thiệu đầu phim",
        "phần giới thiệu",
        "đoạn giới thiệu",
        "tiêu đề phim",
        "logo đầu phim",
        "nhạc intro",
      ],
    },
    {
      language: "es",
      phrases: [
        "tema de apertura",
        "apertura",
        "introducción",
        "créditos iniciales",
        "créditos de apertura",
        "títulos iniciales",
        "cabecera",
        "canción de apertura",
        "opening sin créditos",
        "tema inicial",
        "música de apertura",
      ],
    },
    {
      language: "pt",
      phrases: [
        "abertura",
        "tema de abertura",
        "introdução",
        "vinheta",
        "sintonía",
        "abertura sem créditos",
      ],
    },
    {
      language: "fr",
      phrases: [
        "générique",
        "générique de début",
        "générique début",
        "générique d'ouverture",
        "générique sans crédits",
        "ouverture",
        "thème d'ouverture",
        "intro de la série",
      ],
    },
    {
      language: "de",
      phrases: [
        "vorspann",
        "vorspannmusik",
        "eröffnung",
        "titelmelodie",
        "titelsong",
        "serienintro",
      ],
    },
    {
      language: "it",
      phrases: [
        "sigla",
        "sigla iniziale",
        "sigla di apertura",
        "sigla d'apertura",
        "sigla tv",
        "sigla serie",
        "titoli di testa",
      ],
    },
    {
      language: "ru",
      phrases: [
        "опенинг",
        "интро",
        "заставка",
        "вступление",
        "начальные титры",
        "вступительные титры",
        "опенинг без титров",
        "заставка сериала",
        "начальная заставка",
        "музыкальная заставка",
        "вступительная заставка",
        "нон-титровый опенинг",
      ],
    },
    {
      language: "tr",
      phrases: [
        "açılış",
        "açılış müziği",
        "jenerik",
        "açılış jeneriği",
        "giriş",
        "giriş müziği",
        "tanıtım müziği",
      ],
    },
    {
      language: "ar",
      phrases: [
        "المقدمة",
        "مقدمة",
        "شارة البداية",
        "أغنية البداية",
        "عنوان البداية",
      ],
    },
    {
      language: "hi",
      phrases: ["शुरुआत", "ओपनिंग"],
    },
    {
      language: "pl",
      phrases: ["intro serialu", "czołówka", "początek"],
    },
    {
      language: "nl",
      phrases: ["openingsgeneriek", "openingsgenerique", "titelsong"],
    },
    {
      language: "th",
      phrases: [
        "เพลงเปิด",
        "เพลงเปิดเรื่อง",
        "อินโทร",
        "เปิดเรื่อง",
        "ไตเติ้ล",
        "ฉากเปิด",
        "เปิดตัว",
      ],
    },
    {
      language: "id",
      phrases: [
        "pembukaan",
        "pembuka",
        "lagu pembuka",
        "intro lagu",
        "judul pembuka",
      ],
    },
  ],
  outro: [
    {
      language: "en",
      phrases: [
        "outro",
        "ending",
        "ending theme",
        "ending song",
        "ending credits",
        "ending sequence",
        "ending video",
        "ending animation",
        "ending 1",
        "ending 2",
        "end credits",
        "end credit roll",
        "end titles",
        "end roll",
        "end card",
        "endcard",
        "end tag",
        "end screen",
        "end",
        "fin",
        "fine",
        "ende",
        "closing",
        "closing credits",
        "closing theme",
        "closing title",
        "closing titles",
        "credits",
        "credit roll",
        "credit",
        "staff roll",
        "staff credit",
        "rolling credits",
        "cast and crew",
        "cast credits",
        "production credits",
        "special thanks",
        "thanks to",
        "nced",
        "nced1",
        "nced2",
        "ed theme",
        "ed song",
        "ed1",
        "ed2",
        "ed",
        "creditless ed",
        "clean ed",
        "textless ed",
        "outro card",
      ],
    },
    {
      language: "ja",
      phrases: [
        "エンディング",
        "エンディングテーマ",
        "エンディング映像",
        "エンディングアニメ",
        "エンドロール",
        "スタッフロール",
        "エンドクレジット",
        "クレジット",
        "エンドカード",
        "edテーマ",
        "ed映像",
        "ノンクレジットエンディング",
        "ノンテロップed",
        "キャスト",
        "スタッフ",
        "制作協力",
        "製作著作",
        "協力",
        "次回予告前",
        "終わり",
        "おわり",
        "終",
        "完",
        "fin",
      ],
    },
    {
      language: "zh",
      phrases: [
        "片尾",
        "片尾曲",
        "片尾字幕",
        "片尾动画",
        "片尾動畫",
        "片尾视频",
        "片尾mv",
        "片尾致谢",
        "片尾彩蛋",
        "演职员表",
        "演職員表",
        "职员表",
        "職員表",
        "制作人员",
        "製作人員",
        "工作人员",
        "工作人員",
        "鸣谢",
        "鳴謝",
        "结尾",
        "結尾",
        "尾声",
        "尾聲",
        "全剧终",
        "全劇終",
        "完",
        "终",
        "終",
      ],
    },
    {
      language: "ko",
      phrases: [
        "엔딩",
        "아웃트로",
        "엔딩 크레딧",
        "엔딩 타이틀",
        "엔딩 곡",
        "엔딩곡",
        "엔딩 송",
        "엔딩 영상",
        "엔딩 애니메이션",
        "엔딩 시퀀스",
        "크레딧",
        "스태프 롤",
        "스탭롤",
        "제작진",
        "제작진 소개",
        "출연진",
        "논크레딧 엔딩",
        "끝",
        "종료",
      ],
    },
    {
      language: "vi",
      phrases: [
        "kết thúc",
        "nhạc kết",
        "nhạc kết thúc",
        "nhạc cuối",
        "nhạc cuối phim",
        "nhạc kết phim",
        "ca khúc kết thúc",
        "đoạn kết",
        "đoạn kết phim",
        "danh sách đoàn phim",
        "đội ngũ sản xuất",
        "credit cuối",
        "diễn viên và đoàn làm phim",
        "lời cảm ơn",
        "cảm ơn",
        "hết phim",
        "hết tập",
        "kết tập",
      ],
    },
    {
      language: "es",
      phrases: [
        "cierre",
        "tema de cierre",
        "tema final",
        "canción final",
        "música final",
        "créditos",
        "créditos finales",
        "créditos finales sin texto",
        "títulos finales",
        "despedida",
        "fin del episodio",
        "fin",
        "elenco",
        "ficha técnica",
      ],
    },
    {
      language: "pt",
      phrases: [
        "fim",
        "fim do episódio",
        "encerramento",
        "tema de encerramento",
        "créditos finais",
        "créditos de encerramento",
        "música de encerramento",
      ],
    },
    {
      language: "fr",
      phrases: [
        "générique de fin",
        "générique fin",
        "générique de clôture",
        "crédits",
        "crédits de fin",
        "fin de l'épisode",
        "musique de fin",
      ],
    },
    {
      language: "de",
      phrases: [
        "abspann",
        "abspannmusik",
        "nachspann",
        "endcredits",
        "schlusstitel",
        "schlusssequenz",
      ],
    },
    {
      language: "it",
      phrases: [
        "sigla finale",
        "sigla di coda",
        "titoli di coda",
        "titoli finali",
        "crediti finali",
        "fine puntata",
      ],
    },
    {
      language: "ru",
      phrases: [
        "эндинг",
        "аутро",
        "титры",
        "конечные титры",
        "финальные титры",
        "заключительные титры",
        "концовка",
        "эндинг без титров",
        "финальная заставка",
        "закрывающие титры",
        "титры в конце",
        "конец серии",
        "финал",
        "музыкальные титры",
      ],
    },
    {
      language: "tr",
      phrases: [
        "bitiş",
        "bitiş müziği",
        "kapanış",
        "kapanış jeneriği",
        "son jenerik",
        "jenerik",
        "final müziği",
      ],
    },
    {
      language: "ar",
      phrases: [
        "النهاية",
        "شارة النهاية",
        "أغنية النهاية",
        "الاعتمادات",
        "طاقم العمل",
      ],
    },
    {
      language: "pl",
      phrases: ["napisy końcowe", "koniec", "outro"],
    },
    {
      language: "nl",
      phrases: ["eindgeneriek", "aftiteling", "einde"],
    },
    {
      language: "th",
      phrases: [
        "เพลงปิด",
        "เพลงจบ",
        "เครดิต",
        "ท้ายเรื่อง",
        "จบตอน",
        "ฉากจบ",
        "ปิดท้าย",
        "รายชื่อทีมงาน",
      ],
    },
    {
      language: "id",
      phrases: [
        "penutup",
        "penutupan",
        "lagu penutup",
        "kredit",
        "kredit akhir",
        "akhir episode",
        "daftar kru",
        "penutup episode",
      ],
    },
  ],
  recap: [
    {
      language: "en",
      phrases: [
        "recap",
        "prev",
        "previously",
        "previously on",
        "rewind",
        "in previous episodes",
        "last time",
        "last time on",
        "last week on",
        "on the last episode",
        "last episode",
        "episode recap",
        "previous recap",
        "recap of last episode",
        "story recap",
        "story so far",
        "the story so far",
        "so far",
        "here's what happened",
        "what you missed",
        "flashback recap",
        "series recap",
        "season recap",
        "summary",
        "synopsis",
        "prologue recap",
      ],
    },
    {
      language: "ja",
      phrases: [
        "前回",
        "前回のあらすじ",
        "前回までのあらすじ",
        "前話",
        "前話のあらすじ",
        "前回のおさらい",
        "前回の振り返り",
        "前回まで",
        "これまで",
        "これまでのあらすじ",
        "これまでの物語",
        "今までのあらすじ",
        "あらすじ",
        "あらすじ紹介",
        "これまでのお話",
        "ダイジェスト",
        "振り返り",
        "おさらい",
        "総集編",
        "回想",
      ],
    },
    {
      language: "zh",
      phrases: [
        "前情提要",
        "前情回顾",
        "前情回顧",
        "前情概要",
        "前情简介",
        "前情簡介",
        "前文回顾",
        "上集回放",
        "上集内容",
        "上集回顾",
        "上集回顧",
        "上集提要",
        "上回回顾",
        "上回回顧",
        "前集回顾",
        "前集回顧",
        "剧情回顾",
        "劇情回顧",
        "之前剧情",
        "之前劇情",
        "往期回顾",
        "往期回顧",
        "回顾",
        "回顧",
        "上期回顾",
      ],
    },
    {
      language: "ko",
      phrases: [
        "지난 이야기",
        "지난 줄거리",
        "지난 화",
        "지난 회",
        "지난 회 요약",
        "지난 방송",
        "지난 방송 요약",
        "전회 줄거리",
        "전편 줄거리",
        "이전 이야기",
        "이전 회 요약",
        "이전 줄거리",
        "앞선 이야기",
        "줄거리",
        "요약",
        "리캡",
        "다시보기",
      ],
    },
    {
      language: "vi",
      phrases: [
        "tóm tắt",
        "tóm tắt phần trước",
        "tóm tắt kỳ trước",
        "nhắc lại",
        "nhắc lại tập trước",
        "ở tập trước",
        "trong tập trước",
        "diễn biến trước",
        "tập trước",
        "kỳ trước",
        "lần trước",
        "điểm lại",
        "lược thuật",
        "nội dung tập trước",
      ],
    },
    {
      language: "es",
      phrases: [
        "resumen",
        "resumen del episodio anterior",
        "anteriormente",
        "anteriormente en",
        "en el episodio anterior",
        "en el capítulo anterior",
        "en capítulos anteriores",
        "capítulos anteriores",
        "episodios anteriores",
        "recapitulación",
        "lo que pasó",
        "lo anterior",
      ],
    },
    {
      language: "pt",
      phrases: [
        "resumo",
        "resumo anterior",
        "resumo do capítulo anterior",
        "recapitulação",
      ],
    },
    {
      language: "fr",
      phrases: [
        "résumé",
        "résumé des épisodes précédents",
        "précédemment",
        "précédemment dans",
        "précédemment dans la série",
        "épisode précédent",
        "rappel",
        "dans l'épisode précédent",
      ],
    },
    {
      language: "de",
      phrases: [
        "in der letzten folge",
        "was zuvor geschah",
        "bisher geschah",
        "was bisher geschah",
        "rückblick",
        "zusammenfassung",
        "zuvor",
        "bisherige handlung",
      ],
    },
    {
      language: "it",
      phrases: [
        "riassunto",
        "riepilogo",
        "nelle puntate precedenti",
        "nelle scorse puntate",
        "nell'episodio precedente",
        "precedentemente",
        "puntate precedenti",
      ],
    },
    {
      language: "ru",
      phrases: [
        "ранее",
        "ранее в",
        "ранее в сериале",
        "в предыдущих сериях",
        "в предыдущей серии",
        "в прошлых сериях",
        "предыдущая серия",
        "краткое содержание",
        "краткий пересказ",
        "рекап",
        "напоминание",
        "что было раньше",
        "прошлые события",
      ],
    },
    {
      language: "tr",
      phrases: [
        "önceki bölümde",
        "geçen bölümde",
        "önceki bölümlerde",
        "geçen haftaki bölümde",
        "özet",
      ],
    },
    {
      language: "ar",
      phrases: ["في الحلقة السابقة", "ملخص الحلقة السابقة", "ما سبق", "سابقاً"],
    },
    {
      language: "pl",
      phrases: ["w poprzednich odcinkach", "poprzednio", "previously op"],
    },
    {
      language: "nl",
      phrases: ["eerder in", "vorige aflevering"],
    },
    {
      language: "th",
      phrases: [
        "ย้อนความ",
        "ตอนที่แล้ว",
        "สรุปตอนที่แล้ว",
        "เรื่องย่อ",
        "เรื่องย่อตอนที่แล้ว",
        "ตอนที่ผ่านมา",
      ],
    },
    {
      language: "id",
      phrases: [
        "rekapan",
        "ringkasan",
        "ringkasan episode",
        "sebelumnya",
        "sebelumnya di",
        "episode sebelumnya",
        "di episode sebelumnya",
      ],
    },
  ],
  sponsor: [
    {
      language: "en",
      phrases: [
        "sponsor",
        "sponsors",
        "sponsored",
        "sponsored by",
        "this program is sponsored by",
        "brought to you by",
        "presented by",
        "in association with",
        "partner",
        "partners",
        "ad break",
        "ad break 1",
        "ad",
        "ad1",
        "ads",
        "commercial",
        "commercial break",
        "commercial interruption",
        "advertisement",
        "intermission",
        "interlude",
        "bumper",
        "bumper card",
        "sponsor card",
        "sponsor logo",
        "product placement",
        "promo",
        "promotion",
        "promotional",
        "station id",
        "network id",
        "channel id",
        "channel logo",
        "watermark",
        "spot",
        "tv spot",
        "eyecatch",
        "eye catch",
        "eyecatcher",
        "studio logo",
        "production logo",
        "cm",
        "cm1",
        "cm2",
        "pub",
        "ppl",
        "logo",
        "id",
      ],
    },
    {
      language: "ja",
      phrases: [
        "スポンサー",
        "提供",
        "提供クレジット",
        "提供表示",
        "提供バック",
        "提供ベース",
        "提供でお送りします",
        "この番組は提供",
        "協賛",
        "広告",
        "cm",
        "cmフレーム",
        "cm枠",
        "アイキャッチ",
        "スポンサーロゴ",
        "ステーションid",
        "局ロゴ",
        "番販",
        "番宣",
        "宣伝",
        "公式サイト告知",
        "告知",
      ],
    },
    {
      language: "zh",
      phrases: [
        "赞助",
        "贊助",
        "赞助商",
        "贊助商",
        "本节目由",
        "本節目由",
        "独家赞助",
        "獨家贊助",
        "特约赞助",
        "特約贊助",
        "冠名",
        "冠名赞助",
        "冠名贊助",
        "广告",
        "廣告",
        "中插",
        "中插广告",
        "中插廣告",
        "片中广告",
        "片中廣告",
        "插播",
        "品牌植入",
        "植入广告",
        "植入廣告",
        "创可贴广告",
        "創可貼廣告",
        "口播",
        "品牌",
        "联名",
        "聯名",
        "台标",
        "台標",
        "特别鸣谢",
        "特別鳴謝",
        "过场",
        "過場",
        "转场",
        "轉場",
      ],
    },
    {
      language: "ko",
      phrases: [
        "스폰서",
        "후원",
        "후원사",
        "협찬",
        "협찬사",
        "제공",
        "제작 협찬",
        "제작지원",
        "광고",
        "광고 영상",
        "광고 시간",
        "중간광고",
        "간접광고",
        "ppl",
        "아이캐치",
        "브레이크",
        "방송사 로고",
        "스테이션 아이디",
        "본 방송은",
      ],
    },
    {
      language: "vi",
      phrases: [
        "tài trợ",
        "nhà tài trợ",
        "được tài trợ bởi",
        "chương trình được tài trợ",
        "đơn vị tài trợ",
        "đồng hành cùng",
        "hợp tác cùng",
        "trình bày bởi",
        "quảng cáo",
        "quảng cáo giữa phim",
        "nhà bảo trợ",
        "logo hãng phim",
        "logo kênh",
        "chuyển cảnh",
        "nghỉ giữa giờ",
        "giữa tập",
      ],
    },
    {
      language: "es",
      phrases: [
        "patrocinado",
        "patrocinador",
        "patrocinio",
        "patrocinio oficial",
        "presentado por",
        "con el apoyo de",
        "apoyo",
        "auspiciado por",
        "publirreportaje",
        "anuncio",
        "publicidad",
        "pausa comercial",
        "corte publicitario",
        "cortinilla",
        "comercial",
        "intervalo",
        "intervalo comercial",
        "propaganda",
        "vinheta de intervalo",
      ],
    },
    {
      language: "pt",
      phrases: [
        "patrocínio",
        "patrocínio oficial",
        "apresentado por",
        "com o apoio de",
        "oferecimento",
      ],
    },
    {
      language: "fr",
      phrases: [
        "sponsorisé",
        "présenté par",
        "avec le soutien de",
        "coupure pub",
        "écran publicitaire",
        "partenariat",
        "publicité",
        "entracte",
        "partenaire",
      ],
    },
    {
      language: "de",
      phrases: [
        "gesponsert",
        "präsentiert von",
        "mit freundlicher unterstützung",
        "werbung",
        "werbepause",
        "werbeunterbrechung",
        "werbeblock",
        "trenner",
      ],
    },
    {
      language: "it",
      phrases: [
        "sponsorizzato",
        "presentato da",
        "pubblicità",
        "spazio pubblicitario",
        "pausa pubblicitaria",
        "stacco",
        "intervallo",
      ],
    },
    {
      language: "ru",
      phrases: [
        "спонсор",
        "спонсоры",
        "при поддержке",
        "партнёр",
        "партнеры",
        "реклама",
        "рекламный блок",
        "рекламная вставка",
        "рекламная пауза",
        "перебивка",
        "айкэтч",
        "логотип канала",
        "логотип студии",
        "заставка канала",
        "промо",
      ],
    },
    {
      language: "tr",
      phrases: [
        "sponsor",
        "sponsorluğunda",
        "reklam",
        "reklam arası",
        "reklam kuşağı",
        "sunar",
        "sunuyor",
        "kanal logosu",
      ],
    },
    {
      language: "ar",
      phrases: [
        "برعاية",
        "راعي",
        "إعلان",
        "فاصل إعلاني",
        "فاصل",
        "شعار القناة",
        "شعار الاستوديو",
      ],
    },
    {
      language: "pl",
      phrases: ["sponsorowany", "reklama", "przerwa reklamowa"],
    },
    {
      language: "nl",
      phrases: ["reclame", "reclameblok", "gesponsord"],
    },
    {
      language: "th",
      phrases: [
        "สปอนเซอร์",
        "ผู้สนับสนุน",
        "ได้รับการสนับสนุนโดย",
        "โฆษณา",
        "โฆษณาแทรก",
        "พักโฆษณา",
        "โลโก้ช่อง",
      ],
    },
    {
      language: "id",
      phrases: [
        "iklan",
        "iklan sisipan",
        "jeda iklan",
        "jeda komersial",
        "disponsori",
        "disponsori oleh",
      ],
    },
  ],
  preview: [
    {
      language: "en",
      phrases: [
        "preview",
        "pv",
        "pv1",
        "pv2",
        "next",
        "nxt",
        "tbc",
        "next ep",
        "next ep preview",
        "next episode",
        "next episode preview",
        "next episode teaser",
        "next time",
        "next time on",
        "next time preview",
        "next week",
        "next on",
        "next chapter",
        "next part",
        "coming next",
        "coming up",
        "coming up next",
        "coming soon",
        "on the next",
        "in the next episode",
        "teaser",
        "sneak peek",
        "trailer",
        "episode trailer",
        "upcoming",
        "don't miss",
        "stay tuned",
        "to be continued",
      ],
    },
    {
      language: "ja",
      phrases: [
        "予告",
        "次回予告",
        "次回予告編",
        "次回",
        "次回のあらすじ",
        "次回の展開",
        "次回のお楽しみ",
        "次回の見どころ",
        "次回のプレビュー",
        "次回へ",
        "次回に続く",
        "次話予告",
        "次週予告",
        "来週予告",
        "来週の予告",
        "次の話",
        "予告編",
        "ミニ予告",
      ],
    },
    {
      language: "zh",
      phrases: [
        "预告",
        "預告",
        "下集预告",
        "下集預告",
        "下集内容",
        "下集预览",
        "下集預覽",
        "下集看点",
        "下集看點",
        "下回预告",
        "下回預告",
        "下回预览",
        "下回預覽",
        "下期预告",
        "下期預告",
        "下期看点",
        "精彩预告",
        "精彩預告",
        "精彩看点",
        "精彩看點",
        "预告片",
        "預告片",
        "抢先看",
        "搶先看",
        "即将播出",
        "即將播出",
        "敬请期待",
        "敬請期待",
        "未完待续",
        "未完待續",
      ],
    },
    {
      language: "ko",
      phrases: [
        "예고",
        "예고편",
        "예고 영상",
        "다음 화 예고",
        "다음 회 예고",
        "다음 화 미리보기",
        "다음 회 미리보기",
        "다음 편 예고",
        "다음 이야기",
        "다음 이야기 예고",
        "다음 화",
        "다음 회",
        "다음 방송",
        "다음 주 예고",
        "차회 예고",
        "차기 예고",
        "프리뷰",
        "미리보기",
        "계속",
      ],
    },
    {
      language: "vi",
      phrases: [
        "xem trước",
        "xem trước tập sau",
        "tập sau",
        "tập tới",
        "tập kế tiếp",
        "giới thiệu tập sau",
        "giới thiệu tập mới",
        "kỳ sau",
        "hé lộ",
        "hé lộ tập sau",
        "đón xem",
        "đón xem tập sau",
        "hẹn gặp lại",
        "còn tiếp",
        "còn nữa",
      ],
    },
    {
      language: "es",
      phrases: [
        "adelanto",
        "avance",
        "avance del próximo episodio",
        "próximo episodio",
        "próximo capítulo",
        "próximo capítulo avance",
        "siguiente episodio",
        "tráiler",
        "próximamente",
        "no te lo pierdas",
        "continuará",
      ],
    },
    {
      language: "pt",
      phrases: [
        "prévia",
        "prévia do próximo",
        "adiantamento",
        "no próximo episódio",
        "em breve",
        "aguarde",
        "continua",
      ],
    },
    {
      language: "fr",
      phrases: [
        "aperçu",
        "bande annonce",
        "bande-annonce",
        "prochain épisode",
        "prochain épisode aperçu",
        "la suite",
        "à suivre",
        "bientôt",
        "prochainement",
      ],
    },
    {
      language: "de",
      phrases: [
        "vorschau",
        "nächste woche",
        "nächste folge",
        "nächste folge vorschau",
        "in der nächsten folge",
        "fortsetzung folgt",
        "trailer",
        "ausblick",
      ],
    },
    {
      language: "it",
      phrases: [
        "anteprima",
        "prossimo episodio",
        "prossima puntata",
        "prossimamente",
        "la prossima volta",
        "continua",
      ],
    },
    {
      language: "ru",
      phrases: [
        "превью",
        "анонс",
        "трейлер",
        "в следующей серии",
        "следующая серия",
        "следующая серия анонс",
        "в следующем выпуске",
        "продолжение следует",
        "далее в сериале",
        "скоро",
        "далее",
        "анонс следующей серии",
      ],
    },
    {
      language: "tr",
      phrases: [
        "gelecek bölüm",
        "sonraki bölüm",
        "bir sonraki bölüm",
        "fragman",
        "bölüm fragmanı",
        "devamı var",
        "yakında",
      ],
    },
    {
      language: "ar",
      phrases: [
        "الحلقة القادمة",
        "في الحلقة القادمة",
        "الحلقة التالية",
        "إعلان الحلقة القادمة",
        "تتمة",
      ],
    },
    {
      language: "pl",
      phrases: ["w następnym odcinku", "następny odcinek", "zapowiedź"],
    },
    {
      language: "nl",
      phrases: ["volgende aflevering", "volgende week", "vooruitblik"],
    },
    {
      language: "th",
      phrases: [
        "ตัวอย่าง",
        "ตัวอย่างตอนหน้า",
        "ตอนต่อไป",
        "โปรดติดตามตอนต่อไป",
      ],
    },
    {
      language: "id",
      phrases: [
        "episode depan",
        "cuplikan",
        "cuplikan episode berikutnya",
        "pratinjau",
        "episode berikutnya",
        "episode selanjutnya",
        "bersambung",
      ],
    },
  ],
};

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
const WHITELIST: readonly LanguageGroup[] = [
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

/** Compiled once at module load; `null` inside the map means "checked, no hit". */
const COMPILED_KEYWORDS: Readonly<
  Record<ChapterKind, readonly CompiledPhrase[]>
> = {
  intro: compileGroups(KEYWORDS.intro),
  outro: compileGroups(KEYWORDS.outro),
  recap: compileGroups(KEYWORDS.recap),
  sponsor: compileGroups(KEYWORDS.sponsor),
  preview: compileGroups(KEYWORDS.preview),
};

/** Whitelist as a phrase -> language map, for O(1) exact lookups. */
const COMPILED_WHITELIST: ReadonlyMap<
  string,
  { readonly language: ChapterLanguage; readonly phrase: string }
> = new Map(
  compileGroups(WHITELIST).map((entry) => [
    entry.phrase,
    { language: entry.language, phrase: entry.phrase },
  ]),
);

/**
 * Patterns for "this title is only a chapter NUMBER", e.g. `Chapter 1`,
 * `Episode 5`, `챕터 1`, `章节 1`, `Capítulo 01`, `(1)`, a bare number.
 *
 * These are chapter labels, not segment kinds: a file whose chapters are
 * `Chapter 1`..`Chapter 6` has no skippable segments at all, and guessing from
 * the number would paint arbitrary parts of the episode. Numbering therefore
 * returns `null`, and it does so BEFORE keyword scoring so `Chapter 1 - Opening`
 * still reaches the keyword path (the prefix is stripped first).
 */
const NUMBERING_WORDS =
  "chapter|chap|ch|scene|part|section|episode|ep|capitulo|cap|챕터|章节|章節|章";

const GENERIC_NUMBERING = new RegExp(`^(?:${NUMBERING_WORDS})\\s*#?\\d+$`, "u");

/** Leading `Chapter 1 - ` / `챕터 3: ` prefix removed before keyword scoring. */
const GENERIC_NUMBERING_PREFIX = new RegExp(
  `^(?:${NUMBERING_WORDS})\\s*#?\\d+\\s*`,
  "u",
);

// ---------------------------------------------------------------------------
// POSITION / DURATION
// ---------------------------------------------------------------------------

/**
 * The effect of the container's timing on one kind.
 *
 * `veto` marks a HARD constraint: a positive keyword match that lands in an
 * impossible place is discarded rather than down-weighted. `boost` is added to
 * the keyword score; `tag` names the boost for the `reason` breadcrumb.
 */
interface PositionEffect {
  readonly boost: number;
  readonly tag: string | null;
  readonly veto: string | null;
}

const NO_EFFECT: PositionEffect = { boost: 0, tag: null, veto: null };

function boosted(tag: string): PositionEffect {
  return { boost: POSITION_BOOST_WEIGHT, tag, veto: null };
}

/**
 * Position/duration scoring.
 *
 * All of it is disabled when the caller does not know the duration yet (the
 * folder scan classifies chapters before any player opened the file) or when
 * the chapter length is unknown (`end <= start`). Disabling must never disable
 * KEYWORD matching: a `次回予告` chapter must classify from its title alone, so
 * the unknown cases only remove evidence, they do not veto anything.
 */
function positionEffect(
  kind: ChapterKind,
  input: ChapterInput,
): PositionEffect {
  const duration = input.duration;
  const hasDuration = Number.isFinite(duration) && duration > 0;
  const start = input.start;
  const hasStart = Number.isFinite(start);
  const length = input.end - input.start;
  const hasLength = Number.isFinite(length) && length > 0;

  switch (kind) {
    case "intro": {
      // HARD: an OP cannot be in the back half of the track.
      if (
        hasDuration &&
        hasStart &&
        start > duration * INTRO_VETO_START_RATIO
      ) {
        return { boost: 0, tag: null, veto: "after-60-percent" };
      }
      const early =
        hasDuration && hasStart && start < duration * INTRO_EARLY_START_RATIO;
      const shortEnough = hasLength && length < INTRO_MAX_LENGTH_SECONDS;
      if (early && shortEnough) return boosted("early");
      return NO_EFFECT;
    }
    case "outro": {
      // HARD: `The Ending Begins` / a prologue that mentions an ending.
      if (
        hasDuration &&
        hasStart &&
        start < duration * OUTRO_VETO_START_RATIO
      ) {
        return { boost: 0, tag: null, veto: "before-50-percent" };
      }
      if (
        hasDuration &&
        hasStart &&
        start > duration * OUTRO_LATE_START_RATIO
      ) {
        return boosted("late");
      }
      return NO_EFFECT;
    }
    case "recap": {
      const early =
        hasDuration && hasStart && start < duration * RECAP_EARLY_START_RATIO;
      const plausibleLength =
        hasLength &&
        length >= RECAP_MIN_LENGTH_SECONDS &&
        length <= RECAP_MAX_LENGTH_SECONDS;
      if (early && plausibleLength) return boosted("early");
      return NO_EFFECT;
    }
    case "preview": {
      // No hard veto on purpose. Several releases put the next-episode preview
      // BEFORE the ending (a mid-roll teaser) or after the credits; a veto would
      // lose them while a wrong preview skip is the cheapest skip there is.
      const late =
        hasDuration && hasStart && start > duration * PREVIEW_LATE_START_RATIO;
      const plausibleLength =
        hasLength &&
        length >= PREVIEW_MIN_LENGTH_SECONDS &&
        length <= PREVIEW_MAX_LENGTH_SECONDS;
      if (late && plausibleLength) return boosted("late");
      return NO_EFFECT;
    }
    case "sponsor": {
      if (hasLength && length < SPONSOR_MAX_LENGTH_SECONDS)
        return boosted("short");
      return NO_EFFECT;
    }
  }
}

// ---------------------------------------------------------------------------
// MATCHING
// ---------------------------------------------------------------------------

/** A phrase match with everything the reason string needs. */
interface PhraseMatch {
  readonly weight: number;
  readonly label: "exact" | "contains" | "ordinal-prefix";
  readonly language: ChapterLanguage;
  readonly phrase: string;
  /**
   * How specific the matched phrase is: number of tokens, then code points.
   * Breaks ties between two kinds that both matched at the same weight, in
   * favour of the longer phrase. Without it `Phần giới thiệu tập sau`
   * ("intro of the next episode" -> preview) loses to the shorter, vaguer
   * `phần giới thiệu` because intro comes first in `KIND_PRIORITY`.
   */
  readonly specificity: number;
}

/** A comparable specificity value: token count dominates, length refines it. */
function specificityOf(phrase: string, tokens: readonly string[]): number {
  return tokens.length * 100 + codePointLength(phrase);
} /**
 * The strongest way `prepared` matches one kind's table, or null.
 *
 * Three strategies, and the ORDER they are tried is the confidence order:
 * exact (10) > ordinal-prefix (9) > contains (8 or 3). Within one strategy the
 * LONGER phrase wins, which is what `specificity` is for: `giới thiệu tập sau`
 * must beat the shorter `tập sau` it also contains, or the reason string would
 * name a phrase that is not really what convinced the matcher.
 */
function bestPhraseMatch(
  kind: ChapterKind,
  prepared: PreparedTitle,
): PhraseMatch | null {
  let best: PhraseMatch | null = null;

  /** Keep a candidate only if it is stronger, or equally strong but longer. */
  const consider = (candidate: PhraseMatch): void => {
    if (
      best === null ||
      candidate.weight > best.weight ||
      (candidate.weight === best.weight &&
        candidate.specificity > best.specificity)
    ) {
      best = candidate;
    }
  };

  for (const entry of COMPILED_KEYWORDS[kind]) {
    const specificity = specificityOf(entry.phrase, entry.tokens);

    // 1. The whole title is the phrase.
    if (prepared.canonical === entry.phrase) {
      return {
        weight: EXACT_TITLE_WEIGHT,
        label: "exact",
        language: entry.language,
        phrase: entry.phrase,
        specificity,
      };
    }

    // 2. The title is `<phrase> <number> ...` (`Opening 03 - "Hikari E"`).
    if (
      entry.ordinalPrefixAllowed &&
      hasOrdinalPrefix(prepared, entry.phrase)
    ) {
      consider({
        weight: ORDINAL_PREFIX_WEIGHT,
        label: "ordinal-prefix",
        language: entry.language,
        phrase: entry.phrase,
        specificity,
      });
      continue;
    }

    // 3. The phrase appears inside a longer title — only for entries whose
    //    mode allows it. Short tokens are `exact` and never reach here, which
    //    is what keeps `Stop`/`Hope`/`Red`/`Episode`/`Adventure` clean.
    if (entry.mode === "exact") continue;
    const insideTitle = entry.noSpaceScript
      ? prepared.canonical.includes(entry.phrase)
      : hasTokenRun(prepared.tokens, entry.tokens);
    if (!insideTitle) continue;

    consider({
      weight: entry.mode === "phrase" ? PHRASE_WEIGHT : TOKEN_WEIGHT,
      label: "contains",
      language: entry.language,
      phrase: entry.phrase,
      specificity,
    });
  }
  return best;
}

// ---------------------------------------------------------------------------
// PUBLIC API
// ---------------------------------------------------------------------------

/** Why a title produced nothing; also useful to assert on in tests. */
const EMPTY_REASON = "empty";
const NO_MATCH_REASON = "no-match";

function generalNumberingOrNull(
  normalized: string,
): ChapterClassification | null {
  if (GENERIC_NUMBERING.test(normalized) || BARE_NUMBER.test(normalized)) {
    return { kind: null, score: 0, reason: `generic-numbering:${normalized}` };
  }
  return null;
}

function whitelistOrNull(
  prepared: PreparedTitle,
): ChapterClassification | null {
  const hit = COMPILED_WHITELIST.get(prepared.canonical);
  if (hit === undefined) return null;
  return {
    kind: null,
    score: 0,
    reason: `whitelist:${hit.language}:${hit.phrase}`,
  };
}

/**
 * Classify one chapter.
 *
 * Order of operations is the contract:
 * 1. Normalise (plus the pre-step-7 form, so `Part 1` is still recognisable).
 * 2. WHITELIST, exact, before anything is scored.
 * 3. Generic chapter numbering → null.
 * 4. Strip a `Chapter 1 - ` prefix, then keyphrase scoring per kind.
 * 5. Apply position/duration boosts and hard vetoes.
 * 6. Highest score wins (ties: `KIND_PRIORITY` order); below
 *    `CLASSIFICATION_THRESHOLD` → null.
 *
 * A vetoed candidate is DISCARDED, not merely down-weighted, but the other
 * kinds still get their chance: a `jenerik` chapter at 1300s is vetoed as an
 * intro and survives as an outro, which is exactly how the Turkish ambiguity
 * resolves itself.
 */
export function classifyChapter(input: ChapterInput): ChapterClassification {
  const base = normalizeForTable(input.title);
  const normalized = stripTrailingOrdinal(base);

  if (normalized === "") {
    return { kind: null, score: 0, reason: EMPTY_REASON };
  }

  // Both forms are checked: the raw one carries `part 1`, the stripped one
  // carries `part`. Belt and braces on the one rule that must never fail.
  const forms = normalized === base ? [base] : [base, normalized];
  for (const form of forms) {
    const whitelisted = whitelistOrNull(prepareTitle(form));
    if (whitelisted !== null) return whitelisted;
  }

  for (const form of forms) {
    const numbering = generalNumberingOrNull(prepareTitle(form).canonical);
    if (numbering !== null) return numbering;
  }

  // `Chapter 1 - Opening` -> `Opening`; `Episode 5: Ending` -> `Ending`.
  const withoutPrefix = collapseWhitespace(
    normalized.replace(GENERIC_NUMBERING_PREFIX, " "),
  );
  if (withoutPrefix === "") {
    // `Chapter 5 -` is numbering with an empty tail: still main content.
    return { kind: null, score: 0, reason: EMPTY_REASON };
  }
  const prepared = prepareTitle(withoutPrefix);
  const prefixWhitelisted = whitelistOrNull(prepared);
  if (prefixWhitelisted !== null) return prefixWhitelisted;

  const candidates: {
    kind: ChapterKind;
    score: number;
    reason: string;
    specificity: number;
  }[] = [];
  const vetoed: {
    kind: ChapterKind;
    score: number;
    tag: string;
    specificity: number;
  }[] = [];

  for (const kind of KIND_PRIORITY) {
    const match = bestPhraseMatch(kind, prepared);
    if (match === null) continue;

    const effect = positionEffect(kind, input);
    if (effect.veto !== null) {
      vetoed.push({
        kind,
        score: match.weight,
        tag: effect.veto,
        specificity: match.specificity,
      });
      continue;
    }

    const positionSuffix = effect.tag === null ? "" : `+position:${effect.tag}`;
    candidates.push({
      kind,
      score: match.weight + effect.boost,
      reason: `${match.label}:${match.language}:${match.phrase}${positionSuffix}`,
      specificity: match.specificity,
    });
  }

  /**
   * Rank order: score, then the SPECIFICITY of the phrase that produced it,
   * then `KIND_PRIORITY`. Score alone is not enough — `Phần giới thiệu tập sau`
   * matches both a vague intro phrase and the precise preview phrase at the
   * same weight, and only the longer match knows the chapter is a preview.
   * `KIND_PRIORITY` is the last word, so the result is still deterministic.
   */
  const compareCandidates = (
    a: { kind: ChapterKind; score: number; specificity: number },
    b: { kind: ChapterKind; score: number; specificity: number },
  ): number =>
    b.score - a.score ||
    b.specificity - a.specificity ||
    KIND_PRIORITY.indexOf(a.kind) - KIND_PRIORITY.indexOf(b.kind);

  candidates.sort(compareCandidates);
  const top = candidates[0];

  if (top === undefined) {
    if (vetoed.length > 0) {
      // Every candidate was in an impossible position. Report the strongest
      // one so a debug surface can explain the refusal.
      const reported = [...vetoed].sort(compareCandidates)[0];
      if (reported !== undefined) {
        return {
          kind: null,
          score: 0,
          reason: `veto:${reported.kind}:${reported.tag}`,
        };
      }
    }
    return { kind: null, score: 0, reason: NO_MATCH_REASON };
  }

  if (top.score < CLASSIFICATION_THRESHOLD) {
    return {
      kind: null,
      score: top.score,
      reason: `below-threshold:${top.kind}:${String(top.score)}`,
    };
  }

  return { kind: top.kind, score: top.score, reason: top.reason };
}
