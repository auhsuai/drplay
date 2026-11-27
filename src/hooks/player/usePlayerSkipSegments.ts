/**
 * The player-side enforcer for "skip segments".
 *
 * Mounted ONCE from `usePlayer`, next to `usePlayerPlaybackPolicy`, so the
 * feature works without any UI being mounted (PlayerBar, NowPlaying and PiP all
 * read the same store).
 *
 * Four responsibilities, kept apart on purpose:
 * 1. LOAD — resolve the segments of the current track whenever the track (or the
 *    stored rows) change, and clamp them into the track's duration.
 * 2. READ CHAPTERS — as soon as the load has a proxy port, NOT at `first-audio`.
 *    The read is ~5 KB over a proxy that is already streaming hundreds of KB/s,
 *    so deferring it past the first decoded frame bought nothing and cost the
 *    user seconds: the bands arrived long after the picture did. The read
 *    re-resolves the segments because chapter metadata OUTRANKS the user's own
 *    rows (Part D).
 * 3. DECIDE — on every `timeupdate`, either jump (a category on `auto`) or offer
 *    the prompt (a category on `ask`). The decision itself lives in `logic.ts`;
 *    this file only performs the side effects.
 * 4. ACT — `skipPromptNow` (Enter / the pill) and `dismissPrompt` (its ✕) are
 *    plain module functions, callable from a keyboard command or a DOM event
 *    handler that has no React context.
 *
 * ## Why the read is early but the PROMPT is still late
 *
 * These are two different gates and only one of them moved. Reading chapters is
 * decoration: it paints bands the instant they are known. OFFERING a skip is an
 * action, and an action on a guess is a bug — `timeupdate` has two sources
 * (mpv's real push and the interpolator's synthetic tick), so the hook waits for
 * `first-audio`, the engine's own proof that real audio flowed for THIS load,
 * exactly as before. Do not "optimise" that gate away: it is what keeps a
 * half-loaded track from seeking itself.
 *
 * The `timeupdate` handler is a hot path (~5/s): it reads the configuration from
 * refs (written by a single store subscription) and allocates nothing beyond
 * what the store write itself needs.
 */

import { useEffect, useRef } from "react";
import i18next from "i18next";
import { AudioController } from "../../lib/AudioController";
import { isForeignTrackEvent } from "../../lib/audioNativeEvents";
import { usePlayerStore } from "../../store/playerStore";
import { useSkipSegmentsStore } from "../../store/skipSegmentsStore";
import type { PlayerUiToastVariant } from "../../player/playerUiBus";
import { emitPlayerUi } from "../../player/playerUiBus";
import { captureError } from "../../utils/errorLog";
import {
  containerHintForTrack,
  loadChaptersForTrack,
} from "../../utils/chapters/reader";
import type { ClassifiedChapter } from "../../utils/chapters/types";
import {
  clampSegmentToDuration,
  decideAutoSkip,
  findSegmentAt,
  resolvePromptSegment,
} from "../../utils/skipSegments/logic";
import {
  SKIP_SEGMENTS_CHANGED_EVENT,
  resolveSegmentsForTrack,
} from "../../utils/skipSegments/repository";
import { SKIP_CATEGORY_LABEL_KEYS } from "../../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipAction,
  SkipCategory,
  SkipCategoryActions,
} from "../../utils/skipSegments/types";

const SOURCE = "skipSegments/player";

/**
 * Toast verbosity: a skip is routine, not a success worth celebrating, but the
 * project's player toast only ships two variants — "success" is the neutral one.
 */
const SKIP_TOAST_VARIANT: PlayerUiToastVariant = "success";

/**
 * The identity a chapter read needs, taken from the store's track.
 *
 * Narrower than `Track` so the read is provably independent of the stream URL,
 * the queue bookkeeping and anything else a track carries: chapters are a
 * property of the FILE, and only the file identity plus the two VERSION fields
 * (`size`, `modifiedTime`) that form the cache key are needed.
 */
