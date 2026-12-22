import { normalizeText } from "../../../utils/normalizeText";
import {
  FIELD_BY_ID,
  getLanguageAliases,
  lookupFieldAlias,
  lookupOperatorAlias,
  UNKNOWN_TEXT_VALUE,
  isDateField,
} from "../fields";
import {
  boxesForDateComparison,
  parseDateSpec,
  parseSingleFullDate,
} from "../dates";
import { consolidateConditions } from "../consolidate";
import {
  makeError,
  tokenPrefixSpan,
  tokenValueSpan,
  type ErrorMarkSpan,
} from "../errors";
import {
  parseNumericConstraint,
  parseRecentAgeConstraint,
  splitValueAlternatives,
  stripQuotes,
} from "../numeric";
import {
  canonicalBooleanValue,
  canonicalQualityValue,
  canonicalResolutionValue,
  canonicalScopeValue,
  canonicalSourceValue,
  canonicalTypeValue,
  crossFieldSuggestion,
  isUnknownValue,
  parseResolutionValue,
  quoteCanonicalValue,
  suggestValueReplacement,
} from "../values";
import { didYouMean, maxEditDistance } from "../didyoumean";
import type {
  AppliedCondition,
  BooleanFilterValue,
  ContainCondition,
  DateBox,
  FieldConstraint,
  FilterError,
  FilterErrorCode,
  FilterFieldId,
  FilterLanguage,
  MissingCondition,
  NormalizedCondition,
  ParsedFilter,
  ParseOptions,
  RawToken,
  ResolutionSpec,
  SourceSpan,
} from "../types";

function escapeQuoted(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Builds an error whose wavy underline covers only `mark` (defaults to the
 * whole token) while `suggestion` still replaces the whole token span.
 */
function tokenError(
  code: FilterErrorCode,
  source: SourceSpan,
  suggestion: string | null,
  field?: FilterFieldId,
  mark?: ErrorMarkSpan,
): FilterError {
  const span = mark ?? { start: source.start, end: source.end };
  return makeError(
    code,
    source.raw,
    span.start,
    span.end,
    suggestion,
    field,
    source.start,
    source.end,
  );
}

/** Marks the offending date component inside the (already trimmed) value. */
function dateErrorMark(
  source: SourceSpan,
  trimmed: string,
  part: string | null,
): ErrorMarkSpan {
  const valueStart = source.end - trimmed.length;
  if (part !== null && part !== "") {
    const index = trimmed.indexOf(part);
    if (index >= 0) {
      return {
        start: valueStart + index,
        end: valueStart + index + part.length,
      };
    }
  }
  return { start: valueStart, end: source.end };
}

function unescapeQuoted(text: string): string {
  return text.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function stripWrappingQuotes(value: string): { text: string; quoted: boolean } {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return { text: unescapeQuoted(trimmed.slice(1, -1)), quoted: true };
  }
  if (trimmed.startsWith('"')) {
    return { text: unescapeQuoted(trimmed.slice(1)), quoted: true };
  }
  return { text: trimmed, quoted: false };
}

/** Tokenizes a single-line filter query. Quotes preserve internal whitespace. */
export function tokenizeFilterInput(input: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i] ?? "")) i++;
    if (i >= input.length) break;
    const start = i;
    let inQuote = false;
    while (i < input.length) {
      const ch = input[i] ?? "";
      if (inQuote) {
        if (ch === "\\" && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (ch === '"') inQuote = false;
        i++;
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      i++;
    }
    const raw = input.slice(start, i);
    tokens.push({ raw, start, end: i, quoted: raw.startsWith('"') });
  }
  return tokens;
}

export function endsWithWhitespace(input: string): boolean {
  return input.length > 0 && /\s/.test(input[input.length - 1] ?? "");
}

const FIELD_UNIT_TOKENS: Partial<Record<FilterFieldId, readonly string[]>> = {
  size: ["b", "kb", "mb", "gb", "tb"],
  duration: ["s", "sec", "m", "min", "h", "hr"],
  bitrate: ["k", "kbps"],
  bitdepth: ["b", "bit", "bits"],
  samplerate: ["k", "khz", "hz"],
};

/**
 * Joins `size:10 mb`-style token pairs so unit suffixes may contain a single
 * space without making `mb` a stray free-text token.
 */
