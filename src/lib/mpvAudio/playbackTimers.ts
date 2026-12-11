import { freshThrottleClocks } from "../mpvProtocol";
import { TimerRegistry } from "../timerRegistry";
import { throttled } from "./log";

/** Names of the three one-shot timers the ENGINE arms directly (the machines
 *  and the interpolator register their own intervals through
 *  `timerRegistry`). One literal so the registry, the release invariant and
 *  the timer tests can never drift apart. */
export const PLAYBACK_TIMER_NAMES = {
  seekFailsafe: "seek-failsafe",
  loadDeadline: "load-deadline",
  videoOutputWatchdog: "video-output-watchdog",
} as const;

/**
 * Owner of the single playback timer registry + the two emit throttle clocks
 * (R1.5). Extracted from MpvAudioController so the registry exists BEFORE the
 * machines that take it, and so the throttle clocks have one real owner
 * instead of a raw `{ last }` object the engine mutated directly.
 *
 * The timer POLICY is not here: when a deadline/watchdog/failsafe fires and
 * what it must do stays in the engine (it owns the load identity, the seek
 * target and the video-output armed record). This module only owns handles,
 * registration and the throttle windows.
 */
export class PlaybackTimers {
  // Why (R1.5): one registry owns every playback timer (engine arms + the 3
  // machines + the interpolator) so `release()` can assert an empty registry
  // instead of trusting five scattered clear sites.
  private readonly registry = new TimerRegistry();
  /** Emit throttle clocks. `last === 0` is the first-emit sentinel (see
   *  throttled), refreshed per track and on release. */
  private throttle = freshThrottleClocks();
  private seekFailsafe: ReturnType<typeof setTimeout> | null = null;
  private loadDeadline: ReturnType<typeof setTimeout> | null = null;
  private videoOutputWatchdog: ReturnType<typeof setTimeout> | null = null;

  /** The one registry the machines arm their intervals through. */
  public get timerRegistry(): TimerRegistry {
    return this.registry;
  }

  /** timeupdate emit window (same THROTTLE_MS semantics as before). */
  public emitTimeUpdateThrottled(emit: () => void): void {
    throttled(this.throttle.lastTimeUpdate, emit);
  }

  /** progress emit window. */
  public emitProgressThrottled(emit: () => void): void {
    throttled(this.throttle.lastProgressEmit, emit);
  }

  /** S1 seek snap: `last === 0` is the throttle force-emit sentinel — the
   *  next timeupdate must emit regardless of THROTTLE_MS. This is the ONLY
   *  way to force an emit; no raw clock object is exposed. */
  public forceNextTimeUpdate(): void {
    this.throttle.lastTimeUpdate.last = 0;
  }

  /** Arm the S1 seek-ack failsafe (one per seek; re-arming replaces it). */
  public armSeekFailsafe(ms: number, onFire: () => void): void {
    this.clearSeekFailsafe();
    this.seekFailsafe = this.registry.setTimeout(
      PLAYBACK_TIMER_NAMES.seekFailsafe,
      () => {
        // The fire path sees the handle already null (idempotent clear).
        this.seekFailsafe = null;
        onFire();
      },
      ms,
    );
  }

  public clearSeekFailsafe(): void {
    this.registry.clearTimeout(this.seekFailsafe);
    this.seekFailsafe = null;
  }

  /** Arm the H1 `file-loaded` deadline for the load just issued (one per
   *  load; re-arming replaces it). */
  public armLoadDeadline(ms: number, onFire: () => void): void {
    this.clearLoadDeadline();
    this.loadDeadline = this.registry.setTimeout(
      PLAYBACK_TIMER_NAMES.loadDeadline,
      () => {
        // The fire path sees the handle already null (idempotent clear).
        this.loadDeadline = null;
        onFire();
      },
      ms,
    );
  }

  public clearLoadDeadline(): void {
    this.registry.clearTimeout(this.loadDeadline);
    this.loadDeadline = null;
  }

  /** Arm the video-output watchdog for the load in flight (one per load;
   *  re-arming replaces it). */
  public armVideoOutputWatchdog(ms: number, onFire: () => void): void {
    this.clearVideoOutputWatchdog();
    this.videoOutputWatchdog = this.registry.setTimeout(
      PLAYBACK_TIMER_NAMES.videoOutputWatchdog,
      () => {
        // The fire path sees the handle already null (idempotent clear).
        this.videoOutputWatchdog = null;
        onFire();
      },
      ms,
    );
  }

  public clearVideoOutputWatchdog(): void {
    this.registry.clearTimeout(this.videoOutputWatchdog);
    this.videoOutputWatchdog = null;
  }

  /** New track: fresh emit windows + no timer of the previous load may survive
   *  (seek ack S1, load deadline H1). Deliberately NOT the video-output
   *  watchdog: `armVideoOutputWatchdog` re-arms/clears it per track. */
  public resetForTrack(): void {
    this.clearSeekFailsafe();
    this.clearLoadDeadline();
    this.resetThrottle();
  }

  /** Teardown: drop every timer this module owns + fresh emit windows (R1.5). */
  public release(): void {
    this.clearSeekFailsafe();
    this.clearLoadDeadline();
    this.clearVideoOutputWatchdog();
    this.resetThrottle();
  }

  public activeTimerCount(): number {
    return this.registry.activeTimerCount();
  }

  public activeTimerNames(): string[] {
    return this.registry.activeTimerNames();
  }

  /** Fresh `last === 0` sentinel for both emit windows. */
  private resetThrottle(): void {
    this.throttle = freshThrottleClocks();
  }
}
