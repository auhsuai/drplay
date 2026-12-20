import type {
  ChapterClassification,
  ChapterInput,
  ChapterKind,
} from "../types";
import type { ChapterLanguage } from "../keywords";
import {
  BARE_NUMBER,
  codePointLength,
  collapseWhitespace,
  hasOrdinalPrefix,
  hasTokenRun,
  normalizeForTable,
  prepareTitle,
  stripTrailingOrdinal,
  type PreparedTitle,
} from "./normalize";
import { COMPILED_KEYWORDS, COMPILED_WHITELIST } from "./compile";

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
