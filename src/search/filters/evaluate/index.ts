import { parseFilter } from "../parser";
import type {
  CompiledFilter,
  EvaluationOptions,
  FilterEvaluationResult,
  FilterFieldId,
  FilterSetResult,
  FilterableItem,
  ParsedFilter,
  ParseOptions,
} from "../types";
import { evaluateCondition } from "./conditions";
import { isFieldUnknown } from "./fieldChecks";
import { triAnd } from "./tri";
import type { Tri } from "./tri";

export function isFilterFieldUnknown(
  item: FilterableItem,
  field: FilterFieldId,
  nowMs: number = Date.now(),
): boolean {
  return isFieldUnknown(item, field, nowMs);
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
