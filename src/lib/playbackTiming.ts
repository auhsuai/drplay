/**
 * Playback timing bridge — one timeline per play attempt, one log entry.
 *
 * Why this module exists: nothing measured the user-visible click→sound
 * latency, so nobody could say where it went (token mint, commit, loadfile,
 * demux, decode). Every stage below is an EXISTING milestone of the player;
 * this file only stamps them and reports the deltas once.
 *
 * Constraints that shaped the design:
 * - `errorLog` keeps at most 100 entries globally (`ERROR_LOG_MAX`), so a
 *   per-stage log line would push real errors out. Exactly ONE entry is
 *   emitted per attempt, on the first terminal event: first frame, watchdog
 *   finish, failed load, or supersede.
 * - Marks are getter-free, allocation-light and allocation happens only on
 *   the play path (never per time-pos tick), so nothing lands on a hot loop.
 * - A timing failure must never break playback: every side effect is wrapped
 *   and swallowed with a console warning (same contract as errorLog).
 */

import { captureError } from "../utils/errorLog";

/** Stages of one play attempt, in the order they are expected to happen. */
export type PlaybackStage =
  | "intent"
  | "token"
  | "commit"
  | "loadfile"
  | "fileLoaded"
  | "vo"
  | "firstFrame";

/** Stage order used for display and for "previous stage" delta lookups. */
const STAGE_ORDER: readonly PlaybackStage[] = [
  "intent",
  "token",
  "commit",
  "loadfile",
  "fileLoaded",
  "vo",
  "firstFrame",
];

/** Log source tag, so the entry is greppable in the exported error log. */
const LOG_SOURCE = "playbackTiming";

/** A finish that only saw the opening mark is not worth a log slot: the
 *  attempt never left the intent (guarded click, blocked stream, abort). */
const MIN_MARKS_FOR_ENTRY = 2;

/** Window property used to inspect the live timeline from devtools. */
const DEBUG_BRIDGE = "__drplayPlaybackTiming";

export interface PlaybackMarkMeta {
  /** Only stamp the mark when it belongs to this track (drops late events of
   *  a superseded attempt that still carry the old track id). Declared
   *  `| undefined` on purpose: callers read it off a nullable engine field,
   *  and `exactOptionalPropertyTypes` would otherwise reject that. */
  trackId?: string | undefined;
  /** Free-form extra fact (e.g. the abort reason). Never tokens or URLs. */
  detail?: string | undefined;
}

export interface PlaybackMark {
  /** Monotonic `performance.now()` reading (deltas are computed from this). */
  perf: number;
  /** Wall clock, kept so an exported entry can be matched to the app log. */
  wall: number;
  meta: PlaybackMarkMeta | null;
}

/** Deltas between consecutive stages; absent when either side is missing. */
export interface PlaybackDeltas {
  intentToToken?: number;
  tokenToCommit?: number;
  commitToLoadfile?: number;
  loadfileToFileLoaded?: number;
  fileLoadedToVo?: number;
  voToFirstFrame?: number;
}

export interface PlaybackTimelineSnapshot {
  trackId: string | null;
  /** Monotonic attempt counter (1-based); 0 before the first attempt. */
  attempt: number;
  /** True while a timeline exists (even after it was finished). */
  active: boolean;
  /** True once the single log entry was emitted for this attempt. */
  finished: boolean;
  reason: string | null;
  marks: Partial<Record<PlaybackStage, PlaybackMark>>;
  deltas: PlaybackDeltas;
  /** Total from intent to the first frame, else to the last observed stage. */
  totalMs: number | null;
}

interface TimelineState {
  trackId: string;
  attempt: number;
  startedAt: number;
  marks: Partial<Record<PlaybackStage, PlaybackMark>>;
  finished: boolean;
  reason: string | null;
  /** Guard for the single-entry contract: emission happens at most once. */
  emitted: boolean;
}

let attemptSeq = 0;
let timeline: TimelineState | null = null;

function nowPerf(): number {
  // `performance` exists in the browser and in jsdom; the Date fallback keeps
  // a bare node environment (no jsdom pragma) working instead of throwing.
  if (typeof performance !== "undefined") return performance.now();
  return Date.now();
}

