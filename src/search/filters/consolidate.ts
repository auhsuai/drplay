import { FIELD_BY_ID } from "./fields";
import {
  boxSetIsSatisfiable,
  complementBoxSet,
  intersectBoxSets,
} from "./dates";
import {
  ALL_NUMBERS,
  complementIntervalSet,
  intersectIntervalSets,
  intervalSetIsEmpty,
} from "./intervals";
import { makeError, tokenValueSpan } from "./errors";
import type {
  AppliedCondition,
  BooleanFilterValue,
  DateBox,
  FilterError,
  FilterFieldId,
  NormalizedCondition,
  NumericInterval,
} from "./types";

interface Consolidated {
  readonly conditions: readonly AppliedCondition[];
  readonly errors: readonly FilterError[];
}

function isLowerBoundOnly(intervals: readonly NumericInterval[]): boolean {
  return (
    intervals.length === 1 &&
    intervals[0] !== undefined &&
    intervals[0].high === null &&
    intervals[0].low !== null
  );
}

function isUpperBoundOnly(intervals: readonly NumericInterval[]): boolean {
  return (
    intervals.length === 1 &&
    intervals[0] !== undefined &&
    intervals[0].low === null &&
    intervals[0].high !== null
  );
}

function tighterLower(a: NumericInterval, b: NumericInterval): boolean {
  // True when a is tighter than b.
  if (a.low === null || b.low === null) return false;
  if (a.low !== b.low) return a.low > b.low;
  return !a.lowInclusive && b.lowInclusive;
}

function tighterUpper(a: NumericInterval, b: NumericInterval): boolean {
  if (a.high === null || b.high === null) return false;
  if (a.high !== b.high) return a.high < b.high;
  return !a.highInclusive && b.highInclusive;
}

function extractValuePart(canonical: string): { op: string; value: string } {
  const colon = canonical.indexOf(":");
  const fieldPart = canonical.slice(0, colon);
  const negated = fieldPart.startsWith("-");
  const valuePart = canonical.slice(colon + 1);
  const m = /^(<=|>=|!=|=|<|>)?(.*)$/.exec(valuePart);
  return {
    op: `${negated ? "-" : ""}${m?.[1] ?? ""}`,
    value: m?.[2] ?? valuePart,
  };
}

function contradictSuggestion(
  field: FilterFieldId,
  group: readonly NormalizedCondition[],
): string | null {
  if (group.length !== 2) return null;
  const [first, second] = group as [NormalizedCondition, NormalizedCondition];
  if (first.negated || second.negated) return null;
  const kind = first.kind;
  if (
    (kind === "number" || kind === "duration") &&
    first.constraint.type === "numeric" &&
    second.constraint.type === "numeric"
  ) {
    const lower = isLowerBoundOnly(first.constraint.intervals)
      ? first
      : isLowerBoundOnly(second.constraint.intervals)
        ? second
        : null;
    const upper = isUpperBoundOnly(first.constraint.intervals)
      ? first
      : isUpperBoundOnly(second.constraint.intervals)
        ? second
        : null;
    if (lower !== null && upper !== null && lower !== upper) {
      const lowerVal = extractValuePart(lower.canonical).value;
      const upperVal = extractValuePart(upper.canonical).value;
      return `${field}:>${upperVal} ${field}:<${lowerVal}`;
    }
    return null;
  }
  if (kind === "date") {
    const a = extractValuePart(first.canonical);
    const b = extractValuePart(second.canonical);
    const aBound =
      a.op === ">=" || a.op === ">"
        ? "lower"
        : a.op === "<=" || a.op === "<"
          ? "upper"
          : null;
    const bBound =
      b.op === ">=" || b.op === ">"
        ? "lower"
        : b.op === "<=" || b.op === "<"
          ? "upper"
          : null;
    if (aBound !== null && bBound !== null && aBound !== bBound) {
      const lower = aBound === "lower" ? a : b;
      const upper = aBound === "upper" ? a : b;
      return `${field}:>=${upper.value} ${field}:<=${lower.value}`;
    }
  }
  return null;
}