export function mergeUnitTokens(
  input: string,
  tokens: readonly RawToken[],
  language: FilterLanguage,
): RawToken[] {
  const out: RawToken[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (token === undefined) break;
    let merged = false;
    if (next !== undefined) {
      const { body } = splitLeadingNegation(token.raw);
      const split = splitFieldValue(body);
      if (split !== null) {
        const field = lookupFieldAlias(split.prefix.toLowerCase(), language);
        const units = field === null ? undefined : FIELD_UNIT_TOKENS[field];
        const value = split.value.trim();
        if (
          units !== undefined &&
          !token.quoted &&
          /^\S*[0-9]$/.test(value) &&
          !value.includes(":") &&
          !value.includes("/") &&
          units.includes(next.raw.trim().toLowerCase()) &&
          !next.raw.startsWith('"')
        ) {
          out.push({
            raw: input.slice(token.start, next.end),
            start: token.start,
            end: next.end,
            quoted: false,
          });
          i += 2;
          merged = true;
        }
      }
    }
    if (!merged) {
      out.push(token);
      i++;
    }
  }
  return out;
}

interface NegationSplit {
  readonly negated: boolean;
  readonly body: string;
}

function splitLeadingNegation(raw: string): NegationSplit {
  if (!raw.startsWith("-")) return { negated: false, body: raw };
  const candidate = raw.slice(1);
  if (
    candidate.startsWith(">") ||
    candidate.startsWith("<") ||
    candidate.startsWith("=")
  ) {
    return { negated: true, body: candidate };
  }
  const colon = candidate.indexOf(":");
  if (colon > 0) {
    const prefix = candidate.slice(0, colon);
    if (/[^\s:]/.test(prefix) && /\p{L}/u.test(prefix)) {
      return { negated: true, body: candidate };
    }
  }
  return { negated: false, body: raw };
}

function splitFieldValue(
  body: string,
): { prefix: string; value: string } | null {
  const colon = body.indexOf(":");
  if (colon <= 0) return null;
  const prefix = body.slice(0, colon);
  if (/\s/.test(prefix)) return null;
  if (!/\p{L}/u.test(prefix)) return null;
  return { prefix, value: body.slice(colon + 1) };
}

interface TokenParseOutcome {
  readonly conditions: readonly AppliedCondition[];
  readonly errors: readonly FilterError[];
  /** Field that can absorb a following chained comparator token. */
  readonly chainedField: FilterFieldId | null;
}

function emptyOutcome(): TokenParseOutcome {
  return { conditions: [], errors: [], chainedField: null };
}

function aliasCandidatesForDidYouMean(
  language: FilterLanguage,
): { readonly alias: string; readonly order: number }[] {
  const aliases = getLanguageAliases(language);
  const list: { alias: string; order: number }[] = [];
  let order = 0;
  for (const entry of aliases.operatorAliasesList) {
    list.push({ alias: entry.alias, order: order++ });
  }
  for (const entry of aliases.fieldAliasesList) {
    list.push({ alias: entry.alias, order: order++ });
  }
  return list;
}

function didYouMeanAlias(
  prefix: string,
  language: FilterLanguage,
): string | null {
  const lower = prefix.toLowerCase();
  const matches = didYouMean(
    lower,
    aliasCandidatesForDidYouMean(language).map((c) => ({
      value: c.alias,
      label: c.alias,
      order: c.order,
    })),
    maxEditDistance(lower.length),
  );
  return matches[0]?.label ?? null;
}

function diacriticAliasBase(
  prefix: string,
  language: FilterLanguage,
): string | null {
  const aliases = getLanguageAliases(language);
  const normalized = normalizeText(prefix.toLowerCase());
  if (normalized === prefix.toLowerCase()) return null;
  if (
    aliases.fields.has(normalized) ||
    aliases.operators.has(normalized) ||
    aliases.values.has(normalized)
  ) {
    return normalized;
  }
  return null;
}

function makeCondition(
  field: FilterFieldId,
  constraint: FieldConstraint,
  negated: boolean,
  canonicalValue: string,
  source: SourceSpan,
): NormalizedCondition {
  const def = FIELD_BY_ID[field];
  const canonical = `${negated ? "-" : ""}${field}:${canonicalValue}`;
  return {
    type: "field",
    field,
    kind: def.kind,
    constraint,
    negated,
    canonical,
    source,
  };
}

function parseBooleanList(
  rawValue: string,
  language: FilterLanguage,
): { values: BooleanFilterValue[]; canonical: string } | null {
  const alternatives = splitValueAlternatives(rawValue);
  if (alternatives.length === 0 || alternatives.some((a) => a === ""))
    return null;
  const values: BooleanFilterValue[] = [];
  for (const alt of alternatives) {
    const parsed = canonicalBooleanValue(
      stripQuotes(alt).toLowerCase(),
      language,
    );
    if (parsed === null) return null;
    if (!values.includes(parsed)) values.push(parsed);
  }
  return { values, canonical: values.join("|") };
}

function parseRecentDateValue(
  field: FilterFieldId,
  valueRaw: string,
  tokenNegated: boolean,
  source: SourceSpan,
  aliasUsed: string,
  language: FilterLanguage,
): TokenParseOutcome {
  return parseDateValueInternal(
    field,
    valueRaw,
    tokenNegated,
    source,
    aliasUsed,
    language,
  );
}

