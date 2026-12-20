/**
 * The identity a chapter read needs, taken from the store's track.
 *
 * Narrower than `Track` so the read is provably independent of the stream URL,
 * the queue bookkeeping and anything else a track carries: chapters are a
 * property of the FILE, and only the file identity plus the two VERSION fields
 * (`size`, `modifiedTime`) that form the cache key are needed.
 */
export interface ChapterReadTrack {
  id: string;
  title: string;
  originalName?: string | undefined;
  size?: number | undefined;
  /**
   * The Drive row's `modifiedTime`, when the Track happened to carry one.
   *
   * It is here for the cache key ALONE (`[userEmail+trackId+fileSize+
   * modifiedTime]`): a re-encode that keeps the same byte count is otherwise
   * indistinguishable, and the previous file version's chapter ranges would be
   * served forever. Absent means "unknown", which the cache collapses onto one
   * key rather than refusing to cache.
   */
  modifiedTime?: string | undefined;
}

/**
 * Whether one early read produced an answer that is worth re-asking for later.
 *
 * `settled` — the read reached a verdict (a real list, or "this file has no
 * chapters"). Asking again in the same load would return the same thing.
 * `retry`   — it never got as far as asking (no proxy port yet) or hit a
 * transient failure. The one place that can still retry is `first-audio`, by
 * which point the proxy is certainly up.
 */
export type ChapterReadOutcome = "settled" | "retry";
