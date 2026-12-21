import type { ActiveSkipSegment, SkipAction, SkipCategoryActions, SkipSegment, SkipSegmentScope } from "./types";
import type { SkipCandidateInput } from "./logic";

export let idSequence = 0;

export function makeSegment(overrides: Partial<SkipSegment> = {}): SkipSegment {
  idSequence += 1;
  const scope: SkipSegmentScope = { kind: "file", trackId: "track-1" };
  return {
    id: `seg-${String(idSequence)}`,
    scope,
    start: 0,
    end: 10,
    category: "intro",
    enabled: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

export function makeActive(overrides: Partial<SkipSegment> = {}): ActiveSkipSegment {
  return { ...makeSegment(overrides), source: "file" };
}

export function allActions(action: SkipAction = "auto"): SkipCategoryActions {
  return {
    intro: action,
    outro: action,
    recap: action,
    sponsor: action,
    preview: action,
    other: action,
  };
}

export function makeInput(
  overrides: Partial<SkipCandidateInput> = {},
): SkipCandidateInput {
  return {
    time: 10,
    previousTime: 9.6,
    duration: 300,
    isPlaying: true,
    isFirstTick: false,
    skippedIds: [],
    suppressedIds: [],
    categoryActions: allActions(),
    ...overrides,
  };
}

export function idsOf(segments: readonly SkipSegment[]): string[] {
  return segments.map((segment) => segment.id);
}
