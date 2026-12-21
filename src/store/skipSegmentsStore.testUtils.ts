import { SKIP_CATEGORY_ORDER } from "../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipAction,
} from "../utils/skipSegments/types";
import { useSkipSegmentsStore } from "./skipSegmentsStore";

/** Every category on `auto`, the shipped default. */
export function shippedActions(): Record<string, SkipAction> {
  const actions: Record<string, SkipAction> = {};
  for (const category of SKIP_CATEGORY_ORDER) actions[category] = "auto";
  return actions;
}

export function segment(
  overrides: Partial<ActiveSkipSegment> = {},
): ActiveSkipSegment {
  return {
    id: "seg-1",
    scope: { kind: "file", trackId: "track-1" },
    start: 10,
    end: 20,
    category: "intro",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    source: "file",
    ...overrides,
  };
}

export function state() {
  return useSkipSegmentsStore.getState();
}