function looksLikeDateText(value: string): boolean {
  const trimmed = stripQuotes(value).trim();
  if (trimmed.includes("/")) return true;
  let rest = trimmed;
  for (const op of ["<=", ">=", "!=", "=", "<", ">"]) {
    if (rest.startsWith(op)) {
      rest = rest.slice(op.length).trim();
      break;
    }
  }
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(rest)) return true;
  return false;
}

function parseDateAtomic(
  field: FilterFieldId,
  alternatives: readonly string[],
  tokenNegated: boolean,
  language: FilterLanguage,
):
  | {
      readonly ok: true;
      readonly boxes: readonly DateBox[];
      readonly negated: boolean;
      readonly canonicalValue: string;
    }
  | {
      readonly ok: false;
      readonly code: "INVALID_DATE" | "REVERSED_RANGE" | "INVALID_VALUE";
      readonly suggestion: string | null;
      readonly part: string | null;
    } {
  void language;
  const boxes: DateBox[] = [];
  const canonicalParts: string[] = [];
  let negated = tokenNegated;
  let innerNegation = false;
  for (let index = 0; index < alternatives.length; index++) {
    const altRaw = (alternatives[index] ?? "").trim();
    if (altRaw === "") {
      return {
        ok: false,
        code: "INVALID_VALUE",
        suggestion: null,
        part: null,
      };
    }
    let op: string | null = null;
    let rest = altRaw;
    for (const candidate of [">=", "<=", "!=", "=", ">", "<"]) {
      if (altRaw.startsWith(candidate)) {
        op = candidate;
        rest = altRaw.slice(candidate.length).trim();
        break;
      }
    }
    if (op === "!=" && alternatives.length > 1) {
      return {
        ok: false,
        code: "INVALID_VALUE",
        suggestion: null,
        part: null,
      };
    }
    const parsed =
      op === null || op === "=" || op === "!="
        ? parseDateSpec(stripQuotes(rest))
        : boxesForDateComparison(
            op as ">" | "<" | ">=" | "<=",
            stripQuotes(rest),
          );
    if (!parsed.ok) {
      const suggestion =
        parsed.suggestion === null
          ? null
          : `${field}:${op !== null && op !== "=" && op !== "!=" ? op : ""}${parsed.suggestion}`;
      return { ok: false, code: parsed.code, suggestion, part: parsed.part };
    }
    boxes.push(...parsed.boxes);
    if (op === "!=") {
      innerNegation = !innerNegation;
      canonicalParts.push(parsed.canonical.replace(/^[<>]=?/, ""));
    } else if (op === null || op === "=") {
      const plain = parsed.canonical.replace(/^[<>]=?/, "");
      canonicalParts.push(plain);
    } else {
      canonicalParts.push(parsed.canonical);
    }
  }
  negated = tokenNegated !== innerNegation;
  return {
    ok: true,
    boxes,
    negated,
    canonicalValue: canonicalParts.join("|"),
  };
}

function parseDateValueInternal(
  field: FilterFieldId,
  valueRaw: string,
  tokenNegated: boolean,
  source: SourceSpan,
  aliasUsed: string,
  language: FilterLanguage,
): TokenParseOutcome {
  void language;
  const trimmed = valueRaw.trim();
  if (trimmed === "") {
    return {
      conditions: [],
      errors: [tokenError("MISSING_VALUE", source, null, field)],
      chainedField: null,
    };
  }
  const alternatives = splitValueAlternatives(trimmed);
  const parsed = parseDateAtomic(field, alternatives, tokenNegated, language);
  if (!parsed.ok) {
    const suggestion =
      parsed.suggestion !== null && !parsed.suggestion.includes(":")
        ? `${field}:${parsed.suggestion}`
        : parsed.suggestion;
    return {
      conditions: [],
      errors: [
        tokenError(
          parsed.code,
          source,
          suggestion,
          field,
          dateErrorMark(source, trimmed, parsed.part),
        ),
      ],
      chainedField: null,
    };
  }
  void aliasUsed;
  const constraint: FieldConstraint = { type: "date", boxes: parsed.boxes };
  return {
    conditions: [
      makeCondition(
        field,
        constraint,
        parsed.negated,
        parsed.canonicalValue,
        source,
      ),
    ],
    errors: [],
    chainedField: field,
  };
}

