import { invoke } from "@tauri-apps/api/core";
import { type UnlistenFn } from "@tauri-apps/api/event";
import i18next from "i18next";
import type { Track } from "../../types";
import type { StoredAudioSettings } from "../../utils/playerPersistence";
import { showErrorToast } from "../../utils/simpleToast";
import type { AudioEventMap } from "../audioNativeEvents";
import {
  describeError,
  MPV_PROPERTIES,
  TAURI_COMMANDS,
  type MpvEventCallbacks,
  type MpvRange,
} from "../mpvProtocol";
import {
  BufferingTracker,
  StallReconciler,
  type StallTruth,
  TimePosWatchdog,
} from "../mpvPlaybackMachines";
import { EventHub } from "./eventHub";
import { EngineSession } from "./engineSession";
import { logWarn } from "./log";
import { PlaybackTimers } from "./playbackTimers";
import { buildSeekCommand } from "./protocol";
import { SeekAckController } from "./seekAck";
import type {
  EngineBootSnapshot,
  ProxyErrorRecord,
  VideoOutputWatchdogArmed,
} from "./types";
import { VolumeController } from "./volume";
import { shouldFallbackExplicitAudioDevice } from "./derive";
import { TimeInterpolator } from "../timeInterpolator";

export interface MpvAudioControllerOptions {
  /** Persistence hook for user-driven audio setting changes. */
  onAudioSettingsChanged?: (settings: StoredAudioSettings) => void;
}

