import { boxesForDateComparison, parseDateSpec } from "../dates";
import { splitValueAlternatives, stripQuotes } from "../numeric";
import {
  dateErrorMark,
  makeCondition,
  tokenError,
  type TokenParseOutcome,
} from "./outcome";
import type {
  DateBox,
  FieldConstraint,
  FilterFieldId,
  FilterLanguage,
  SourceSpan,
} from "../types";

export function parseRecentDateValue(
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

export function looksLikeDateText(value: string): boolean {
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

export function parseDateValueInternal(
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