function dateSwapBound(
  canonical: string,
  field: FilterFieldId,
): { side: "lower" | "upper"; op: string; iso: string } | null {
  const prefix = `${field}:`;
  if (!canonical.startsWith(prefix)) return null;
  const rest = canonical.slice(prefix.length);
  const m = /^(>=|>|<=|<)(\d{4}-\d{2}-\d{2})$/.exec(rest);
  if (m === null) return null;
  const op = m[1] ?? "";
  return {
    side: op.startsWith(">") ? "lower" : "upper",
    op,
    iso: m[2] ?? "",
  };
}

export function consolidateConditions(
  conditions: readonly AppliedCondition[],
  errors: readonly FilterError[],
): Consolidated {
  const outConditions: AppliedCondition[] = [];
  const outErrors: FilterError[] = [...errors];

  // Deduplicate identical canonical conditions (keep first).
  const seenCanonical = new Set<string>();
  const deduped: AppliedCondition[] = [];
  for (const condition of conditions) {
    const key = `${condition.type}|${condition.canonical}`;
    if (seenCanonical.has(key)) continue;
    seenCanonical.add(key);
    deduped.push(condition);
  }

  const fieldConditions = deduped.filter(
    (c): c is NormalizedCondition => c.type === "field",
  );
  const groups = new Map<FilterFieldId, NormalizedCondition[]>();
  for (const condition of fieldConditions) {
    const list = groups.get(condition.field) ?? [];
    list.push(condition);
    groups.set(condition.field, list);
  }

  const removed = new Set<NormalizedCondition>();
  const groupErrorsByField = new Map<FilterFieldId, FilterError[]>();

  const flagContradiction = (
    field: FilterFieldId,
    group: readonly NormalizedCondition[],
  ): void => {
    const suggestion = contradictSuggestion(field, group);
    const errs: FilterError[] = [];
    for (const c of group) {
      removed.add(c);
      const mark = tokenValueSpan(c.source.raw, c.source.start);
      errs.push(
        makeError(
          "CONTRADICTION",
          c.source.raw,
          mark.start,
          mark.end,
          suggestion,
          field,
          c.source.start,
          c.source.end,
        ),
      );
    }
    groupErrorsByField.set(field, errs);
  };

  for (const [field, group] of groups) {
    if (group.length === 0) continue;
    const def = FIELD_BY_ID[field];
    if (
      def.kind === "number" ||
      def.kind === "duration" ||
      (def.kind === "recent" &&
        group.every(
          (c) =>
            c.constraint.type === "recentAge" ||
            c.constraint.type === "unknown",
        ))
    ) {
      const hasUnknownConstraint = group.some(
        (c) => c.constraint.type === "unknown",
      );
      if (hasUnknownConstraint) {
        const positiveUnknown = group.some(
          (c) => c.constraint.type === "unknown" && !c.negated,
        );
        const positiveSpecific = group.some(
          (c) => c.constraint.type !== "unknown" && !c.negated,
        );
        if (positiveUnknown && positiveSpecific) {
          flagContradiction(field, group);
        }
        continue;
      }
      let accepted: NumericInterval[] = [ALL_NUMBERS];
      for (const c of group) {
        if (
          c.constraint.type !== "numeric" &&
          c.constraint.type !== "recentAge"
        )
          continue;
        const set = c.negated
          ? complementIntervalSet(c.constraint.intervals)
          : c.constraint.intervals;
        accepted = intersectIntervalSets(accepted, set);
      }
      if (intervalSetIsEmpty(accepted)) {
        flagContradiction(field, group);
        continue;
      }
      // Tighten duplicate/dominated positive half-line bounds.
      let bestLower: NormalizedCondition | null = null;
      let bestLowerInterval: NumericInterval | null = null;
      let bestUpper: NormalizedCondition | null = null;
      let bestUpperInterval: NumericInterval | null = null;
      for (const c of group) {
        if (c.negated) continue;
        if (
          c.constraint.type !== "numeric" &&
          c.constraint.type !== "recentAge"
        )
          continue;
        if (isLowerBoundOnly(c.constraint.intervals)) {
          const iv = c.constraint.intervals[0];
          if (
            iv !== undefined &&
            (bestLowerInterval === null || tighterLower(iv, bestLowerInterval))
          ) {
            bestLower = c;
            bestLowerInterval = iv;
          }
        } else if (isUpperBoundOnly(c.constraint.intervals)) {
          const iv = c.constraint.intervals[0];
          if (
            iv !== undefined &&
            (bestUpperInterval === null || tighterUpper(iv, bestUpperInterval))
          ) {
            bestUpper = c;
            bestUpperInterval = iv;
          }
        }
      }
      for (const c of group) {
        if (c.negated) continue;
        if (
          c.constraint.type !== "numeric" &&
          c.constraint.type !== "recentAge"
        )
          continue;
        if (isLowerBoundOnly(c.constraint.intervals) && c !== bestLower)
          removed.add(c);
        else if (isUpperBoundOnly(c.constraint.intervals) && c !== bestUpper)
          removed.add(c);
      }
      continue;
    }

    if (def.kind === "boolean" || def.kind === "capability") {
      const universe: BooleanFilterValue[] = ["true", "false", "unknown"];
      let accepted = new Set<BooleanFilterValue>(universe);
      for (const c of group) {
        if (c.constraint.type !== "boolean") continue;
        const base = new Set<BooleanFilterValue>(c.constraint.values);
        const set = c.negated
          ? new Set<BooleanFilterValue>(universe.filter((v) => !base.has(v)))
          : base;
        accepted = new Set([...accepted].filter((v) => set.has(v)));
      }
      if (accepted.size === 0) flagContradiction(field, group);
      continue;
    }

    if (field === "source" || field === "scope") {
      const universe =
        field === "source"
          ? ["drive", "telegram", "shared", "unknown"]
          : ["library", "folder", "unknown"];
      let accepted = new Set(universe);
      for (const c of group) {
        if (c.constraint.type !== "enum") continue;
        const base = new Set(c.constraint.values);
        const set = c.negated
          ? new Set(universe.filter((v) => !base.has(v)))
          : base;
        accepted = new Set([...accepted].filter((v) => set.has(v)));
      }
      if (accepted.size === 0) flagContradiction(field, group);
      continue;
    }

    if (def.kind === "date") {
      const hasUnknownConstraint = group.some(
        (c) => c.constraint.type === "unknown",
      );
      if (hasUnknownConstraint) {
        const positiveUnknown = group.some(
          (c) => c.constraint.type === "unknown" && !c.negated,
        );
        const positiveSpecific = group.some(
          (c) => c.constraint.type !== "unknown" && !c.negated,
        );
        if (positiveUnknown && positiveSpecific) {
          flagContradiction(field, group);
        }
        continue;
      }
      let accepted: DateBox[] | null = null;
      for (const c of group) {
        if (c.constraint.type !== "date") continue;
        const set = c.negated
          ? complementBoxSet(c.constraint.boxes)
          : [...c.constraint.boxes];
        accepted = accepted === null ? set : intersectBoxSets(accepted, set);
        if (accepted.length === 0) break;
      }
      if (
        accepted === null ||
        accepted.length === 0 ||
        !boxSetIsSatisfiable(accepted)
      ) {
        flagContradiction(field, group);
        continue;
      }
      // Tighten duplicate continuous positive bounds (>=, <=).
      let bestLower: NormalizedCondition | null = null;
      let bestLowerIso = "";
      let bestUpper: NormalizedCondition | null = null;
      let bestUpperIso = "";
      for (const c of group) {
        if (c.negated) continue;
        const bound = dateSwapBound(c.canonical, field);
        if (bound === null) continue;
        if (bound.side === "lower") {
          if (bestLower === null || bound.iso > bestLowerIso) {
            bestLower = c;
            bestLowerIso = bound.iso;
          }
        } else if (bestUpper === null || bound.iso < bestUpperIso) {
          bestUpper = c;
          bestUpperIso = bound.iso;
        }
      }
      for (const c of group) {
        if (c.negated) continue;
        const bound = dateSwapBound(c.canonical, field);
        if (bound === null) continue;
        if (bound.side === "lower" && c !== bestLower) removed.add(c);
        if (bound.side === "upper" && c !== bestUpper) removed.add(c);
      }
    }
  }

  for (const condition of deduped) {
    if (condition.type === "field" && removed.has(condition)) continue;
    outConditions.push(condition);
  }
  for (const errs of groupErrorsByField.values()) outErrors.push(...errs);
  outErrors.sort(
    (a, b) =>
      a.start - b.start || a.end - b.end || a.code.localeCompare(b.code),
  );
  return { conditions: outConditions, errors: outErrors };
}
