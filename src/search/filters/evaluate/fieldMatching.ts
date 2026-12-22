import { boxSetContainsDate, datePartsFromTimestamp } from "../dates";
import { FIELD_BY_ID, UNKNOWN_TEXT_VALUE } from "../fields";
import { intervalSetContains } from "../intervals";
import type {
  FieldConstraint,
  FilterableItem,
  NormalizedCondition,
} from "../types";
import { DAY_MS } from "./constants";
import { isFieldUnknown } from "./fieldChecks";
import {
  finiteOrNull,
  readBooleanValue,
  readNumericValue,
  readQualityTags,
  readScope,
  readSourceToken,
  readTextCandidates,
  readTypeTokens,
  timestampMs,
} from "./itemReaders";
import { fromBool, triNot } from "./tri";
import type { Tri } from "./tri";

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

export function evaluateField(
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
