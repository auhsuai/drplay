import type { ChapterKind } from "../types";
import { KEYWORDS } from "../keywords";
import type { ChapterLanguage, LanguageGroup } from "../keywords";
import { WHITELIST } from "../whitelist";
import {
  NO_SPACE_SCRIPT,
  codePointLength,
  normalizeForTable,
  prepareTitle,
} from "./normalize";

/**
 * Entries at least this many code points long may be recognised as a prefix
 * followed by a chapter number (`Opening 03 - ...`). Shorter ones (`op`, `ed`,
 * `cm`) must not: a 2-3 character abbreviation followed by digits is exactly
 * what codec and quality tags look like.
 */
const MIN_ORDINAL_PREFIX_CODE_POINTS = 4;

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

export interface CompiledPhrase {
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

/** Compiled once at module load; `null` inside the map means "checked, no hit". */
export const COMPILED_KEYWORDS: Readonly<
  Record<ChapterKind, readonly CompiledPhrase[]>
> = {
  intro: compileGroups(KEYWORDS.intro),
  outro: compileGroups(KEYWORDS.outro),
  recap: compileGroups(KEYWORDS.recap),
  sponsor: compileGroups(KEYWORDS.sponsor),
  preview: compileGroups(KEYWORDS.preview),
};

/** Whitelist as a phrase -> language map, for O(1) exact lookups. */
export const COMPILED_WHITELIST: ReadonlyMap<
  string,
  { readonly language: ChapterLanguage; readonly phrase: string }
> = new Map(
  compileGroups(WHITELIST).map((entry) => [
    entry.phrase,
    { language: entry.language, phrase: entry.phrase },
  ]),
);