function parseFieldValue(
  field: FilterFieldId,
  valueRaw: string,
  tokenNegated: boolean,
  source: SourceSpan,
  aliasUsed: string,
  language: FilterLanguage,
): TokenParseOutcome {
  const trimmed = valueRaw.trim();
  const valueMark = tokenValueSpan(source.raw, source.start);
  if (trimmed === "") {
    return {
      conditions: [],
      errors: [tokenError("MISSING_VALUE", source, null, field)],
      chainedField: null,
    };
  }
  const def = FIELD_BY_ID[field];
  if (
    (def.kind === "date" ||
      def.kind === "number" ||
      def.kind === "duration" ||
      def.kind === "recent" ||
      def.kind === "resolution") &&
    isSingleUnknownToken(trimmed, language)
  ) {
    return {
      conditions: [
        makeCondition(
          field,
          { type: "unknown" },
          tokenNegated,
          "unknown",
          source,
        ),
      ],
      errors: [],
      chainedField: null,
    };
  }
  if (def.kind === "date") {
    const innerColon = trimmed.indexOf(":");
    if (innerColon > 0) {
      const innerPrefix = trimmed.slice(0, innerColon).toLowerCase();
      const innerOp = lookupOperatorAlias(innerPrefix, language);
      if (innerOp === "after" || innerOp === "before") {
        const dateText = stripWrappingQuotes(
          trimmed.slice(innerColon + 1),
        ).text;
        const single = parseSingleFullDate(dateText);
        if (!single.ok) {
          const suggestion =
            single.suggestion === null
              ? null
              : `${field}:${innerPrefix}:${single.suggestion}`;
          return {
            conditions: [],
            errors: [
              tokenError(
                single.code,
                source,
                suggestion,
                field,
                dateErrorMark(source, trimmed, single.part),
              ),
            ],
            chainedField: null,
          };
        }
        const op = innerOp === "after" ? ">=" : "<=";
        const boxes = boxesForDateComparison(op, single.iso);
        if (!boxes.ok) {
          return {
            conditions: [],
            errors: [
              tokenError("INVALID_DATE", source, null, field, valueMark),
            ],
            chainedField: null,
          };
        }
        return {
          conditions: [
            makeCondition(
              field,
              { type: "date", boxes: boxes.boxes },
              tokenNegated,
              `${op}${single.iso}`,
              source,
            ),
          ],
          errors: [],
          chainedField: field,
        };
      }
    }
    return parseDateValueInternal(
      field,
      trimmed,
      tokenNegated,
      source,
      aliasUsed,
      language,
    );
  }
  if (def.kind === "recent") {
    if (looksLikeDateText(trimmed)) {
      return parseRecentDateValue(
        field,
        trimmed,
        tokenNegated,
        source,
        aliasUsed,
        language,
      );
    }
    const parsed = parseRecentAgeConstraint(trimmed);
    if (!parsed.ok) {
      const suggestion =
        parsed.code === "REVERSED_RANGE" && parsed.suggestion !== null
          ? `${field}:${parsed.suggestion}`
          : crossFieldSuggestion(field, stripQuotes(trimmed), language);
      return {
        conditions: [],
        errors: [tokenError(parsed.code, source, suggestion, field, valueMark)],
        chainedField: null,
      };
    }
    const constraint: FieldConstraint = {
      type: "recentAge",
      intervals: parsed.intervals,
    };
    return {
      conditions: [
        makeCondition(
          field,
          constraint,
          tokenNegated,
          parsed.canonicalValue,
          source,
        ),
      ],
      errors: [],
      chainedField: field,
    };
  }
  if (def.kind === "number" || def.kind === "duration") {
    const parsed = parseNumericConstraint(field, trimmed);
    if (!parsed.ok) {
      const suggestion =
        parsed.code === "REVERSED_RANGE" && parsed.suggestion !== null
          ? `${field}:${parsed.suggestion}`
          : crossFieldSuggestion(field, stripQuotes(trimmed), language);
      return {
        conditions: [],
        errors: [tokenError(parsed.code, source, suggestion, field, valueMark)],
        chainedField: null,
      };
    }
    const constraint: FieldConstraint = {
      type: "numeric",
      intervals: parsed.intervals,
    };
    return {
      conditions: [
        makeCondition(
          field,
          constraint,
          tokenNegated,
          parsed.canonicalValue,
          source,
        ),
      ],
      errors: [],
      chainedField: field,
    };
  }
  if (def.kind === "boolean" || def.kind === "capability") {
    const parsed = parseBooleanList(trimmed, language);
    if (parsed === null) {
      const firstAlt = splitValueAlternatives(trimmed)[0] ?? trimmed;
      const nearest = suggestValueReplacement(
        field,
        stripQuotes(firstAlt),
        language,
      );
      const suggestion =
        nearest !== null && parsedPlausible(nearest)
          ? `${field}:${nearest}`
          : crossFieldSuggestion(field, stripQuotes(firstAlt), language);
      return {
        conditions: [],
        errors: [
          tokenError("INVALID_VALUE", source, suggestion, field, valueMark),
        ],
        chainedField: null,
      };
    }
    const constraint: FieldConstraint = {
      type: "boolean",
      values: parsed.values,
    };
    return {
      conditions: [
        makeCondition(
          field,
          constraint,
          tokenNegated,
          parsed.canonical,
          source,
        ),
      ],
      errors: [],
      chainedField: null,
    };
  }
  if (def.kind === "resolution") {
    const alternatives = splitValueAlternatives(trimmed);
    const specs: ResolutionSpec[] = [];
    const canonicals: string[] = [];
    for (const alt of alternatives) {
      const cleaned = stripQuotes(alt).trim().toLowerCase();
      if (cleaned === "") {
        return invalidValueOutcome(field, trimmed, source, language);
      }
      const spec = parseResolutionValue(cleaned);
      if (spec === null)
        return invalidValueOutcome(field, trimmed, source, language);
      specs.push(spec);
      canonicals.push(canonicalResolutionValue(spec));
    }
    const constraint: FieldConstraint = { type: "resolution", specs };
    return {
      conditions: [
        makeCondition(
          field,
          constraint,
          tokenNegated,
          canonicals.join("|"),
          source,
        ),
      ],
      errors: [],
      chainedField: null,
    };
  }
  if (def.kind === "enum" || def.kind === "extension") {
    return parseEnumField(field, trimmed, tokenNegated, source, language);
  }
  // text fields
  const alternatives = splitValueAlternatives(trimmed);
  const values: string[] = [];
  const canonicalParts: string[] = [];
  for (const alt of alternatives) {
    const stripped = stripWrappingQuotes(alt);
    if (stripped.text === "")
      return invalidValueOutcome(field, trimmed, source, language);
    if (!stripped.quoted && isUnknownValue(stripped.text, language)) {
      values.push(UNKNOWN_TEXT_VALUE);
      canonicalParts.push("unknown");
      continue;
    }
    const normalized = normalizeText(stripped.text);
    if (normalized === "")
      return invalidValueOutcome(field, trimmed, source, language);
    values.push(normalized);
    const literal =
      normalized === "unknown"
        ? `"${normalized}"`
        : quoteCanonicalValue(normalized);
    canonicalParts.push(literal);
  }
  const constraint: FieldConstraint = { type: "text", values };
  return {
    conditions: [
      makeCondition(
        field,
        constraint,
        tokenNegated,
        canonicalParts.join("|"),
        source,
      ),
    ],
    errors: [],
    chainedField: null,
  };
}

