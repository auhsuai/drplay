import type { PipStatePayload } from "../../lib/pipWindow";

/**
 * The published state WITHOUT the playhead, which has its own channel.
 *
 * Typing it out (rather than leaving `currentTime` in and ignoring it) is what
 * makes "read the playhead from state" a compile error instead of a silent
 * stale read.
 */
export type PipViewState = Omit<Partial<PipStatePayload>, "currentTime">;

/**
 * One field's VALUE, reduced to something comparable across an IPC boundary.
 *
 * Scalars compare as themselves. Arrays are described by their contents (see
 * `describeWireValue`), because object identity does NOT survive the wire and
 * is therefore not a fact the receiver can use.
 */
function describeWireValue(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry: unknown) =>
    typeof entry === "object" && entry !== null ? { ...entry } : entry,
  );
}

/**
 * Whether applying `next` to `previous` would produce a DIFFERENT object in any
 * observable way — i.e. whether the publish carries anything new.
 *
 * ## Why CONTENT and not identity
 *
 * The publisher does reuse its flattened arrays between changes
 * (`usePipController`'s chapter cache), and identity comparison would be the
 * cheapest possible test — but it would be WRONG here. `pip-state` crosses the
 * Tauri IPC boundary, which **structured-clones** the payload: the receiver
 * gets brand-new arrays on every single publish, no matter how faithfully main
 * reused its own objects (the publisher says so itself: "identity CANNOT
 * survive structured clone"). A reference-only compare would therefore report
 * "changed" on every publish in the real app, and would only ever bail out in
 * jsdom, where the test hands the view main's own objects directly. That is the
 * worst kind of fix: green in tests, dead in production.
 *
 * The arrays on this wire are tiny and bounded (a handful of skip segments, a
 * chapter list, one or two buffer ranges — all capped in `usePipController`),
 * and this runs ~4/s on a window with no other work, so a value compare is
 * affordable where a per-publish re-render of the whole floating window is not.
 *
 * The merge is `{...previous, ...next}`, so a key ABSENT from `next` is carried
 * over unchanged; only the keys `next` actually carries can differ. Hence the
 * whole test is "every key of `next` already holds the same value".
 */
export function publishedStateIsUnchanged(
  previous: PipViewState,
  next: PipViewState,
): boolean {
  for (const key of Object.keys(next) as Array<keyof PipViewState>) {
    const previousValue = describeWireValue(previous[key]);
    const nextValue = describeWireValue(next[key]);
    if (!wireValuesEqual(previousValue, nextValue)) return false;
  }
  return true;
}

/**
 * Equality for the shallowly-described values above: scalars by `Object.is`,
 * arrays element-wise (one entry deep, which is all this wire has — every array
 * member is a flat record of numbers/strings).
 */
function wireValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left: unknown = a[index];
    const right: unknown = b[index];
    if (typeof left === "object" && left !== null) {
      if (!shallowRecordEqual(left, right)) return false;
      continue;
    }
    if (!Object.is(left, right)) return false;
  }
  return true;
}

/** One level deep, for a flat wire record (`{id,start,end,category}` etc.). */
function shallowRecordEqual(left: object, right: unknown): boolean {
  if (typeof right !== "object" || right === null) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (
      !Object.is(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      )
    ) {
      return false;
    }
  }
  return true;
}