/** MpvEngine base: owns state fields and builds the collaborator chain. */
export abstract class MpvAudioControllerBase {
  protected hub = new EventHub();
  protected unlistenFns: UnlistenFn[] = [];
  /** Track id of the play attempt whose timing timeline is live. The engine
   *  is the only place that sees loadfile/file-loaded/vo/first-frame, so it
   *  owns the timeline once the click has been stamped by the hook. A field
   *  (not extra context state) so a late event of a superseded attempt is
   *  attributed to the track that actually owns it. */
  protected timingTrackId: string | null = null;
  /** Monotonic id of the latest load request that supersedes the current
   *  playback (a track switch, never a same-track no-op/resume click). A
   *  deadline restart captured the id it belongs to and must never reload a
   *  superseded track over the newcomer (F8-1). */
  protected loadRequestSeq = 0;
  /** Monotonic order token stamped on each track-setup command batch (video
   *  + loadfile) so Rust can drop a superseded batch whose FFI task lands
   *  late. Seeded from wall clock so a WebView reload (new controller) gets a
   *  strictly greater token than commands of the old controller in flight. */
  protected loadCommandSeq = Date.now() * 1000;
  /** Why (R2.1): engine load identity paired with `currentTrackId` at
   *  beginTrack — every load the engine begins (switch, retry, deadline
   *  restart) mints a new attempt, so consumers can tell an event of a
   *  previous load from the current one even on the same track id. Distinct
   *  from `loadRequestSeq` (supersede tracking, F8-1) and from the
   *  intent-level attemptId of RC-1/R3.1. Monotonic; never reset. */
  protected loadAttemptSeq = 0;
  /** Latest `stream-proxy-error` for the current stream (R05) — state only,
   *  never a display channel: mpv's end-file is the single place an error
   *  surfaces (the two events describe the same failure — dedupe). */
  protected lastProxyError: ProxyErrorRecord | null = null;
  /**
   * The RAW `paused-for-cache` fact mpv last reported. Kept even while the
   * user paused: the user's pause suppresses the UI SIGNAL, not the fact, and
   * the tracker is re-synced with this value on resume — so it always knows
   * whether mpv is stalled NOW, not what it was when the user paused.
   */
  protected lastPausedForCache = false;
  protected lastTrack: Track | null = null;
  protected currentTrackId: string | null = null;
  protected playbackFinished = true;
  protected paused = false;
  // Why (R3.2): engine-owned playback truth. The engine no longer reads OR
  // writes the store — the policy adapter projects every fact it emits. A
  // load starts rolling unless the user paused in the load window (pauseIntent
  // is consumed by beginTrack), pause/play property pushes flip this, and
  // terminal outcomes/release clear it. The watchdog, interpolator and
  // reconciler gate on it (the reconciler also re-checks paused/finished so a
  // stale flag can never look active).
  protected playing = false;
  // Why (RC1/RC5): mpv's playback chain is UP for the current attempt
  // (`playback-restart`). `playing` alone is true from the loadfile on, so
  // only this fact may arm the time-pos watchdog (it polls `time-pos` over
  // IPC) and dismiss the startup loader — a track that was loaded but never
  // started is not a track that is playing.
  protected chainReady = false;
  // Why (F5-6/F8-2): pause() is fire-and-forget and no-ops before beginTrack,
  // so a pause requested inside the load window (or before a deadline sidecar
  // restart) would leave no trace — beginTrack then forced mpv back to play
  // and the pause=false push dragged the store to playing. This latch records
  // "the user asked to pause" until an explicit play request supersedes it.
  // The store is deliberately NOT the source: playbackFailure/end-file set
  // isPlaying=false with no user pause, and a retry (retryCurrentTrack) must
  // still start playing, not resume pinned.
  protected pauseIntent = false;
  // Why (F8-6): a crash mid-loadfile fires BOTH onEngineClosed and the
  // command-rejection catch — this latch keeps a single terminal failure
  // surface (error/log/store) per load attempt. Reset at every new attempt
  // (playTrack entry / a deadline restart / beginTrack) and on release.
  protected failureSurfacedForAttempt = false;
  protected currentTime = 0;
  protected duration = 0;
  protected cacheRanges: MpvRange[] = [];
  /** Sidecar restarts spent on the current load (bounded by
   *  LOADFILE_RESTART_MAX_ATTEMPTS, reset per user/UI load attempt). */
  protected loadRestarts = 0;
  /**
   * Video-output watchdog (audio -> video black screen): the latest
   * `vo-configured` push — true once mpv has a live video output for the
   * current load. Reset at the start of every loadTrack (see below), so a
   * previous video's `true` can never satisfy a new load.
   */
  protected voConfigured = false;
  /** Last `current-vo` push (diagnostic only — the watchdog decides on
   *  `vo-configured`, this only names the driver in its log line). */
  protected lastCurrentVo: string | null = null;
  /** Last `current-ao` push (null = no audio output active). */
  protected lastCurrentAo: string | null = null;
  /** Latest observed audio-device-list names, or null before the first push. */
  protected lastAudioDeviceNames: string[] | null = null;
  /** Load attempt whose device-loss fallback already fired; a same-attempt
   *  end-file error belongs to that loss and must not classify as format_error. */
  protected audioDeviceFallbackAttempt: number | null = null;
  /** Last REAL time-pos (property pushes + watchdog backfill only — the
   *  interpolator's synthetic clock never writes here, so a value > 0 is
   *  proof audio bytes are actually flowing). */
  protected lastRealTimePos = 0;
  /** What the armed watchdog belongs to: the track + load attempt + session
   *  epoch it was armed for. The fire-time checks compare against these so
   *  a superseded load can never retry (or fail) the track that replaced it. */
  protected videoOutputWatchdogArmed: VideoOutputWatchdogArmed | null = null;
  /** Track id the single video-output retry was already spent on. Per
   *  TRACK, not per attempt: the retry reload mints a new attempt (and
   *  re-arms the watchdog), so a per-attempt budget would loop forever.
   *  Cleared when a different track loads. */
  protected videoOutputRetryTrackId: string | null = null;
  /** F5 reload in progress: the engine is being shut down for a page
   *  refresh. Playback entry points stay locked and late end-file/ipc-closed
   *  events are ignored until the page goes away (or the shutdown fails and
   *  this flag reopens for a retry). */
  protected reloadInProgress = false;
  /** Shared reload-shutdown promise: concurrent reload requests join the
   *  first one instead of issuing a second `mpv_shutdown`. */
  protected reloadShutdown: Promise<void> | null = null;
  /** Boot adoption in flight: listeners are attached for the running engine's
   *  conn, but snapshot-seeded state is not written yet, so events must not
   *  drive the fresh controller (the snapshot is authoritative). */
  protected rehydrating = false;
  /** Lifecycle epoch the boot adoption belongs to (release invalidates it). */
  protected bootEpoch: number | null = null;
  /** Shared boot probe promise: StrictMode's double effect joins the same
   *  pause + attach + snapshot attempt instead of probing twice. */
  protected bootProbe: Promise<EngineBootSnapshot | null> | null = null;
  // Why: guards the once-per-track `first-audio` emit so interpolated
  // timeupdates (which bypass onTimeUpdate) can never fake it.
  protected firstAudioEmitted = false;
  protected readonly volumeCtrl: VolumeController;
  /** Owns the ONE playback timer registry (R1.5) and the two emit throttle
   *  windows — assigned first in the constructor, before the machines that
   *  arm their intervals through its registry. */
  protected readonly playbackTimers: PlaybackTimers;
  protected readonly buffering: BufferingTracker;
  protected readonly watchdog: TimePosWatchdog;
  protected readonly interpolator: TimeInterpolator;
  /** Owns the S1 seek-ack filter + the resume position queued for the load
   *  in flight (see seekAck.ts). Named `seekAck`, not `seek`: the public
   *  `seek()` method already owns that identifier. */
  protected readonly seekAck: SeekAckController;
  /**
   * Pinned-playhead self-heal (mpv can freeze time-pos with no end-file/error
   * ever arriving — the clock stops with zero logs and only an app restart
   * used to cure it): poll the truth while progress is silent, settle a
   * spinner whose paused-for-cache=false was lost, reload the stream after a
   * bounded pin, then surface a bounded error the user can retry.
   */
  protected readonly reconciler: StallReconciler;
  protected readonly events: MpvEventCallbacks;
  /** Engine lifecycle/connection state (spawn dedupe, epochs, proxy port). */
  protected readonly session: EngineSession;