interface ChapterReadTrack {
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
type ChapterReadOutcome = "settled" | "retry";

/**
 * A duration the player can hand to the chapter reader, or undefined.
 *
 * `getDuration()` returns 0 until mpv has pushed a real `duration` property for
 * the load. Zero, a negative and a non-finite value are all "the caller does not
 * know yet", which must send the reader to the file's own `Info` rather than
 * computing the last chapter's `end` from a placeholder — an `end` of 0 would
 * make the final band vanish.
 */
function usableDuration(duration: number): number | undefined {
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
function prepareSegments(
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
function categoryLabel(category: SkipCategory): string {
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
 * Dismiss the offered prompt WITHOUT skipping (the pill's ✕).
 *
 * Records a suppression, exactly like a dismissal must: the user said "not this
 * one", so the range must not be offered again for this load. Distinct from
 * skipping, which also seeks and marks the segment consumed.
 */
export function dismissPrompt(): void {
  const state = useSkipSegmentsStore.getState();
  const prompt = state.activePrompt;
  if (prompt === null) return;
  state.suppress(prompt.id);
  state.setPrompt(null);
}

/**
 * Skip the segment the manual-mode prompt is offering (M2).
 *
 * Module-level so BOTH the Enter command and the pill's click handler can call
 * it without a React context. A no-op without a prompt: the caller cannot know
 * whether a prompt is open (Enter is a global chord), and a stray call must
 * never move the playhead.
 */
export function skipPromptNow(): void {
  const state = useSkipSegmentsStore.getState();
  const prompt = state.activePrompt;
  if (prompt === null) return;

  AudioController.getInstance().seek(prompt.end);
  // Marked as skipped for the same reason auto mode does: one jump per segment
  // per load (A2), so returning into the range does not skip it again.
  state.markSkipped(prompt.id);
  state.setPrompt(null);
}

export function usePlayerSkipSegments(): void {
  const audio = AudioController.getInstance();

  // Only identity is watched: re-resolving on every `currentTrack` object change
  // would fire on a streamUrl refresh or a resume-time write.
  const trackId = usePlayerStore((state) => state.currentTrack?.id ?? null);
  const parentId = usePlayerStore((state) => state.currentTrack?.parentId);

  /**
   * Latest configuration for the `timeupdate` handler, which is created once.
   * Written by ONE store subscription created at mount, so the handler always
   * sees the current values instead of whatever the mounting render captured.
   * `skippedIds`/`suppressedIds`/`isPlaying` are NOT mirrored here: they change
   * between ticks and are read from the stores at tick time.
   */
  const segmentsRef = useRef<readonly ActiveSkipSegment[]>([]);
  const actionsRef = useRef<SkipCategoryActions | null>(null);
  /**
   * Chapters already read for the CURRENT track.
   *
   * A ref, not store state: the resolution effect needs them to re-apply
   * precedence without re-reading, and the tick handler needs the suppressed
   * list. The published copy lives in the store for the UI (rail bands + the
   * tooltip title).
   *
   * It is also the identity the resolution effect compares against to notice
   * that a read landed while it was resolving (see `load` below): the early read
   * now races the DB read by design, so "did my input change under me" has to be
   * answerable.
   */
  const chaptersRef = useRef<readonly ClassifiedChapter[]>([]);
  /**
   * The one retry the early chapter read is allowed, armed only when the load
   * had no proxy port (or hit a transient failure).
   *
   * `first-audio` is the engine's proof that the stream is live, so it is also
   * the moment the proxy is certainly up — the natural place to re-ask once. It
   * is deliberately a ref holding a THUNK: the handler that must run it is
   * created once (deps `[audio]`), while the track it belongs to changes.
   */
  const retryChapterReadRef = useRef<(() => void) | null>(null);
  /**
   * Segments already explained by a toast this load.
   *
   * Per LOAD, not per tick: the tick runs ~5/s and a user sitting inside a
   * suppressed intro would otherwise get the same toast five times a second.
   */
  const explainedSuppressedRef = useRef<ReadonlySet<string>>(new Set());
  /** Playhead of the previous tick; NaN until the first tick of a load. */
  const previousTimeRef = useRef(Number.NaN);
  /** True until the first tick after a load (A3: a resume may enter a range). */
  const firstTickRef = useRef(true);

  // Preferences live in localStorage; read them once, before any tick can use a
  // stale default. Idempotent, so a StrictMode double-mount is harmless.
  useEffect(() => {
    useSkipSegmentsStore.getState().hydratePreferences();
  }, []);

  // One subscription for the lifetime of the mount: it runs synchronously on
  // every store write, so a tick that lands between two renders cannot read a
  // half-updated snapshot.
  useEffect(() => {
    const sync = () => {
      const snapshot = useSkipSegmentsStore.getState();
      segmentsRef.current = snapshot.segments;
      actionsRef.current = snapshot.categoryActions;
    };
    sync();
    return useSkipSegmentsStore.subscribe(sync);
  }, []);

  /**
   * Resolve the segments of the current track, and re-resolve whenever the
   * stored rows change (an edit, a delete, a sync pull) or a chapter read lands.
   *
   * The await can outlive the track: a resolution started for track A must not
   * publish into track B, which would skip the wrong ranges on the wrong file.
   * Both guards are needed — `cancelled` covers the effect teardown, the loaded
   * id covers the (legal) case where the same effect is still current but the
   * store was reset by a concurrent load.
   *
   * Chapters are passed IN (`chaptersRef`): the read now starts at LOAD time and
   * races this DB read, so either order is legitimate. Both are handled:
   * - the read lands first → this resolution already sees the chapters;
   * - the DB read lands first → it publishes the user's segments (so they work
   *   from the first byte) and the read's own `SKIP_SEGMENTS_CHANGED_EVENT`
   *   re-runs this function with the chapters in hand, applying precedence.
   * The `inputChapters` comparison below closes the remaining gap: a read that
   * landed WHILE the DB read was in flight would otherwise be reverted by the
   * stale answer that is about to arrive.
   */
  useEffect(() => {
    const state = useSkipSegmentsStore.getState();
    // A fresh load invalidates every per-track fact, including the playhead the
    // natural-entry test (A4) compares against.
    firstTickRef.current = true;
    previousTimeRef.current = Number.NaN;
    chaptersRef.current = [];
    explainedSuppressedRef.current = new Set();
    // A retry armed by the PREVIOUS load must never fire for this one.
    retryChapterReadRef.current = null;

    if (trackId === null) {
      state.clear();
      return;
    }

    state.resetForTrack(trackId);

    let cancelled = false;
    const isCancelled = () => cancelled;

    const load = async () => {
      const inputChapters = chaptersRef.current;
      let resolution: Awaited<ReturnType<typeof resolveSegmentsForTrack>>;
      try {
        resolution = await resolveSegmentsForTrack({
          trackId,
          parentId,
          chapters: inputChapters,
        });
      } catch (err: unknown) {
        // The repository already degrades to an empty resolution; this is the
        // last line so a future change there cannot break playback.
        void captureError({
          level: "warn",
          source: SOURCE,
          message: `resolve-failed: ${err instanceof Error ? err.name : "unknown"}`,
        });
        resolution = {
          active: [],
          chapterSuppressed: [],
          fileSegmentCount: 0,
          folderLevelCount: 0,
        };
      }
      if (isCancelled()) return;
      if (useSkipSegmentsStore.getState().loadedTrackId !== trackId) return;
      // A chapter read landed while this DB read was in flight. Publishing now
      // would apply precedence against an EMPTY list and drop the chapter bands
      // for the rest of the load (nothing would re-run until the next edit), so
      // this answer is discarded and re-taken with the chapters included.
      if (chaptersRef.current !== inputChapters) {
        void load();
        return;
      }

      const duration = audio.getDuration();
      useSkipSegmentsStore.getState().setResolved(
        trackId,
        prepareSegments(resolution.active, duration),
        prepareSegments(
          resolution.chapterSuppressed.map((entry) => entry.segment),
          duration,
        ),
      );
    };

    // A DOM event listener must not return a promise: the load is fire-and-forget
    // and reports its own failures, so the listener stays a void function.
    const onSegmentsChanged = () => {
      void load();
    };

    void load();

    // An edit is not a load: re-resolving must keep `skippedIds`/`suppressedIds`,
    // otherwise saving a segment would replay every skip of this track.
    window.addEventListener(SKIP_SEGMENTS_CHANGED_EVENT, onSegmentsChanged);

    return () => {
      cancelled = true;
      window.removeEventListener(
        SKIP_SEGMENTS_CHANGED_EVENT,
        onSegmentsChanged,
      );
    };
  }, [audio, trackId, parentId]);

  /**
   * The decision hook. One engine subscription per event for the lifetime of
   * the mount, reading the live configuration through refs (see above).
   *
   * Readiness gate: `timeupdate` has TWO sources on the engine side — mpv's
   * real `time-pos` push, and the `TimeInterpolator` 250ms synthetic tick that
   * extrapolates from the last real position (so it can run on a load that has
   * produced no audio, and it keeps counting through a load that is not even
   * playing). The event itself cannot tell the two apart, so the hook uses the
   * engine's own proof instead: `first-audio`, emitted once per load from the
   * REAL push path only and re-armed on every load. Until it arrives, a
   * `timeupdate` describes an assumption, not playback, and every action is
   * skipped.
   *
   * `first-audio` is where the PROMPT gate opens. It is no longer where the
   * chapter read starts (that moved to the load, see the effect below): reading
   * is decoration, offering a skip is an action. What `first-audio` still does
   * for chapters is the ONE retry an early read can need — a read attempted
   * before the proxy port existed, or one that hit a transient Drive failure.
   * By this event the proxy is certainly up, so the retry is as cheap as the
   * original.
   */
  useEffect(() => {
    const unsubscribeFirstAudio = audio.on("first-audio", (payload) => {
      const currentTrack = usePlayerStore.getState().currentTrack;
      const currentTrackId = currentTrack?.id ?? null;
      // Same identity guard as the tick below: a late `first-audio` from the
      // load we are replacing must not vouch for THIS load's readiness.
      if (isForeignTrackEvent(payload, currentTrackId)) return;
      useSkipSegmentsStore.getState().markRealPlayback();

      // The early read's single second chance. Armed only when it could not ask
      // (no port) or was told to retry, so a settled read never costs a second
      // request to Drive.
      const retry = retryChapterReadRef.current;
      if (retry !== null) {
        retryChapterReadRef.current = null;
        retry();
      }
    });

    const unsubscribe = audio.on("timeupdate", (payload) => {
      const player = usePlayerStore.getState();
      const currentTrackId = player.currentTrack?.id ?? null;
      // A tick tagged with another track belongs to the load we are replacing
      // (R2.1): acting on it would seek the wrong file.
      if (isForeignTrackEvent(payload, currentTrackId)) return;

      const { currentTime, duration } = payload;
      const state = useSkipSegmentsStore.getState();

      // Readiness gate (see the effect's doc comment): nothing is acted on
      // before the engine has produced real audio for THIS load.
      //
      // `previousTimeRef`/`firstTickRef` are deliberately NOT advanced here.
      // They describe "where the last MEANINGFUL tick left off", and a tick
      // that decided nothing is not one: advancing `previousTimeRef` would make
      // the first genuine tick look like a small natural step from a position
      // that never played (re-arming A4's natural-entry test against a playhead
      // that was never real), and clearing `firstTickRef` would drop the
      // first-tick bypass that lets a track resuming straight into an intro be
      // skipped. Leaving both untouched is what makes the first real tick behave
      // exactly like a load start.
      if (!state.hasRealPlayback) return;

      const isFirstTick = firstTickRef.current;
      const actions = actionsRef.current ?? state.categoryActions;

      // Explain a suppression ONCE, at the moment it would have mattered: the
      // playhead entered a range the user marked and the file's own chapters
      // cover. Firing on load instead would be a toast about a segment the user
      // never reaches — pure noise.
      explainedSuppressedRef.current = explainSuppressionAt(
        currentTime,
        state.chapterSuppressedSegments,
        actions,
        explainedSuppressedRef.current,
      );

      const autoSegment = pickAutoSegment(
        segmentsRef.current,
        currentTime,
        state.skippedIds,
        state.suppressedIds,
        actions,
      );

      // The playhead this tick leaves behind for the NEXT tick's natural-entry
      // test (A4). It is the SEEK TARGET when this tick skipped, and the observed
      // playhead otherwise — the distinction is the whole point.
      //
      // A skip moves the player instantly, but `timeupdate` only reports the
      // position it OBSERVED. Recording that observed (pre-seek) position made
      // the next tick compute `delta = seekTarget - preSeekTime`, i.e. the length
      // of the skipped range, and compare it against a 2s natural-entry budget.
      // Any segment longer than 2s therefore looked like a user scrub, so the
      // segment that starts exactly where the skipped one ended — the normal
      // shape of adjacent chapters (Ending → Preview) — was refused. The player
      // did that jump itself; the honest description of the step is the distance
      // it actually seeked.
      //
      // A genuine user seek is untouched by this: no skip happened on the tick
      // that observed the dragged position, so `previousTimeRef` still holds the
      // last real playhead and the next delta is still enormous. That asymmetry
      // is what keeps deliberate scrubbing respected — do not collapse the two
      // cases into "always record the observed time".
      let nextPreviousTime = currentTime;

      if (autoSegment !== null) {
        if (state.activePrompt !== null) state.setPrompt(null);
        const decision = decideAutoSkip(segmentsRef.current, {
          time: currentTime,
          previousTime: previousTimeRef.current,
          duration,
          isPlaying: player.isPlaying,
          isFirstTick,
          skippedIds: state.skippedIds,
          suppressedIds: state.suppressedIds,
          categoryActions: actions,
        });

        if (decision !== null) {
          audio.seek(decision.target);
          // Written AFTER the seek so the value is the post-seek playhead.
          nextPreviousTime = decision.target;
          state.markSkipped(decision.segment.id);
          // ONE toast per skip: the tick repeats ~5/s while the playhead is in
          // the range, so a per-tick toast would be a burst.
          emitPlayerUi("toast", {
            variant: SKIP_TOAST_VARIANT,
            message: i18next.t("player.skip_segment.skipped", {
              category: categoryLabel(decision.segment.category),
            }),
          });
        }
      } else {
        // No category at `auto` covers this instant: the prompt path, exactly as
        // manual mode worked before the setting became per category.
        const candidate = resolvePromptSegment(
          segmentsRef.current,
          currentTime,
          {
            suppressedIds: state.suppressedIds,
            isFirstTick,
            // "This load has real audio", not "playing right now": M4 requires
            // the prompt (and Enter) to keep working while paused.
            isPlayable: state.hasRealPlayback,
            categoryActions: actions,
          },
        );
        // The store compares by id, so an unchanged prompt is not a state write.
        state.setPrompt(candidate);
      }

      // Post-seek playhead when this tick skipped, the observed one otherwise
      // (see `nextPreviousTime` above).
      previousTimeRef.current = nextPreviousTime;
      firstTickRef.current = false;
    });

    return () => {
      unsubscribe();
      unsubscribeFirstAudio();
    };
  }, [audio]);

  /**
   * Start the chapter read for a load as early as it can possibly succeed.
   *
   * ## Why here and not in `first-audio`
   *
   * `first-audio` is emitted from the engine's REAL `time-pos` push, i.e. after
   * the first decoded frame — so the read had not even begun while the picture
   * was already on screen, and the bands arrived seconds later. The original
   * reason for the deferral (do not compete with the first byte of the stream)
   * does not survive measurement: the read is ~5 KB (head 4096 + one ~372 B
   * chapter window) against a video stream of hundreds of KB/s, and it is issued
   * against a proxy the player itself is already streaming through.
   *
   * ## What it waits for, and why it cannot fire too early
   *
   * The read needs exactly two things: the track's identity (from the store) and
   * the proxy PORT. `loadChaptersForTrack` resolves the port itself through
   * `AudioController.getProxyPort()`, which is the SAME `ensureProxyPort` the
   * player's `loadfile` uses — and that is why this effect cannot outrun it:
   * - the port is memoized inside `EngineSession`, so this call either joins the
   *   player's own in-flight start or returns the already-resolved port;
   * - if the proxy genuinely is not up yet, the reader returns
   *   `{status: "skipped", reason: "no-port"}` WITHOUT reading anything, and the
   *   one retry below is armed for `first-audio` — by which time it certainly is.
   * Nothing here can delay playback: the promise is never awaited by the player,
   * it holds no lock the engine needs, and the request is a separate httpx
   * connection the proxy serves on its own tokio task.
   *
   * Prefetching the NEXT track is deliberately NOT done. It would need the
   * resolved next track at load time (the queue, the play mode and the
   * broken-track filter all still in flux), a second cache key and a second
   * stale-guard set — a lot of bookkeeping for a read whose whole point is being
   * cheap on the track the user actually opened. The measured cost of a first
   * play is now 2 range requests; a prefetch would save those, not the seconds
   * this task exists to remove.
   */
  useEffect(() => {
    retryChapterReadRef.current = null;
    if (trackId === null) return;

    let cancelled = false;

    const read = async (
      track: ChapterReadTrack,
    ): Promise<ChapterReadOutcome> => {
      let result: Awaited<ReturnType<typeof loadChaptersForTrack>>;
      try {
        result = await loadChaptersForTrack({
          trackId: track.id,
          fileSize: track.size,
          // The other half of the cache key. A media re-encode almost always
          // moves the byte count, but not always (a remux, a re-tag, an encode
          // that lands on the same total), and on those the OLD chapter list
          // would be served against different content. The Drive row's value
          // rides along on `Track` from the listing that already fetched it, so
          // this costs no request; a Track that genuinely lacks one stays
          // absent and the key uses its "unknown" form.
          modifiedTime: track.modifiedTime,
          containerHint: containerHintForTrack(track),
          locale: i18next.language || "en",
          // The player's own length, so the Rust reader does not spend two extra
          // Drive round trips reading the file's `Info` for a value already in
          // hand. Undefined (mpv has not pushed a duration yet) defers to it.
          trackDuration: usableDuration(audio.getDuration()),
          cachedAt: Date.now(),
        });
      } catch (err: unknown) {
        // `loadChaptersForTrack` reports instead of throwing; this is the last
        // line so a future change there can never reach playback.
        void captureError({
          level: "warn",
          source: SOURCE,
          message: `chapters-failed: ${err instanceof Error ? err.name : "unknown"}`,
        });
        return "settled";
      }

      // Stale guards: the read can outlive the load it belongs to. A read for
      // track A must never publish into track B — painting the previous
      // episode's chapters on the new one is exactly the bug these prevent.
      // Both are needed: the store's track covers a switch, the loaded id covers
      // a store reset that is still the same object.
      if (cancelled) return "settled";
      if (usePlayerStore.getState().currentTrack?.id !== track.id) {
        return "settled";
      }
      if (useSkipSegmentsStore.getState().loadedTrackId !== track.id) {
        return "settled";
      }

      if (result.status !== "chapters") {
        // `none` is a normal answer and `retryable`/`skipped` are already silent
        // by design (the reader logs nothing for them either). Only the two that
        // never got an ANSWER are worth one more attempt.
        return result.status === "none" ? "settled" : "retry";
      }

      publishChapters(track.id, result.chapters);
      return "settled";
    };

    /** Publish one list and re-resolve so precedence applies. */
    function publishChapters(
      forTrackId: string,
      chapters: readonly ClassifiedChapter[],
    ): void {
      chaptersRef.current = chapters;
      useSkipSegmentsStore.getState().setChapters(forTrackId, chapters);
      // Re-resolve so the metadata precedence applies. An edit is not a load:
      // `skippedIds`/`suppressedIds` are untouched by `setResolved`.
      window.dispatchEvent(new CustomEvent(SKIP_SEGMENTS_CHANGED_EVENT));
    }

    const start = (): void => {
      const current = usePlayerStore.getState().currentTrack;
      if (current === null || current.id !== trackId) return;
      const track: ChapterReadTrack = {
        id: current.id,
        title: current.title,
        originalName: current.originalName,
        size: current.size,
        // Copied explicitly: this re-creates the track to narrow it, and a
        // spread-free copy is what silently dropped fields before. The version
        // fields are the ones that matter — the cache key is built from them.
        modifiedTime: current.modifiedTime,
      };
      void read(track).then((outcome) => {
        // `cancelled` already dropped everything this read would have published;
        // arming a retry for a dead load would only fire a request for a track
        // nobody is playing.
        if (outcome !== "retry" || cancelled) return;
        retryChapterReadRef.current = start;
      });
    };

    start();

    return () => {
      cancelled = true;
      retryChapterReadRef.current = null;
    };
  }, [audio, trackId]);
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
function pickAutoSegment(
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
function explainSuppressionAt(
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