function parsedPlausible(value: string): boolean {
  return /^[a-z0-9_-]+$/i.test(value);
}

function isSingleUnknownToken(
  valueRaw: string,
  language: FilterLanguage,
): boolean {
  const stripped = stripWrappingQuotes(valueRaw);
  if (stripped.quoted) return false;
  return isUnknownValue(stripped.text, language);
}

function invalidValueOutcome(
  field: FilterFieldId,
  rawValue: string,
  source: SourceSpan,
  language: FilterLanguage,
  suggestionOverride?: string | null,
): TokenParseOutcome {
  const firstAlt = splitValueAlternatives(rawValue)[0] ?? rawValue;
  const suggestion =
    suggestionOverride !== undefined
      ? suggestionOverride
      : crossFieldSuggestion(field, stripQuotes(firstAlt), language);
  return {
    conditions: [],
    errors: [
      tokenError(
        "INVALID_VALUE",
        source,
        suggestion,
        field,
        tokenValueSpan(source.raw, source.start),
      ),
    ],
    chainedField: null,
  };
}

function parseEnumField(
  field: FilterFieldId,
  rawValue: string,
  tokenNegated: boolean,
  source: SourceSpan,
  language: FilterLanguage,
): TokenParseOutcome {
  const alternatives = splitValueAlternatives(rawValue);
  const values: string[] = [];
  const canonicals: string[] = [];
  let allUnknown = true;
  for (const alt of alternatives) {
    const cleaned = stripQuotes(alt).trim();
    if (cleaned === "")
      return invalidValueOutcome(field, rawValue, source, language);
    if (isUnknownValue(cleaned, language)) {
      if (!values.includes("unknown")) values.push("unknown");
      canonicals.push("unknown");
      continue;
    }
    allUnknown = false;
    let canonical: string | null = null;
    switch (field) {
      case "type":
        canonical = canonicalTypeValue(cleaned, language);
        break;
      case "source":
        canonical = canonicalSourceValue(cleaned, language);
        break;
      case "scope":
        canonical = canonicalScopeValue(cleaned, language);
        break;
      case "quality":
        canonical = canonicalQualityValue(cleaned, language);
        break;
      default:
        canonical = null;
    }
    if (canonical === null || canonical === "unknown") {
      const nearest = suggestValueReplacement(field, cleaned, language);
      const suggestion =
        nearest !== null
          ? `${field}:${nearest}`
          : crossFieldSuggestion(field, cleaned, language);
      return invalidValueOutcome(field, rawValue, source, language, suggestion);
    }
    if (!values.includes(canonical)) values.push(canonical);
    canonicals.push(canonical);
  }
  void allUnknown;
  if (
    field === "quality" &&
    values.length > 0 &&
    values.every((v) => v === "unknown")
  ) {
    return {
      conditions: [
        makeCondition(
          field,
          { type: "enum", values },
          tokenNegated,
          "unknown",
          source,
        ),
      ],
      errors: [],
      chainedField: null,
    };
  }
  const constraint: FieldConstraint = { type: "enum", values };
  return {
    conditions: [
      makeCondition(
        field,
        constraint,
        tokenNegated,
        canonicals.join("|"),
        source,
      ),
    ],
    errors: [],
    chainedField: null,
  };
}

