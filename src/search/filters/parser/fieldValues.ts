import { normalizeText } from "../../../utils/normalizeText";
import { boxesForDateComparison, parseSingleFullDate } from "../dates";
import { tokenValueSpan } from "../errors";
import {
  FIELD_BY_ID,
  lookupOperatorAlias,
  UNKNOWN_TEXT_VALUE,
} from "../fields";
import {
  parseNumericConstraint,
  parseRecentAgeConstraint,
  splitValueAlternatives,
  stripQuotes,
} from "../numeric";
import {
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
import {
  looksLikeDateText,
  parseDateValueInternal,
  parseRecentDateValue,
} from "./dates";
import {
  dateErrorMark,
  invalidValueOutcome,
  isSingleUnknownToken,
  makeCondition,
  parseBooleanList,
  parsedPlausible,
  tokenError,
  type TokenParseOutcome,
} from "./outcome";
import { stripWrappingQuotes } from "./tokenizer";
import type {
  FieldConstraint,
  FilterFieldId,
  FilterLanguage,
  ResolutionSpec,
  SourceSpan,
} from "../types";

export function parseFieldValue(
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
