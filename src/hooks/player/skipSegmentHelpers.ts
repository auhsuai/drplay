import i18next from "i18next";
import type { PlayerUiToastVariant } from "../../player/playerUiBus";
import { emitPlayerUi } from "../../player/playerUiBus";
import {
  clampSegmentToDuration,
  findSegmentAt,
} from "../../utils/skipSegments/logic";
import { SKIP_CATEGORY_LABEL_KEYS } from "../../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipAction,
  SkipCategory,
  SkipCategoryActions,
} from "../../utils/skipSegments/types";

/**
 * Toast verbosity: a skip is routine, not a success worth celebrating, but the
 * project's player toast only ships two variants — "success" is the neutral one.
 */
export const SKIP_TOAST_VARIANT: PlayerUiToastVariant = "success";

/**
 * A duration the player can hand to the chapter reader, or undefined.
 *
 * `getDuration()` returns 0 until mpv has pushed a real `duration` property for
 * the load. Zero, a negative and a non-finite value are all "the caller does not
 * know yet", which must send the reader to the file's own `Info` rather than
 * computing the last chapter's `end` from a placeholder — an `end` of 0 would
 * make the final band vanish.
 */
export function usableDuration(duration: number): number | undefined {
  return Number.isFinite(duration) && duration > 0 ? duration : undefined;
}

/**
 * Bring one resolved segment inside the track's real duration.
 *
 * `repository` intentionally does not clamp (it has no duration): a folder
 * segment may have been authored against a longer file, and metadata can arrive
 * late. Two ranges are unusable here and are dropped instead of being stored in
 * a broken shape:
 * - the whole range lies at/after the track end — unreachable, and painting it
 *   would draw a marker past the rail;
 * - clamping emptied it (`end <= start`) — a zero-length "segment" can never be
 *   entered, so it would only add noise to the marker layer.
 *
 * Returns the SAME object when the range is already valid, so an unchanged
 * resolution costs no allocation.
 */
function fitToDuration(
  segment: ActiveSkipSegment,
  duration: number,
): ActiveSkipSegment | null {
  const usableDuration = Number.isFinite(duration) && duration > 0;
  const fitted = usableDuration
    ? clampSegmentToDuration(segment, duration)
    : segment;

  if (fitted.start >= fitted.end) return null;
  if (usableDuration && fitted.start >= duration) return null;
  if (fitted === segment) return segment;
  // `clampSegmentToDuration` narrows to the base type; the source tag is what
  // the UI needs to explain where an inherited segment came from.
  return { ...fitted, source: segment.source };
}

/** Clamp + filter a resolution into the list the player may act on. */
export function prepareSegments(
  active: readonly ActiveSkipSegment[],
  duration: number,
): ActiveSkipSegment[] {
  const prepared: ActiveSkipSegment[] = [];
  for (const segment of active) {
    const fitted = fitToDuration(segment, duration);
    if (fitted !== null) prepared.push(fitted);
  }
  return prepared;
}

/** Translate a segment's category for the toast, never showing a raw key. */
export function categoryLabel(category: SkipCategory): string {
  // The keys live in ONE place (`types.ts`) so a surface cannot spell them
  // differently. `defaultValue` is the key itself: the typed `t()` overload
  // needs it for a runtime-built key, and it makes a missing entry show up as
  // its key (visible) instead of an empty toast.
  const key = SKIP_CATEGORY_LABEL_KEYS[category];
  return i18next.t(key, { defaultValue: key });
}

/**
 * The action configured for a segment's category.
 *
 * A thin named read rather than an inline `actions[category]` at each site: the
 * tick consults it several times per event, and one name makes "what did the
 * user choose for THIS category" greppable. The map is a total `Record`, so
 * there is no missing-member case to defend against — a category without an
 * entry is unrepresentable, and hydration repairs storage against the defaults.
 */
function actionFor(
  actions: SkipCategoryActions,
  category: SkipCategory,
): SkipAction {
  return actions[category];
}

/**
 * The segment that a category set to `auto` covers at `time`, or null.
 *
 * The tick needs this BEFORE `decideAutoSkip` because the prompt path and the
 * auto path are now chosen per SEGMENT rather than once per app (the old global
 * `mode`). `decideAutoSkip` still owns every guard that decides WHETHER to jump
 * — this only answers "is the auto path even applicable here" — so the two
 * lists (`skippedIds`/`suppressedIds`) are checked here only to avoid asking a
 * question whose answer is already "no".
 */
export function pickAutoSegment(
  segments: readonly ActiveSkipSegment[],
  time: number,
  skippedIds: readonly string[],
  suppressedIds: readonly string[],
  actions: SkipCategoryActions,
): ActiveSkipSegment | null {
  const segment = findSegmentAt(segments, time);
  if (segment === null) return null;
  if (actionFor(actions, segment.category) !== "auto") return null;
  if (skippedIds.includes(segment.id)) return null;
  if (suppressedIds.includes(segment.id)) return null;
  return segment;
}

/**
 * Emit ONE toast per suppressed segment per load, when the playhead reaches it.
 *
 * The wording says WHAT happened and WHY (the file's own metadata is more
 * accurate), because the alternative — the user's band silently disappearing —
 * reads as the app losing their data.
 *
 * `explained` is the caller's per-LOAD set, passed in rather than captured so
 * this stays a plain function the tick can call without being re-created: the
 * tick runs ~5/s, so a per-tick toast is a burst, and a set that outlived a load
 * would swallow the explanation for the next track.
 *
 * Only segments whose category WOULD have acted fire the toast: a segment the
 * user turned `off` was never going to do anything, so explaining that metadata
 * outranks it would be noise about a non-event.
 *
 * Returns the (possibly grown) set, or the SAME set when nothing fired — the
 * caller stores it back only on a change, so the hot path allocates nothing on
 * the overwhelmingly common "already explained" tick.
 */
export function explainSuppressionAt(
  time: number,
  suppressed: readonly ActiveSkipSegment[],
  actions: SkipCategoryActions,
  explained: ReadonlySet<string>,
): ReadonlySet<string> {
  if (suppressed.length === 0) return explained;
  const segment = findSegmentAt(suppressed, time);
  if (segment === null) return explained;
  if (actionFor(actions, segment.category) === "off") return explained;
  if (explained.has(segment.id)) return explained;

  emitPlayerUi("toast", {
    variant: SKIP_TOAST_VARIANT,
    message: i18next.t("player.skip_segment.chapter_wins", {
      category: categoryLabel(segment.category),
    }),
  });

  const next = new Set(explained);
  next.add(segment.id);
  return next;
}