function parseAfterBefore(
  operator: "after" | "before",
  valueRaw: string,
  tokenNegated: boolean,
  source: SourceSpan,
  aliasUsed: string,
  language: FilterLanguage,
): TokenParseOutcome {
  const trimmed = valueRaw.trim();
  if (trimmed === "") {
    return {
      conditions: [],
      errors: [tokenError("MISSING_VALUE", source, null)],
      chainedField: null,
    };
  }
  const valueMark = tokenValueSpan(source.raw, source.start);
  let targetField: FilterFieldId = "modified";
  let dateText = trimmed;
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const fieldPrefix = trimmed.slice(0, colon);
    const looked = lookupFieldAlias(fieldPrefix, language);
    if (looked === null || !isDateField(looked)) {
      const nearest = didYouMeanAlias(fieldPrefix, language);
      const suggestion =
        nearest !== null && isDateFieldSafe(nearest, language)
          ? `${aliasUsed}:${nearest}:${trimmed.slice(colon + 1)}`
          : null;
      const valueStart = source.end - trimmed.length;
      return {
        conditions: [],
        errors: [
          tokenError("INVALID_VALUE", source, suggestion, undefined, {
            start: valueStart,
            end: valueStart + colon,
          }),
        ],
        chainedField: null,
      };
    }
    targetField = looked;
    dateText = trimmed.slice(colon + 1).trim();
  }
  const stripped = stripWrappingQuotes(dateText).text;
  const parsed = parseSingleFullDate(stripped);
  if (!parsed.ok) {
    let suggestion: string | null = null;
    if (parsed.suggestion !== null) {
      const suggestionDate = parseSingleFullDate(parsed.suggestion);
      if (suggestionDate.ok) {
        suggestion =
          targetField === "modified"
            ? `${aliasUsed}:${suggestionDate.iso}`
            : `${aliasUsed}:${targetField}:${suggestionDate.iso}`;
      }
    }
    return {
      conditions: [],
      errors: [
        tokenError(
          parsed.code,
          source,
          suggestion,
          undefined,
          dateErrorMark(source, trimmed, parsed.part),
        ),
      ],
      chainedField: null,
    };
  }
  const op = operator === "after" ? ">=" : "<=";
  const boxesResult = boxesForDateComparison(op, parsed.iso);
  if (!boxesResult.ok) {
    return {
      conditions: [],
      errors: [tokenError("INVALID_DATE", source, null, undefined, valueMark)],
      chainedField: null,
    };
  }
  const constraint: FieldConstraint = {
    type: "date",
    boxes: boxesResult.boxes,
  };
  const canonicalValue = `${op}${parsed.iso}`;
  return {
    conditions: [
      makeCondition(
        targetField,
        constraint,
        tokenNegated,
        canonicalValue,
        source,
      ),
    ],
    errors: [],
    chainedField: targetField,
  };
}

function isDateFieldSafe(alias: string, language: FilterLanguage): boolean {
  const field = lookupFieldAlias(alias, language);
  return field !== null && isDateField(field);
}

