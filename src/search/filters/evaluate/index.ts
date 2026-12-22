import { parseFilter } from "../parser";
import type {
  AppliedCondition,
  CompiledFilter,
  ContainCondition,
  EvaluationOptions,
  FilterEvaluationResult,
  FilterFieldId,
  FilterSetResult,
  FilterableItem,
  MissingCondition,
  ParsedFilter,
  ParseOptions,
  TextCondition,
} from "../types";
import { isFieldMissing, isFieldUnknown } from "./fieldChecks";
import { evaluateField } from "./fieldMatching";
import { normalizedString } from "./itemReaders";
import { fromBool, triAnd, triNot } from "./tri";
import type { Tri } from "./tri";

export function isFilterFieldUnknown(
  item: FilterableItem,
  field: FilterFieldId,
  nowMs: number = Date.now(),
): boolean {
  return isFieldUnknown(item, field, nowMs);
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