function markCount(
  marks: Partial<Record<PlaybackStage, PlaybackMark>>,
): number {
  return STAGE_ORDER.reduce(
    (count, stage) => (marks[stage] === undefined ? count : count + 1),
    0,
  );
}

function computeDeltas(
  marks: Partial<Record<PlaybackStage, PlaybackMark>>,
): PlaybackDeltas {
  const between = (
    from: PlaybackStage,
    to: PlaybackStage,
  ): number | undefined => {
    const a = marks[from];
    const b = marks[to];
    if (a === undefined || b === undefined) return undefined;
    return Math.round(b.perf - a.perf);
  };
  const deltas: PlaybackDeltas = {};
  const intentToToken = between("intent", "token");
  if (intentToToken !== undefined) deltas.intentToToken = intentToToken;
  const tokenToCommit = between("token", "commit");
  if (tokenToCommit !== undefined) deltas.tokenToCommit = tokenToCommit;
  const commitToLoadfile = between("commit", "loadfile");
  if (commitToLoadfile !== undefined)
    deltas.commitToLoadfile = commitToLoadfile;
  const loadfileToFileLoaded = between("loadfile", "fileLoaded");
  if (loadfileToFileLoaded !== undefined) {
    deltas.loadfileToFileLoaded = loadfileToFileLoaded;
  }
  const fileLoadedToVo = between("fileLoaded", "vo");
  if (fileLoadedToVo !== undefined) deltas.fileLoadedToVo = fileLoadedToVo;
  const voToFirstFrame = between("vo", "firstFrame");
  if (voToFirstFrame !== undefined) deltas.voToFirstFrame = voToFirstFrame;
  return deltas;
}

function lastMarkPerf(
  marks: Partial<Record<PlaybackStage, PlaybackMark>>,
): number | null {
  let last: number | null = null;
  for (const stage of STAGE_ORDER) {
    const mark = marks[stage];
    if (mark !== undefined) last = mark.perf;
  }
  return last;
}

/** Read-only view of the live timeline (safe to call at any time). */
export function snapshotPlaybackTimeline(): PlaybackTimelineSnapshot {
  if (timeline === null) {
    return {
      trackId: null,
      attempt: 0,
      active: false,
      finished: false,
      reason: null,
      marks: {},
      deltas: {},
      totalMs: null,
    };
  }
  const marks = { ...timeline.marks };
  const first = marks.intent?.perf ?? null;
  const last = lastMarkPerf(marks);
  return {
    trackId: timeline.trackId,
    attempt: timeline.attempt,
    active: true,
    finished: timeline.finished,
    reason: timeline.reason,
    marks,
    deltas: computeDeltas(marks),
    totalMs: first === null || last === null ? null : Math.round(last - first),
  };
}

function formatDelta(value: number | undefined): string {
  return value === undefined ? "n/a" : `${String(value)}ms`;
}

/** Single-line, key=value-ish shape so a human can read it and grep can slice
 *  it. Missing stages print `n/a` — never a fabricated zero. */
function formatTimeline(
  state: TimelineState,
  deltas: PlaybackDeltas,
  totalMs: number | null,
  reason: string,
): string {
  return [
    `playback-timing track=${state.trackId}`,
    `click→token=${formatDelta(deltas.intentToToken)}`,
    `token→commit=${formatDelta(deltas.tokenToCommit)}`,
    `commit→loadfile=${formatDelta(deltas.commitToLoadfile)}`,
    `loadfile→file-loaded=${formatDelta(deltas.loadfileToFileLoaded)}`,
    `file-loaded→vo=${formatDelta(deltas.fileLoadedToVo)}`,
    `vo→first-frame=${formatDelta(deltas.voToFirstFrame)}`,
    `total=${formatDelta(totalMs ?? undefined)}`,
    `reason=${reason}`,
    `attempt=${String(state.attempt)}`,
  ].join(" ");
}

