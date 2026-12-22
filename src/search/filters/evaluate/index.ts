import { FIELD_BY_ID, UNKNOWN_TEXT_VALUE } from "../fields";
import { boxSetContainsDate, datePartsFromTimestamp } from "../dates";
import { intervalSetContains } from "../intervals";
import { parseFilter } from "../parser";
import type {
  AppliedCondition,
  CompiledFilter,
  ContainCondition,
  EvaluationOptions,
  FieldConstraint,
  FilterEvaluationResult,
  FilterFieldId,
  FilterSetResult,
  FilterableItem,
  MissingCondition,
  NormalizedCondition,
  ParsedFilter,
  ParseOptions,
  TextCondition,
} from "../types";
import { DAY_MS } from "./constants";
import {
  finiteOrNull,
  normalizedString,
  readBooleanValue,
  readNumericValue,
  readQualityTags,
  readScope,
  readSourceToken,
  readTextCandidates,
  readTypeTokens,
  timestampMs,
} from "./itemReaders";
import { fromBool, triAnd, triNot } from "./tri";
import type { Tri } from "./tri";

function isFieldUnknown(
  item: FilterableItem,
  field: FilterFieldId,
  nowMs: number,
): boolean {
  switch (field) {
    case "type":
      return readTypeTokens(item) === null;
    case "source":
      return readSourceToken(item) === null;
    case "root":
      return readTextCandidates(item, "root") === null;
    case "scope":
      return !readScope(item).known;
    case "added":
      return datePartsFromTimestamp(item.addedAt) === null;
    case "modified":
      return datePartsFromTimestamp(item.modifiedAt) === null;
    case "size":
    case "duration":
    case "bitrate":
    case "bitdepth":
    case "samplerate":
    case "year":
    case "plays":
      return readNumericValue(item, field) === null;
    case "quality":
      return readQualityTags(item) === null;
    case "resolution":
      return (
        finiteOrNull(item.videoWidth) === null ||
        finiteOrNull(item.videoHeight) === null
      );
    case "codec":
      return readTextCandidates(item, "codec") === null;
    case "watched":
    case "cover":
    case "lyrics":
    case "subtitle":
    case "duplicate":
      return readBooleanValue(item, field) === null;
    case "recent": {
      const ms = timestampMs(item.lastPlayedAt);
      if (ms === null) return true;
      return !Number.isFinite((nowMs - ms) / DAY_MS);
    }
    case "artist":
    case "album":
    case "genre":
    case "path":
      return readTextCandidates(item, field) === null;
    default:
      return true;
  }
}

export function isFilterFieldUnknown(
  item: FilterableItem,
  field: FilterFieldId,
  nowMs: number = Date.now(),
): boolean {
  return isFieldUnknown(item, field, nowMs);
}

function isFieldMissing(
  item: FilterableItem,
  field: FilterFieldId,
  nowMs: number,
): boolean {
  if (field === "cover" || field === "lyrics" || field === "subtitle") {
    return readBooleanValue(item, field) !== true;
  }
  return isFieldUnknown(item, field, nowMs);
}

function matchesTextValues(
  condition: NormalizedCondition,
  constraint: Extract<FieldConstraint, { type: "text" }>,
  item: FilterableItem,
): Tri {
  const candidates = readTextCandidates(item, condition.field);
  const hasUnknown = constraint.values.includes(UNKNOWN_TEXT_VALUE);
  const literals = constraint.values.filter((v) => v !== UNKNOWN_TEXT_VALUE);
  if (candidates === null) {
    return hasUnknown ? "true" : "unknown";
  }
  const def = FIELD_BY_ID[condition.field];
  if (def.textMatch === "exact") {
    const matched = literals.some((value) => candidates.includes(value));
    return fromBool(matched);
  }
  const matched = candidates.some((candidate) =>
    literals.some((value) => candidate.includes(value)),
  );
  return fromBool(matched);
}

