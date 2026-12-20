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
export const BARE_NUMBER = /^#?\d+$/u;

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
export const NO_SPACE_SCRIPT =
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
export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/** Code points, not UTF-16 units: `終` is one, an emoji is one, `op` is two. */
export function codePointLength(value: string): number {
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
export function normalizeForTable(raw: string): string {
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
export function stripTrailingOrdinal(value: string): string {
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
export interface PreparedTitle {
  readonly canonical: string;
  readonly tokens: readonly string[];
}

export function prepareTitle(value: string): PreparedTitle {
  const tokens: string[] = [];
  for (const rawToken of value.split(" ")) {
    const token = rawToken.replace(EDGE_PUNCTUATION, "");
    if (token !== "") tokens.push(token);
  }
  return { canonical: tokens.join(" "), tokens };
}

/** Whether `needle` appears as a contiguous run of whole tokens in `haystack`. */
export function hasTokenRun(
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
export function hasOrdinalPrefix(prepared: PreparedTitle, phrase: string): boolean {
  if (prepared.canonical === phrase) return false;
  if (!prepared.canonical.startsWith(phrase)) return false;
  const rest = prepared.canonical.slice(phrase.length);
  if (!rest.startsWith(" ")) return false;
  return /^\s+#?\d+(?:\s|$)/u.test(rest);
}
