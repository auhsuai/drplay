import type {
  AppliedCondition,
  ContainCondition,
  FilterableItem,
  MissingCondition,
  TextCondition,
} from "../types";
import { isFieldMissing } from "./fieldChecks";
import { evaluateField } from "./fieldMatching";
import { normalizedString } from "./itemReaders";
import { fromBool, triNot } from "./tri";
import type { Tri } from "./tri";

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

export function evaluateCondition(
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
