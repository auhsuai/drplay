import { SEEK_ACK_TIMEOUT_MS } from "../mpvProtocol";
import { isSeekAckReport } from "./derive";

/** The timer half the seek state needs — `PlaybackTimers` satisfies it
 *  structurally, so this module never depends on the whole timer class. */
export interface SeekTimerPort {
  armSeekFailsafe(ms: number, onFire: () => void): void;
  clearSeekFailsafe(): void;
}

/** Everything the seek-ack state needs from the engine — four calls, no
 *  field access: the engine keeps the clock, the spinner, the IPC path and
 *  the logging. */
export interface SeekAckPort {
  /** Snap the clock to the target, force the timeupdate through, drop the
   *  pre-seek interpolation base and restart it (E1). */
  snapToTarget(target: number): void;
  /** Promote the spinner for the seek window (display-delay anti-flash). */
  requestSpinner(): void;
  /** The engine's single IPC path — one absolute seek. */
  sendSeek(target: number): Promise<unknown>;
  /** A rejected seek cannot ack (the filter was already dropped): log it,
   *  roll the optimistic clock back and settle only a seek-opened spinner. */
  onSeekFailed(error: unknown): void;
}

/**
 * Owner of the S1 seek-ack filter and of the resume position queued for the
 * track being loaded. Extracted from MpvAudioController: the seek window has
 * one truth (`target`) and one queued position (`pending`), and both die with
 * the same teardown — keeping them together means no half-cleared seek state.
 *
 * The clock, the spinner, the IPC path and the logging are NOT here: they
 * come in through `SeekAckPort`, so this module owns state transitions only.
 */
export class SeekAckController {
  private target: number | null = null;
  private pending: number | null = null;
  /** mpv reported `seeking=true` since this target was armed. A `seeking=false`
   *  only counts as the completion edge when this seek's own cycle was seen
   *  starting, so a stale false from a superseded seek cannot unlock the filter. */
  private sawSeeking = false;
  /** mpv reported seeking true -> false for this target: the next time-pos report
   *  is the ack even when the keyframe landing is outside the ±1s tolerance. */
  private seekingEnded = false;
  private readonly timers: SeekTimerPort;
  private readonly port: SeekAckPort;

  constructor(timers: SeekTimerPort, port: SeekAckPort) {
    this.timers = timers;
    this.port = port;
  }

  /** Start one user seek: it supersedes any queued resume (a later
   *  file-loaded must not seek back), then arm the seek window. */
  public request(target: number): void {
    this.pending = null;
    this.arm(target);
  }

  private arm(target: number): void {
    this.clear();
    this.target = target;
    this.port.snapToTarget(target);
    this.timers.armSeekFailsafe(SEEK_ACK_TIMEOUT_MS, () => {
      this.clear();
    });
    this.port.requestSpinner();
    void this.port.sendSeek(target).catch((e: unknown) => {
      // A failed seek cannot ack: unfilter at once instead of waiting out the
      // failsafe timer.
      this.clear();
      this.port.onSeekFailed(e);
    });
  }

  /** Track mpv's `seeking` flag. Only a true -> false cycle observed after the
   *  current seek was armed unlocks the first following report; a false without
   *  a preceding true (observe initial value, superseded seek) is ignored. */
  public noteSeeking(seeking: boolean): void {
    if (this.target === null) return;
    if (seeking) {
      this.sawSeeking = true;
      this.seekingEnded = false;
      return;
    }
    if (this.sawSeeking) {
      this.seekingEnded = true;
    }
  }

  /** S1 filter: true = accept this report; a report within tolerance of the
   *  target IS the ack and drops the filter. After mpv's seeking true -> false,
   *  the first report is the ack even outside tolerance (keyframe landing). */
  public acceptReport(time: number): boolean {
    if (this.target === null) return true;
    // Seek ack (S1): drop every report that is not close to the target —
    // queued pre-seek pushes and in-flight watchdog polls both land here,
    // so this single filter protects the clock, the interpolator base,
    // first-audio and the spinner tick from stale regressions.
    if (!this.seekingEnded && !isSeekAckReport(time, this.target)) {
      return false;
    }
    this.clear();
    return true;
  }

  /** Mid-seek-ack: the stall reconciler must not count a seek as stall time. */
  public isBusy(): boolean {
    return this.target !== null;
  }

  /** Queue the resume position for the track being loaded. */
  public setPendingResume(time: number | null): void {
    this.pending = time;
  }

  /** Read the queued resume WITHOUT consuming it (load-deadline replay). */
  public peekResume(): number | null {
    return this.pending;
  }

  /** file-loaded: apply the queued resume as a real seek, at most once.
   *  A user seek already consumed it (pending = null) — do nothing then. */
  public flushPending(): void {
    if (this.pending === null) return;
    const target = this.pending;
    this.pending = null;
    this.arm(target);
  }

  /** Drop the filter + its failsafe (ack / new track keep the queue). */
  public clear(): void {
    this.target = null;
    this.sawSeeking = false;
    this.seekingEnded = false;
    this.timers.clearSeekFailsafe();
  }

  /** Teardown: drop the filter AND the queued resume. */
  public release(): void {
    this.pending = null;
    this.clear();
  }
}
