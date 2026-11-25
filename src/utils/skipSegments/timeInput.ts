/**
 * Parsing/formatting of the segment editor's time fields.
 *
 * Users type durations the way a media player shows them (`1:23`,
 * `1:02:03`) and often type bare seconds (`83`) instead. The field must accept
 * both without a mode switch, because a segment editor is a quick in-and-out
 * interaction and an ambiguous format error is far more annoying than a lenient
 * parser.
 *
 * Failure is `null`, never a throw and never a silently-coerced number: the
 * caller keeps the field in an invalid state and shows the reason. Returning 0
 * for junk would let the user save a range they never typed.
 */

import { DURATION_TOLERANCE_SECONDS, MILLISECONDS_PER_SECOND } from "./logic";

/** Seconds in a minute: the rollover point for a `m:ss` field. */
export const SECONDS_PER_MINUTE = 60;

/** Minutes in an hour: the rollover point for an `h:mm:ss` field. */
export const MINUTES_PER_HOUR = 60;

/** Seconds in an hour, derived so the two rollover constants cannot disagree. */
export const SECONDS_PER_HOUR = SECONDS_PER_MINUTE * MINUTES_PER_HOUR;

/** One whole-number group of the colon-separated input (`83`, `1`, `02`). */
const TIME_GROUP_PATTERN = /^\d+$/;

function roundToMilliseconds(value: number): number {
  return Math.round(value * MILLISECONDS_PER_SECOND) / MILLISECONDS_PER_SECOND;
}

/**
 * Parse a user-typed time into seconds, or null when the text is not a valid
 * time (or is longer than the known duration).
 *
 * Accepted forms, after trimming surrounding whitespace: bare seconds (`83`),
 * bare seconds with a fraction (`83.5`), `m:ss` (`1:23`), `m:ss.s`
 * (`1:23.5`), and `h:mm:ss` / `h:mm:ss.s` (`1:02:03`, `1:02:03.25`).
 *
 * Rejected: empty/whitespace-only text, a leading `-` (segments live inside the
 * track), junk (`abc`, `1m23s`, `1.2.3`, exponent notation), empty groups
 * (`:`, `1:`, `:23`, `1::2`), more than three groups, a non-leading group of 60
 * or more (`1:75` is not a valid `m:ss`), and any result that is not finite.
 *
 * Only the non-leading groups are range-checked: the leading group is hours in a
 * three-group input and minutes in a two-group one, and hours have no bound.
 *
 * With a usable `duration` (finite, > 0) the result must also fit inside the
 * track, with `DURATION_TOLERANCE_SECONDS` of slack for float noise. An
 * unusable duration skips that check — the player may not know it yet.
 *
 * The result is rounded to millisecond precision so a typed value compares
 * exactly against a segment bound that went through the same rounding.
 */
export function parseTimeInput(text: string, duration?: number): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;

  const groups = trimmed.split(":");
  if (groups.length === 0 || groups.length > 3) return null;

  let totalSeconds = 0;
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    if (group === undefined) return null;

    const isLast = index === groups.length - 1;
    // Only the last group may carry a fraction: `1.5:30` is not a time.
    const parts = group.split(".");
    if (parts.length > (isLast ? 2 : 1)) return null;

    const whole = parts[0];
    const fraction = parts[1];
    if (whole === undefined || whole === "") return null;
    if (!TIME_GROUP_PATTERN.test(whole)) return null;
    if (fraction !== undefined && !TIME_GROUP_PATTERN.test(fraction))
      return null;

    const groupValue =
      fraction === undefined ? Number(whole) : Number(`${whole}.${fraction}`);
    if (!Number.isFinite(groupValue)) return null;

    // Every group except the LEADING one is a minutes/seconds field, which
    // rolls over at 60 — `1:75` is a typo, not "2:15", and silently
    // reinterpreting it would move the segment somewhere the user did not point
    // at. Only the leading group (bare seconds, or hours in an `h:mm:ss`) has no
    // upper bound.
    if (index > 0 && groupValue >= SECONDS_PER_MINUTE) return null;

    // Each group is worth 60^(groups remaining after it): the last group is
    // seconds, the one before it minutes, the one before that hours.
    const remainingGroups = groups.length - 1 - index;
    totalSeconds += groupValue * SECONDS_PER_MINUTE ** remainingGroups;
  }

  if (!Number.isFinite(totalSeconds)) return null;
  const rounded = roundToMilliseconds(totalSeconds);

  if (
    duration !== undefined &&
    Number.isFinite(duration) &&
    duration > 0 &&
    rounded > duration + DURATION_TOLERANCE_SECONDS
  ) {
    return null;
  }

  return rounded;
}

/**
 * Format seconds back into the editor's text form: `m:ss` under an hour,
 * `h:mm:ss` from an hour up. Trailing fields are zero-padded, the leading one is
 * not (`0:05`, `1:23`, `1:02:03`, `10:00:00`) — the exact shape `parseTimeInput`
 * accepts, so a value can be shown, edited and re-parsed without drift.
 *
 * Seconds are floored, matching how the player displays a position (a playhead
 * at 83.9s reads "1:23"). Non-finite and negative input return an empty string:
 * an empty field is the honest rendering of "no valid time", and it keeps the
 * editor from showing a made-up 0:00 that the user might save.
 */
export function formatTimeInput(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";

  const wholeSeconds = Math.floor(seconds);
  const hours = Math.floor(wholeSeconds / SECONDS_PER_HOUR);
  const minutes = Math.floor(
    (wholeSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE,
  );
  const remainingSeconds = wholeSeconds % SECONDS_PER_MINUTE;

  if (hours > 0) {
    const paddedMinutes = String(minutes).padStart(2, "0");
    const paddedSeconds = String(remainingSeconds).padStart(2, "0");
    return `${String(hours)}:${paddedMinutes}:${paddedSeconds}`;
  }
  const paddedSeconds = String(remainingSeconds).padStart(2, "0");
  return `${String(minutes)}:${paddedSeconds}`;
}
