/**
 * The PiP window's playhead channel: the ONE `pip-state` field that moves on
 * every publish, delivered WITHOUT a React render.
 *
 * ## Why this exists
 *
 * The main window publishes `pip-state` ~4×/s while playing, and `currentTime`
 * is the only field that genuinely changes that often — chapters, skip
 * segments, title, duration, volume and every flag hold steady between real
 * events. Keeping the playhead in React state meant each of those publishes
 * allocated a new state object and re-rendered the whole floating window
 * (transport trio, both bars, the rail's chapter bands) four times a second,
 * for a change that is one number and one DOM write.
 *
 * This is the pattern the main window already uses: `SeekBar` subscribes to the
 * engine's `timeupdate` and writes the fill, the thumb, the clocks and the
 * `aria-*` attributes DOM-direct (`src/ui/components/SeekBar.tsx`). The PiP
 * document has no engine, so `pip-state` IS its `timeupdate`, and this is the
 * same subscription shape with the same write points.
 *
 * ## Why a value + subscription rather than a ref alone
 *
 * A bare ref cannot tell a consumer that it changed; consumers here must WRITE
 * something when it does (the bar's fill/buffer/aria, the clock's text). A
 * subscribe callback is the minimal way to say "it moved" without asking React
 * to reconcile — and it fires synchronously on `publish`, so a consumer that
 * mounts late (`subscribe` calls the current value once) is immediately correct
 * instead of showing 0:00 until the next publish.
 *
 * The channel owns NO React state: nothing here can schedule a render.
 */
export interface PipPlayhead {
  /** The latest published position, in seconds. Read at write time, never rendered. */
  read: () => number;
  /**
   * Call `listener` on every publish, starting with the current value.
   * Returns the unsubscribe. One registration per consumer mount.
   */
  subscribe: (listener: (time: number) => void) => () => void;
}

/** The writer half: owned by the `pip-state` bridge only. */
export interface PipPlayheadWriter extends PipPlayhead {
  /** Record one published position and notify every subscriber. */
  publish: (time: number) => void;
}

/**
 * Build one channel.
 *
 * Listeners are held in a `Set` so a double-subscribe (StrictMode's double
 * effect run, or a consumer that does not clean up) notifies each registration
 * exactly once instead of duplicating a listener. Iteration copies the set
 * first: a listener that unsubscribes itself (or a sibling) during the callback
 * must not mutate the set being iterated.
 *
 * A non-finite publish is ignored: the payload is validated by the caller, and
 * writing `NaN` into the fill/clock would be worse than leaving the previous
 * position on screen.
 */
export function createPipPlayhead(initial = 0): PipPlayheadWriter {
  let current = Number.isFinite(initial) ? initial : 0;
  const listeners = new Set<(time: number) => void>();

  return {
    read: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      listener(current);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (time) => {
      if (!Number.isFinite(time)) return;
      current = time;
      for (const listener of [...listeners]) listener(time);
    },
  };
}
