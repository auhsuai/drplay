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
 * 2. READ CHAPTERS — after `first-audio` only, so the embedded-chapter read never
 *    competes with the first byte of the stream (the same deferral
 *    `usePlayerTrackPlayback` gives Drive metadata). The read re-resolves the
 *    segments because chapter metadata OUTRANKS the user's own rows (Part D).
 * 3. DECIDE — on every `timeupdate`, either jump (a category on `auto`) or offer
 *    the prompt (a category on `ask`). The decision itself lives in `logic.ts`;
 *    this file only performs the side effects.
 * 4. ACT — `skipPromptNow` (Enter / the pill) and `dismissPrompt` (its ✕) are
 *    plain module functions, callable from a keyboard command or a DOM event
 *    handler that has no React context.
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
   */
  const chaptersRef = useRef<readonly ClassifiedChapter[]>([]);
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
   * Chapters are passed IN (`chaptersRef`): the read is asynchronous and lands
   * after `first-audio`, so the first resolution legitimately runs with an empty
   * chapter list and a later one re-runs with the real one. That ordering is the
   * point — the user's own segments must work from the first byte, and the
   * metadata precedence simply tightens the result when the read arrives.
   */
  useEffect(() => {
    const state = useSkipSegmentsStore.getState();
    // A fresh load invalidates every per-track fact, including the playhead the
    // natural-entry test (A4) compares against.
    firstTickRef.current = true;
    previousTimeRef.current = Number.NaN;
    chaptersRef.current = [];
    explainedSuppressedRef.current = new Set();

    if (trackId === null) {
      state.clear();
      return;
    }

    state.resetForTrack(trackId);

    let cancelled = false;
    const isCancelled = () => cancelled;

    const load = async () => {
      let resolution: Awaited<ReturnType<typeof resolveSegmentsForTrack>>;
      try {
        resolution = await resolveSegmentsForTrack({
          trackId,
          parentId,
          chapters: chaptersRef.current,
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
   * `first-audio` is ALSO where the chapter read starts, for the same reason it
   * is where the Drive metadata fetch starts: it is the first moment the stream
   * stopped needing every byte of bandwidth. Reading chapters before it would
   * put a ~13 KB Range request in front of the first decoded frame for no
   * benefit — nothing can be painted until the rail is drawn, and the rail is
   * only meaningful once the duration and the playhead exist.
   */
  useEffect(() => {
    const unsubscribeFirstAudio = audio.on("first-audio", (payload) => {
      const currentTrack = usePlayerStore.getState().currentTrack;
      const currentTrackId = currentTrack?.id ?? null;
      // Same identity guard as the tick below: a late `first-audio` from the
      // load we are replacing must not vouch for THIS load's readiness.
      if (isForeignTrackEvent(payload, currentTrackId)) return;
      useSkipSegmentsStore.getState().markRealPlayback();

      if (currentTrack === null) return;
      void readChaptersOnce(currentTrack);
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

      previousTimeRef.current = currentTime;
      firstTickRef.current = false;
    });

    /**
     * Read the chapters of `track` once per load and publish them.
     *
     * Cache-first (`loadChaptersForTrack`), silent on every failure, and never
     * awaited by anything the player depends on. A successful read re-resolves
     * the segments with the new list, because chapter metadata outranks the
     * user's own rows (Part D) and that decision lives in the resolver.
     */
    async function readChaptersOnce(track: {
      id: string;
      title: string;
      originalName?: string | undefined;
      size?: number | undefined;
    }): Promise<void> {
      const current = usePlayerStore.getState().currentTrack;
      if (current === null || current.id !== track.id) return;

      let result: Awaited<ReturnType<typeof loadChaptersForTrack>>;
      try {
        result = await loadChaptersForTrack({
          trackId: track.id,
          fileSize: track.size,
          // `modifiedTime` is not on `Track` (it belongs to the Drive row), so
          // the cache key uses the "unknown" form for it. Size alone already
          // changes on every re-encode of a media file, which is the case this
          // key exists for.
          modifiedTime: undefined,
          containerHint: containerHintForTrack(track),
          locale: i18next.language || "en",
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
        return;
      }

      // Stale guards: the read can outlive the load it belongs to.
      if (usePlayerStore.getState().currentTrack?.id !== track.id) return;
      if (useSkipSegmentsStore.getState().loadedTrackId !== track.id) return;

      if (result.status !== "chapters") {
        // `none` is a normal answer; `retryable`/`skipped` are already silent
        // by design (the reader logs nothing for them either).
        return;
      }

      chaptersRef.current = result.chapters;
      useSkipSegmentsStore.getState().setChapters(track.id, result.chapters);

      // Re-resolve so the metadata precedence applies. An edit is not a load:
      // `skippedIds`/`suppressedIds` are untouched by `setResolved`.
      window.dispatchEvent(new CustomEvent(SKIP_SEGMENTS_CHANGED_EVENT));
    }

    return () => {
      unsubscribe();
      unsubscribeFirstAudio();
    };
  }, [audio]);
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