function matchesEnumConstraint(
  condition: NormalizedCondition,
  constraint: Extract<FieldConstraint, { type: "enum" }>,
  item: FilterableItem,
): Tri {
  const field = condition.field;
  const values = constraint.values;
  const hasUnknown = values.includes("unknown");
  const literals = values.filter((v) => v !== "unknown");

  if (field === "type") {
    const tokens = readTypeTokens(item);
    if (tokens === null) return hasUnknown ? "true" : "unknown";
    return fromBool(literals.some((v) => tokens.includes(v)));
  }
  if (field === "source") {
    const token = readSourceToken(item);
    if (token === null) return hasUnknown ? "true" : "unknown";
    return fromBool(literals.includes(token));
  }
  if (field === "scope") {
    const scope = readScope(item);
    if (!scope.known) return hasUnknown ? "true" : "unknown";
    return fromBool(literals.some((v) => scope.tokens.includes(v)));
  }
  if (field === "quality") {
    const tags = readQualityTags(item);
    if (tags === null) return hasUnknown ? "true" : "unknown";
    return fromBool(literals.some((v) => tags.includes(v)));
  }
  return "unknown";
}

function evaluateField(
  condition: NormalizedCondition,
  item: FilterableItem,
  nowMs: number,
): Tri {
  const constraint = condition.constraint;
  let base: Tri;

  if (constraint.type === "unknown") {
    base = fromBool(isFieldUnknown(item, condition.field, nowMs));
  } else {
    switch (condition.field) {
      case "type":
      case "source":
      case "scope":
      case "quality": {
        if (constraint.type !== "enum") return "unknown";
        base = matchesEnumConstraint(condition, constraint, item);
        break;
      }
      case "resolution": {
        if (constraint.type !== "resolution") return "unknown";
        const width = finiteOrNull(item.videoWidth);
        const height = finiteOrNull(item.videoHeight);
        if (width === null || height === null) {
          base = "unknown";
          break;
        }
        const matched = constraint.specs.some((spec) =>
          spec.kind === "minHeight"
            ? spec.height !== undefined && height >= spec.height
            : spec.width === width && spec.height === height,
        );
        base = fromBool(matched);
        break;
      }
      case "watched":
      case "cover":
      case "lyrics":
      case "subtitle":
      case "duplicate": {
        if (constraint.type !== "boolean") return "unknown";
        const value = readBooleanValue(item, condition.field);
        const hasUnknown = constraint.values.includes("unknown");
        if (value === null) {
          base = hasUnknown ? "true" : "unknown";
        } else {
          base = fromBool(constraint.values.includes(value ? "true" : "false"));
        }
        break;
      }
      case "artist":
      case "album":
      case "genre":
      case "path":
      case "root":
      case "codec": {
        if (constraint.type !== "text") return "unknown";
        base = matchesTextValues(condition, constraint, item);
        break;
      }
      case "size":
      case "duration":
      case "bitrate":
      case "bitdepth":
      case "samplerate":
      case "year":
      case "plays": {
        if (constraint.type !== "numeric") return "unknown";
        const value = readNumericValue(item, condition.field);
        base =
          value === null
            ? "unknown"
            : fromBool(intervalSetContains(constraint.intervals, value));
        break;
      }
      case "recent": {
        const played = timestampMs(item.lastPlayedAt);
        if (played === null) {
          base = "unknown";
          break;
        }
        if (constraint.type === "recentAge") {
          const ageDays = (nowMs - played) / DAY_MS;
          base = fromBool(intervalSetContains(constraint.intervals, ageDays));
        } else if (constraint.type === "date") {
          const parts = datePartsFromTimestamp(played);
          base =
            parts === null
              ? "unknown"
              : fromBool(
                  boxSetContainsDate(
                    constraint.boxes,
                    parts.year,
                    parts.month,
                    parts.day,
                  ),
                );
        } else {
          base = "unknown";
        }
        break;
      }
      case "added":
      case "modified": {
        if (constraint.type !== "date") return "unknown";
        const raw =
          condition.field === "added" ? item.addedAt : item.modifiedAt;
        const parts = datePartsFromTimestamp(raw);
        base =
          parts === null
            ? "unknown"
            : fromBool(
                boxSetContainsDate(
                  constraint.boxes,
                  parts.year,
                  parts.month,
                  parts.day,
                ),
              );
        break;
      }
      default:
        base = "unknown";
    }
  }
  return condition.negated ? triNot(base) : base;
}