  /**
   * Why the collaborators are built here and not as field initializers: they
   * form a dependency chain — the timer registry must exist before the
   * machines take it, and `events` must exist before the session that
   * dispatches into it. Field order used to encode that chain implicitly;
   * this constructor states it in one place.
   */
  constructor(options: MpvAudioControllerOptions = {}) {
    this.playbackTimers = new PlaybackTimers();
    this.buffering = new BufferingTracker((isBuffering) => {
      this.emit("buffering", { isBuffering });
    }, this.playbackTimers.timerRegistry);
    this.watchdog = new TimePosWatchdog(
      // Why (RC1/RC5): the watchdog polls `time-pos` over IPC — it may only
      // run once mpv's playback chain is UP for this attempt. `playing` alone
      // is true from the loadfile on, so polling then queried a track that had
      // not started yet.
      () => this.playing && this.chainReady,
      () =>
        invoke(TAURI_COMMANDS.mpvGetProperty, { prop: MPV_PROPERTIES.timePos }),
      (time) => {
        this.events.onTimeUpdate(time);
      },
      this.playbackTimers.timerRegistry,
      () => this.isTimePosExpected(),
    );
    this.interpolator = new TimeInterpolator(
      () => this.playing,
      (time) => {
        // Interpolated emit: clock + consumer event only — deliberately NOT
        // watchdog.noteEmit/buffering.onTimeTick, so the watchdog keeps
        // polling during a push gap (its poll is the truth resync that
        // re-bases this).
        this.currentTime = time;
        this.emitTimeupdate(time);
      },
      // Why: paused-for-cache stalls keep isPlaying true — gate the synthetic
      // clock on the spinner so fill/clock freeze instead of running blind.
      () => this.buffering.isShown(),
      this.playbackTimers.timerRegistry,
    );
    this.seekAck = new SeekAckController(this.playbackTimers, {
      snapToTarget: (target) => {
        this.currentTime = target;
        // Snap the UI immediately: `last === 0` is the throttle's force-emit
        // sentinel, so the clock never sits on the old position after a drag.
        this.playbackTimers.forceNextTimeUpdate();
        this.emitTimeupdate(target);
        // Why: reset() drops the pre-seek interpolation base (E1); start() keeps
        // the synthetic clock alive afterwards, silent until the ack resyncs it
        // (same reset+start pattern as beginTrack).
        this.interpolator.reset();
        this.interpolator.start();
      },
      requestSpinner: () => {
        this.buffering.request();
      },
      sendSeek: (target) => this.sendCommand(buildSeekCommand(target)),
      onSeekFailed: (error) => {
        logWarn(`seek-failed: ${describeError(error)}`);
        // The optimistic snap never acked: put the clock/UI back on the last
        // real position. The interpolator base stays reset (set by the snap)
        // until the next real time-pos push resyncs it.
        this.currentTime = this.lastRealTimePos;
        this.playbackTimers.forceNextTimeUpdate();
        this.emitTimeupdate(this.lastRealTimePos);
        this.buffering.settleSeek();
      },
    });
    this.reconciler = new StallReconciler(
      {
        isActive: () => this.playing && !this.paused && !this.playbackFinished,
        isBusy: () => this.seekAck.isBusy(),
        queryTruth: () => this.queryStallTruth(),
        onReconcileBuffering: (buffering) => {
          this.buffering.reportMpvBuffering(buffering);
        },
        onStallRecover: (pinnedTime, attempt) => {
          this.recoverFromStall(pinnedTime, attempt);
        },
        onStallExhausted: () => {
          this.handleStallExhausted();
        },
      },
      this.playbackTimers.timerRegistry,
    );
    this.events = this.buildEventCallbacks();
    this.session = new EngineSession({
      events: this.events,
      noteProxyError: (payload) => {
        this.noteProxyError(payload);
      },
      applyVolume: () => {
        this.volumeCtrl.apply();
      },
      getUnlistenFns: () => this.unlistenFns,
      setUnlistenFns: (fns) => {
        this.unlistenFns = fns;
      },
      isRehydrating: () => this.rehydrating,
    });
    this.volumeCtrl = new VolumeController({
      isEngineStarted: () => this.session.isStarted,
      sendCommand: (cmd) => this.sendCommand(cmd),
      onSettingsChanged: options.onAudioSettingsChanged,
    });
  }