function parseConditionToken(
  token: RawToken,
  negated: boolean,
  body: string,
  language: FilterLanguage,
): TokenParseOutcome {
  const split = splitFieldValue(body);
  if (split === null) {
    return parseFreeTextToken(token, body, language);
  }
  const { prefix, value } = split;
  const source: SourceSpan = {
    raw: token.raw,
    start: token.start,
    end: token.end,
  };
  const lower = prefix.toLowerCase();
  const field = lookupFieldAlias(lower, language);
  const operator = lookupOperatorAlias(lower, language);

  const prefixMark = tokenPrefixSpan(token.raw, token.start);
  if (field === null && operator === null) {
    const diacriticBase = diacriticAliasBase(prefix, language);
    if (diacriticBase !== null) {
      const corrected = `${diacriticBase}:${value}`;
      return {
        conditions: [],
        errors: [
          tokenError(
            "DIACRITICS_NOT_ALLOWED",
            source,
            negated ? `-${corrected}` : corrected,
            undefined,
            prefixMark,
          ),
        ],
        chainedField: null,
      };
    }
    const nearest = didYouMeanAlias(prefix, language);
    const suggestion =
      nearest === null ? null : `${negated ? "-" : ""}${nearest}:${value}`;
    return {
      conditions: [],
      errors: [
        tokenError("UNKNOWN_FIELD", source, suggestion, undefined, prefixMark),
      ],
      chainedField: null,
    };
  }

  if (operator !== null) {
    if (operator === "contain" || operator === "notContain") {
      const parsedValue = stripWrappingQuotes(value);
      if (parsedValue.text === "") {
        return {
          conditions: [],
          errors: [tokenError("MISSING_VALUE", source, null)],
          chainedField: null,
        };
      }
      const text = normalizeText(parsedValue.text);
      if (text === "") {
        return {
          conditions: [],
          errors: [
            tokenError(
              "INVALID_VALUE",
              source,
              null,
              undefined,
              tokenValueSpan(token.raw, token.start),
            ),
          ],
          chainedField: null,
        };
      }
      const isNegated = (operator === "notContain") !== negated;
      const canonical = `${isNegated ? "-contain" : "contain"}:${quoteCanonicalValue(text)}`;
      const condition: ContainCondition = {
        type: "contain",
        text,
        negated: isNegated,
        canonical,
        source,
      };
      return { conditions: [condition], errors: [], chainedField: null };
    }
    if (operator === "missing") {
      const targetText = stripWrappingQuotes(value).text.trim();
      if (targetText === "") {
        return {
          conditions: [],
          errors: [tokenError("MISSING_VALUE", source, null)],
          chainedField: null,
        };
      }
      const target = lookupFieldAlias(targetText, language);
      if (target === null) {
        const nearest =
          diacriticAliasBase(targetText, language) ??
          nearestFieldAlias(targetText, language);
        const suggestion =
          nearest === null ? null : `${negated ? "-" : ""}missing:${nearest}`;
        const valueStart = source.end - value.length;
        const targetIndex = value.indexOf(targetText);
        const targetMark: ErrorMarkSpan = {
          start:
            targetIndex >= 0
              ? valueStart + targetIndex
              : source.end - targetText.length,
          end:
            targetIndex >= 0
              ? valueStart + targetIndex + targetText.length
              : source.end,
        };
        return {
          conditions: [],
          errors: [
            tokenError(
              targetText.includes(":") || targetText.includes("|")
                ? "INVALID_VALUE"
                : "UNKNOWN_FIELD",
              source,
              suggestion,
              undefined,
              targetMark,
            ),
          ],
          chainedField: null,
        };
      }
      const canonical = `${negated ? "-" : ""}missing:${target}`;
      const condition: MissingCondition = {
        type: "missing",
        field: target,
        negated,
        canonical,
        source,
      };
      return { conditions: [condition], errors: [], chainedField: null };
    }
    const opName = operator === "after" ? "after" : "before";
    return parseAfterBefore(opName, value, negated, source, lower, language);
  }

  if (field !== null) {
    return parseFieldValue(field, value, negated, source, lower, language);
  }
  return emptyOutcome();
}

function nearestFieldAlias(
  raw: string,
  language: FilterLanguage,
): string | null {
  const aliases = getLanguageAliases(language);
  const matches = didYouMean(
    raw,
    aliases.fieldAliasesList.map((entry, order) => ({
      value: entry.alias,
      label: entry.alias,
      order,
    })),
    maxEditDistance(raw.length),
  );
  return matches[0]?.label ?? null;
}

