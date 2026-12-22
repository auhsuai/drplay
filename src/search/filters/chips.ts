import { consolidateConditions } from "./consolidate";
import {
  endsWithWhitespace,
  mergeUnitTokens,
  parseFilter,
  parseTokens,
  tokenizeFilterInput,
} from "./parser";
import type {
  AppliedCondition,
  ChipsState,
  FilterChip,
  FilterError,
  ParseOptions,
} from "./types";

function conditionChip(
  id: string,
  text: string,
  condition: AppliedCondition | null,
  error: FilterError | null,
): FilterChip {
  return { id, text, condition, error };
}

export function parseFilterChips(
  input: string,
  options: ParseOptions,
): ChipsState {
  const tokens = mergeUnitTokens(
    input,
    tokenizeFilterInput(input),
    options.language,
  );
  const last = tokens[tokens.length - 1];
  const pendingToken =
    last !== undefined && !endsWithWhitespace(input) ? last : null;
  const committed = pendingToken === null ? tokens : tokens.slice(0, -1);
  const prefixEnd = pendingToken === null ? input.length : pendingToken.start;
  const committedInput = input.slice(0, prefixEnd).trimEnd();
  const parsed = parseTokens(committedInput, committed, options.language);
  const consolidated = consolidateConditions(parsed.conditions, parsed.errors);

  const chips: FilterChip[] = [];
  let index = 0;
  for (const token of committed) {
    const condition = consolidated.conditions.find(
      (c) => c.source.start === token.start && c.source.end === token.end,
    );
    if (condition !== undefined) {
      chips.push(
        conditionChip(
          `chip-${String(index)}`,
          condition.canonical,
          condition,
          null,
        ),
      );
      index++;
      continue;
    }
    const error = consolidated.errors.find(
      (e) => e.replaceStart === token.start && e.replaceEnd === token.end,
    );
    if (error !== undefined) {
      chips.push(
        conditionChip(`chip-${String(index)}`, token.raw, null, error),
      );
      index++;
    }
  }
  return {
    chips,
    pendingText: pendingToken?.raw ?? "",
    errors: consolidated.errors,
  };
}

export function chipsFromConditions(
  conditions: readonly AppliedCondition[],
): FilterChip[] {
  return conditions.map((condition, index) =>
    conditionChip(
      `chip-${String(index)}`,
      condition.canonical,
      condition,
      null,
    ),
  );
}

export function serializeChips(
  chips: readonly FilterChip[],
  pendingText = "",
): string {
  const chipText = chips.map((chip) => chip.text).join(" ");
  const pending = pendingText;
  if (chipText === "") return pending;
  if (pending === "") return chipText;
  return `${chipText} ${pending}`;
}

export function removeChip(
  chips: readonly FilterChip[],
  id: string,
): FilterChip[] {
  return chips.filter((chip) => chip.id !== id);
}

export function editChip(
  chips: readonly FilterChip[],
  id: string,
  newText: string,
  options: ParseOptions,
): FilterChip[] {
  const parsed = parseFilter(newText.trim(), options);
  return chips.map((chip) => {
    if (chip.id !== id) return chip;
    if (parsed.errors.length > 0 || parsed.conditions.length === 0) {
      return {
        ...chip,
        text: newText,
        condition: null,
        error: parsed.errors[0] ?? null,
      };
    }
    if (parsed.conditions.length === 1) {
      const only = parsed.conditions[0];
      if (only !== undefined) {
        return { ...chip, text: only.canonical, condition: only, error: null };
      }
    }
    return {
      ...chip,
      text: parsed.conditions.map((c) => c.canonical).join(" "),
      condition: null,
      error: null,
    };
  });
}

export function replaceSpan(
  input: string,
  start: number,
  end: number,
  replacement: string,
): { readonly value: string; readonly cursorPos: number } {
  const safeStart = Math.max(0, Math.min(start, input.length));
  const safeEnd = Math.max(safeStart, Math.min(end, input.length));
  const value = `${input.slice(0, safeStart)}${replacement}${input.slice(safeEnd)}`;
  return { value, cursorPos: safeStart + replacement.length };
}