/** Emit the attempt's single entry. Idempotent per attempt. */
function emitEntry(state: TimelineState, reason: string): void {
  if (state.emitted) return;
  state.emitted = true;
  state.finished = true;
  state.reason = reason;
  const deltas = computeDeltas(state.marks);
  const first = state.marks.intent?.perf ?? null;
  const last = lastMarkPerf(state.marks);
  const totalMs =
    first === null || last === null ? null : Math.round(last - first);
  const message = formatTimeline(state, deltas, totalMs, reason);
  try {
    const capture: Promise<void> = captureError({
      level: "info",
      source: LOG_SOURCE,
      message,
    });
    // errorLog never rejects, but a future change must not become an
    // unhandled rejection on the playback path.
    void capture.catch((e: unknown) => {
      warnTimingFailure("capture", e);
    });
  } catch (e: unknown) {
    warnTimingFailure("capture", e);
  }
}

/** NEVER throw: a broken log sink must not interrupt playback. */
function warnTimingFailure(scope: string, e: unknown): void {
  try {
    // `console.warn` is the last-resort sink: this runs only when captureError
    // itself failed, so routing it back through the same sink would recurse.
    console.warn(
      `[playbackTiming] ${scope} failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  } catch {
    // A hostile console override is not worth a crash either.
  }
}

/**
 * Begin a timeline for `trackId`. A previous attempt that never reached its
 * terminal event is reported as superseded (one entry) before the reset, so a
 * user who clicks track after track still gets exactly one line per click.
 */
export function startPlaybackTimeline(trackId: string): number {
  if (timeline !== null && !timeline.finished) {
    if (markCount(timeline.marks) >= MIN_MARKS_FOR_ENTRY) {
      emitEntry(timeline, "supersede");
    }
  }
  attemptSeq += 1;
  const startedAt = nowPerf();
  timeline = {
    trackId,
    attempt: attemptSeq,
    startedAt,
    marks: { intent: { perf: startedAt, wall: Date.now(), meta: null } },
    finished: false,
    reason: null,
    emitted: false,
  };
  return attemptSeq;
}

/**
 * Stamp one stage. First write wins (a late duplicate of an already-recorded
 * stage would move the delta and lie about the latency), and a mark tagged
 * with another track id is dropped. `firstFrame` closes the attempt.
 */
export function markPlayback(
  stage: PlaybackStage,
  meta?: PlaybackMarkMeta,
): void {
  const state = timeline;
  if (state === null || state.finished) return;
  if (meta?.trackId !== undefined && meta.trackId !== state.trackId) return;
  if (state.marks[stage] !== undefined) return;
  state.marks[stage] = {
    perf: nowPerf(),
    wall: Date.now(),
    meta: meta ?? null,
  };
  if (stage === "firstFrame") emitEntry(state, "first-frame");
}

/**
 * Close the current attempt with `reason` (watchdog, load failure, blocked
 * click). No-op when nothing is active, already emitted, or the attempt never
 * left its intent mark (a guarded click must not spend an error-log slot).
 */
export function finishPlaybackTimeline(reason?: string): void {
  const state = timeline;
  if (state === null || state.finished) return;
  if (markCount(state.marks) < MIN_MARKS_FOR_ENTRY) return;
  emitEntry(state, reason ?? "finished");
}

declare global {
  interface Window {
    /** Read-only devtools bridge: returns a snapshot, mutates nothing. */
    __drplayPlaybackTiming?: () => PlaybackTimelineSnapshot;
  }
}

function installDebugBridge(): void {
  if (typeof window === "undefined") return;
  try {
    window.__drplayPlaybackTiming = snapshotPlaybackTimeline;
  } catch (e: unknown) {
    warnTimingFailure("debug-bridge", e);
  }
}

installDebugBridge();

/**
 * A timeline that already reached its terminal event cannot be re-started by
 * the same play attempt. Without this, an engine-owned reload after a finished
 * attempt (a load-deadline restart, a recovery reload of the same track) would
 * open a fresh `intent` mark and emit a SECOND entry for one click, breaking
 * the one-entry-per-attempt contract that protects the 100-slot error log.
 */
export function isTimelineFinishedFor(trackId: string): boolean {
  return timeline !== null && timeline.trackId === trackId && timeline.finished;
}

/** Test-only reset of the module-global state. */
export function __resetPlaybackTimingForTests(): void {
  timeline = null;
  attemptSeq = 0;
  installDebugBridge();
}

/** Re-exported for tests that need the bridge name without a magic string. */
export const PLAYBACK_TIMING_DEBUG_BRIDGE = DEBUG_BRIDGE;
