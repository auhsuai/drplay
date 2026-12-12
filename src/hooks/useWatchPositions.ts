import { useEffect, useMemo, useState } from "react";
import { captureError } from "../utils/errorLog";
import { getWatchPositions } from "../utils/history";
import type { WatchPosition } from "../utils/history";

const WATCH_POSITIONS_MODULE = "useWatchPositions";

// Shared empty result for "nothing to read". A frozen-by-convention constant,
// never mutated, so returning it cannot re-render anything.
const EMPTY_WATCH_POSITIONS: ReadonlyMap<string, WatchPosition> = new Map();

// Separator for the id-set signature. NUL cannot appear in a Drive file id, so
// no two distinct id lists can ever produce the same signature.
const SIGNATURE_SEPARATOR = "\u0000";

// Content equality of two position maps. Used to keep the SAME map instance
// when a bulk read answers what state already holds (the common "nothing has a
// position" case): publishing an identical new Map would re-render every card
// for no visible change.
function sameWatchPositions(
  a: ReadonlyMap<string, WatchPosition>,
  b: ReadonlyMap<string, WatchPosition>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, next] of b) {
    const prev = a.get(id);
    if (
      prev === undefined ||
      prev.watchPosition !== next.watchPosition ||
      prev.watchDuration !== next.watchDuration
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The stored playhead of every id in `trackIds`, read with ONE bulk IndexedDB
 * call per distinct id set.
 *
 * The read is keyed on the SET of ids, not on the array identity: a library
 * view re-renders constantly (liveQuery answers, selection, hover) and hands
 * over a freshly built array each time, so depending on the array would mean an
 * IDB read on every render. The signature is deduped + sorted, which makes two
 * arrays carrying the same ids equal — the effect then simply does not re-run.
 *
 * Returns an empty map when there is nothing to read (empty list) and while the
 * read is in flight. `getWatchPositions` already swallows its own failures; the
 * `.catch` here is a last-resort guard so an unexpected rejection cannot become
 * an unhandled rejection in a view.
 */
export function useWatchPositions(
  trackIds: readonly string[],
): ReadonlyMap<string, WatchPosition> {
  const signature = useMemo(
    () =>
      [...new Set(trackIds.filter((id) => id !== ""))]
        .sort()
        .join(SIGNATURE_SEPARATOR),
    [trackIds],
  );
  const [positions, setPositions] = useState<
    ReadonlyMap<string, WatchPosition>
  >(() => new Map());

  useEffect(() => {
    // An empty id set has nothing to read and nothing to publish: the render
    // below returns the shared empty map instead of writing state.
    if (signature === "") return;

    // Guards both unmount and a signature change mid-read: a late answer from
    // the previous id set must never overwrite the current one.
    let cancelled = false;

    void getWatchPositions(signature.split(SIGNATURE_SEPARATOR))
      .then((next) => {
        if (cancelled) return;
        // Keep the existing instance when the answer is unchanged, so a list
        // with no stored positions does not re-render once per mount.
        setPositions((prev) => (sameWatchPositions(prev, next) ? prev : next));
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        // Not expected (the reader returns an empty map instead of throwing),
        // but a broken read must degrade to "no bars", never to a crash.
        void captureError({
          level: "error",
          source: WATCH_POSITIONS_MODULE,
          message: `watch-positions-read-failed:${e instanceof Error ? e.name : "unknown"}`,
        });
        setPositions(new Map());
      });

    return () => {
      cancelled = true;
    };
  }, [signature]);

  // An empty list can only ever mean "no bars" — no stale map may leak into it.
  return signature === "" ? EMPTY_WATCH_POSITIONS : positions;
}