function searchableTexts(item: FilterableItem): string[] {
  const texts: string[] = [];
  for (const raw of [item.name, item.title, item.artist, item.album]) {
    const normalized = normalizedString(raw);
    if (normalized !== null) texts.push(normalized);
  }
  return texts;
}

function evaluateTextCondition(
  condition: TextCondition,
  item: FilterableItem,
): Tri {
  const texts = searchableTexts(item);
  if (texts.length === 0) return "unknown";
  return fromBool(texts.some((text) => text.includes(condition.text)));
}

function evaluateContainCondition(
  condition: ContainCondition,
  item: FilterableItem,
): Tri {
  const texts = searchableTexts(item);
  if (texts.length === 0) return "unknown";
  const base = fromBool(texts.some((text) => text.includes(condition.text)));
  return condition.negated ? triNot(base) : base;
}

function evaluateMissingCondition(
  condition: MissingCondition,
  item: FilterableItem,
  nowMs: number,
): Tri {
  const base = fromBool(isFieldMissing(item, condition.field, nowMs));
  return condition.negated ? triNot(base) : base;
}

function evaluateCondition(
  condition: AppliedCondition,
  item: FilterableItem,
  nowMs: number,
): Tri {
  switch (condition.type) {
    case "text":
      return evaluateTextCondition(condition, item);
    case "contain":
      return evaluateContainCondition(condition, item);
    case "missing":
      return evaluateMissingCondition(condition, item, nowMs);
    case "field":
      return evaluateField(condition, item, nowMs);
  }
}

export function compileFilter(parsed: ParsedFilter): CompiledFilter {
  return {
    language: parsed.language,
    conditions: parsed.conditions,
    errors: parsed.errors,
    input: parsed.input,
  };
}

export function compileFilterInput(
  input: string,
  options: ParseOptions,
): CompiledFilter {
  return compileFilter(parseFilter(input, options));
}

export function evaluateCompiledFilter(
  compiled: CompiledFilter,
  item: FilterableItem,
  options?: EvaluationOptions,
): FilterEvaluationResult {
  const nowMs = options?.nowMs ?? Date.now();
  let result: Tri = "true";
  for (const condition of compiled.conditions) {
    result = triAnd(result, evaluateCondition(condition, item, nowMs));
    if (result === "false") break;
  }
  return {
    matched: result === "true",
    errors: compiled.errors,
    appliedConditions: compiled.conditions,
  };
}

export function evaluateFilter(
  parsed: ParsedFilter,
  item: FilterableItem,
  options?: EvaluationOptions,
): FilterEvaluationResult {
  return evaluateCompiledFilter(compileFilter(parsed), item, options);
}

export function matchesItem(
  parsed: ParsedFilter,
  item: FilterableItem,
  options?: EvaluationOptions,
): boolean {
  return evaluateFilter(parsed, item, options).matched;
}

export function evaluateFilterSet<T extends FilterableItem>(
  parsed: ParsedFilter,
  items: readonly T[],
  options?: EvaluationOptions,
): FilterSetResult<T> {
  const compiled = compileFilter(parsed);
  const matched: T[] = [];
  for (const item of items) {
    if (evaluateCompiledFilter(compiled, item, options).matched) {
      matched.push(item);
    }
  }
  return {
    matched,
    errors: compiled.errors,
    appliedConditions: compiled.conditions,
  };
}