  /** Explicit audio device loss observation (mpv `current-ao` / device list).
   *  Only triggers during active playback of an explicit non-auto device. */
  protected noteCurrentAo(currentAo: string | null): void {
    const previousAo = this.lastCurrentAo;
    this.lastCurrentAo = currentAo;
    if (this.shouldFallbackAudioDevice(previousAo)) {
      this.triggerAudioDeviceFallback("current-ao-null");
    }
  }

  protected noteAudioDeviceList(deviceNames: string[]): void {
    this.lastAudioDeviceNames = deviceNames;
    if (this.shouldFallbackAudioDevice(this.lastCurrentAo)) {
      this.triggerAudioDeviceFallback("audio-device-list-missing");
    }
  }

  private shouldFallbackAudioDevice(previousAo: string | null): boolean {
    return shouldFallbackExplicitAudioDevice({
      selectedDevice: this.volumeCtrl.getAudioDevice(),
      alreadyHandled: this.volumeCtrl.isAudioDeviceFallbackHandled(),
      active:
        this.currentTrackId !== null &&
        !this.playbackFinished &&
        this.playing &&
        !this.paused,
      chainReady: this.chainReady,
      deviceNames: this.lastAudioDeviceNames,
      currentAo: this.lastCurrentAo,
      previousAo,
    });
  }

  private triggerAudioDeviceFallback(reason: string): void {
    if (!this.volumeCtrl.fallbackAudioDeviceToAuto()) return;
    this.audioDeviceFallbackAttempt = this.loadAttemptSeq;
    logWarn(
      `audio-device-lost: explicit device unavailable (${reason}); reset to auto`,
    );
    showErrorToast(i18next.t("player.audio_device_lost"));
  }

  /** Read-only observability bridge: the epoch/conn state lives in the
   *  session, but guard tests pin its resets through these property reads. */
  protected get engineEpoch(): number {
    return this.session.engineEpoch;
  }

  protected get engineConn(): number | null {
    return this.session.engineConn;
  }

  /** mpv reports `time-pos` unavailable before a file loads, while a load
   *  replaces the previous file, and after the file is unloaded at end-file.
   *  Only a live playback chain (playback-restart seen, track not finished)
   *  expects a position; a null there is a genuine anomaly. */
  protected isTimePosExpected(): boolean {
    return (
      this.currentTrackId !== null && !this.playbackFinished && this.chainReady
    );
  }

  protected abstract buildEventCallbacks(): MpvEventCallbacks;

  protected abstract emit<K extends keyof AudioEventMap>(
    event: K,
    payload: AudioEventMap[K],
    trackIdOverride?: string,
  ): void;

  protected abstract emitTimeupdate(time: number): void;

  protected abstract noteProxyError(payload: unknown): void;

  protected abstract sendCommand(cmd: string[]): Promise<unknown>;

  protected abstract playbackFailure(
    where: string,
    e: unknown,
    trackIdOverride?: string,
    code?: string,
    message?: string,
  ): void;

  protected abstract clearLoadDeadline(): void;

  protected abstract armLoadDeadline(trackId: string): void;

  protected abstract clearVideoOutputWatchdog(): void;

  protected abstract armVideoOutputWatchdog(track: Track): void;

  protected abstract queryStallTruth(): Promise<StallTruth>;

  protected abstract recoverFromStall(
    pinnedTime: number,
    attempt: number,
  ): void;

  protected abstract handleStallExhausted(): void;
}