function parseFreeTextToken(
  token: RawToken,
  body: string,
  language: FilterLanguage,
): TokenParseOutcome {
  void language;
  const stripped = stripWrappingQuotes(body);
  const normalized = normalizeText(stripped.text);
  if (normalized === "") {
    return {
      conditions: [],
      errors: [
        tokenError(
          "INVALID_VALUE",
          {
            raw: token.raw,
            start: token.start,
            end: token.end,
          },
          null,
        ),
      ],
      chainedField: null,
    };
  }
  const source: SourceSpan = {
    raw: token.raw,
    start: token.start,
    end: token.end,
  };
  const needsQuotes = /[\s|,":-]/.test(normalized);
  const canonical = needsQuotes ? `"${escapeQuoted(normalized)}"` : normalized;
  return {
    conditions: [
      {
        type: "text",
        text: normalized,
        quoted: stripped.quoted,
        canonical,
        source,
      },
    ],
    errors: [],
    chainedField: null,
  };
}

function parseChainedToken(
  token: RawToken,
  negated: boolean,
  body: string,
  field: FilterFieldId,
  language: FilterLanguage,
): TokenParseOutcome {
  const source: SourceSpan = {
    raw: token.raw,
    start: token.start,
    end: token.end,
  };
  const def = FIELD_BY_ID[field];
  if (def.kind === "date") {
    return parseDateValueInternal(
      field,
      body,
      negated,
      source,
      field,
      language,
    );
  }
  if (def.kind === "recent") {
    if (looksLikeDateText(body)) {
      return parseRecentDateValue(
        field,
        body,
        negated,
        source,
        field,
        language,
      );
    }
    const parsed = parseRecentAgeConstraint(body);
    if (!parsed.ok) {
      return {
        conditions: [],
        errors: [tokenError(parsed.code, source, parsed.suggestion, field)],
        chainedField: null,
      };
    }
    return {
      conditions: [
        makeCondition(
          field,
          { type: "recentAge", intervals: parsed.intervals },
          negated,
          parsed.canonicalValue,
          source,
        ),
      ],
      errors: [],
      chainedField: field,
    };
  }
  if (def.kind === "number" || def.kind === "duration") {
    const parsed = parseNumericConstraint(field, body);
    if (!parsed.ok) {
      return {
        conditions: [],
        errors: [tokenError(parsed.code, source, parsed.suggestion, field)],
        chainedField: null,
      };
    }
    return {
      conditions: [
        makeCondition(
          field,
          { type: "numeric", intervals: parsed.intervals },
          negated,
          parsed.canonicalValue,
          source,
        ),
      ],
      errors: [],
      chainedField: field,
    };
  }
  return {
    conditions: [],
    errors: [tokenError("INVALID_VALUE", source, null, field)],
    chainedField: null,
  };
}

function isChainToken(body: string): boolean {
  return /^(<=|>=|!=|=|<|>)/.test(body);
}

/** True for tokens that start/continue a filter condition (never plain text). */
export function isFilterConditionToken(token: RawToken): boolean {
  if (token.quoted || token.raw.startsWith('"')) return false;
  const { body } = splitLeadingNegation(token.raw);
  if (isChainToken(body)) return true;
  return splitFieldValue(body) !== null;
}

/**
 * Counts condition tokens (field/operator/chained comparator) in an input.
 * Used to block starting a NEW field while an unresolved error exists without
 * blocking free text or edits to the existing token.
 */
export function countFilterConditionTokens(input: string): number {
  return tokenizeFilterInput(input).filter(isFilterConditionToken).length;
}

export function parseTokens(
  input: string,
  tokens: readonly RawToken[],
  language: FilterLanguage,
): { conditions: AppliedCondition[]; errors: FilterError[] } {
  void input;
  const conditions: AppliedCondition[] = [];
  const errors: FilterError[] = [];
  let chainedField: FilterFieldId | null = null;

  for (const token of tokens) {
    const split = splitLeadingNegation(token.raw);
    const { negated, body } = split;

    if (isChainToken(body) && !body.startsWith('"')) {
      if (chainedField === null) {
        errors.push(
          tokenError(
            "MISSING_FIELD",
            {
              raw: token.raw,
              start: token.start,
              end: token.end,
            },
            null,
          ),
        );
        continue;
      }
      const outcome = parseChainedToken(
        token,
        negated,
        body,
        chainedField,
        language,
      );
      conditions.push(...outcome.conditions);
      errors.push(...outcome.errors);
      chainedField = outcome.chainedField;
      continue;
    }

    // Free-text quoted token never enters condition parsing.
    if (token.raw.startsWith('"')) {
      const outcome = parseFreeTextToken(token, token.raw, language);
      conditions.push(...outcome.conditions);
      errors.push(...outcome.errors);
      chainedField = null;
      continue;
    }

    const hasColon = body.indexOf(":") > 0;
    if (!hasColon) {
      const outcome = parseFreeTextToken(token, token.raw, language);
      conditions.push(...outcome.conditions);
      errors.push(...outcome.errors);
      chainedField = null;
      continue;
    }

    const outcome = parseConditionToken(token, negated, body, language);
    conditions.push(...outcome.conditions);
    errors.push(...outcome.errors);
    chainedField = outcome.chainedField;
  }

  // Unclosed quote check.
  for (const token of tokens) {
    const quotes = (token.raw.match(/(?<!\\)"/g) ?? []).length;
    if (quotes % 2 === 1) {
      errors.push(
        tokenError(
          "UNSUPPORTED_SYNTAX",
          {
            raw: token.raw,
            start: token.start,
            end: token.end,
          },
          null,
        ),
      );
    }
  }
  return { conditions, errors };
}

export function parseFilter(
  input: string,
  options: ParseOptions,
): ParsedFilter {
  const language = options.language;
  const tokens = mergeUnitTokens(input, tokenizeFilterInput(input), language);
  const parsed = parseTokens(input, tokens, language);
  const consolidated = consolidateConditions(parsed.conditions, parsed.errors);
  const last = tokens[tokens.length - 1];
  const incompleteToken =
    last !== undefined && !endsWithWhitespace(input) ? last : null;
  return {
    input,
    language,
    conditions: consolidated.conditions,
    errors: consolidated.errors,
    incompleteToken,
  };
}
