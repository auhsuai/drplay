import { invoke } from "@tauri-apps/api/core";
import { type UnlistenFn } from "@tauri-apps/api/event";
import type { Track } from "../types";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "../utils/mediaKind";
import type { BufferedSource } from "../utils/bufferedRange";
import type {
  AudioEventIdentity,
  AudioEventMap,
  AudioEventHandler,
} from "./audioNativeEvents";
import {
  asBoolean,
  buildProxyStreamUrl,
  classifyEndFileError,
  describeError,
  LOADFILE_DEADLINE_MS,
  LOADFILE_RESTART_MAX_ATTEMPTS,
  MPV_BOOL,
  MPV_COMMANDS,
  MPV_PROPERTY_ARGS,
  MPV_PROPERTIES,
  MPV_VIDEO,
  parseProxyError,
  RELOAD_SHUTDOWN_TIMEOUT_MS,
  SEEK_ACK_TIMEOUT_MS,
  STALL_MIN_RESUME_SECS,
  TAURI_COMMANDS,
  toTimeRanges,
  VIDEO_OUTPUT_WATCHDOG_MS,
  withStallQueryTimeout,
  type MpvEventCallbacks,
  type MpvRange,
} from "./mpvProtocol";
import {
  BufferingTracker,
  StallReconciler,
  type StallTruth,
  TimePosWatchdog,
} from "./mpvPlaybackMachines";
import {
  buildEventIdentity,
  isSeekAckReport,
  parseStallTruth,
  proxyStatusForStream,
  tagPayload,
  videoOutputResumeTarget,
} from "./mpvAudio/derive";
import { detachListeners, EventHub } from "./mpvAudio/eventHub";
import { EngineSession } from "./mpvAudio/engineSession";
import { logError, logWarn } from "./mpvAudio/log";
import { PlaybackTimers } from "./mpvAudio/playbackTimers";
import type { ProxyErrorRecord } from "./mpvAudio/types";
import { VolumeController } from "./mpvAudio/volume";
import { TimeInterpolator } from "./timeInterpolator";
import {
  finishPlaybackTimeline,
  isTimelineFinishedFor,
  markPlayback,
  startPlaybackTimeline,
} from "./playbackTiming";

/** MpvEngine — mpv sidecar playback over Tauri JSON IPC; Rust contract + watchdog in mpvProtocol.ts. */

export class MpvAudioController {
  private hub = new EventHub();
  private unlistenFns: UnlistenFn[] = [];
  /** Track id of the play attempt whose timing timeline is live. The engine
   *  is the only place that sees loadfile/file-loaded/vo/first-frame, so it
   *  owns the timeline once the click has been stamped by the hook. A field
   *  (not extra context state) so a late event of a superseded attempt is
   *  attributed to the track that actually owns it. */
  private timingTrackId: string | null = null;
  /** Monotonic id of the latest load request that supersedes the current
   *  playback (a track switch, never a same-track no-op/resume click). A
   *  deadline restart captured the id it belongs to and must never reload a
   *  superseded track over the newcomer (F8-1). */
  private loadRequestSeq = 0;
  /** Why (R2.1): engine load identity paired with `currentTrackId` at
   *  beginTrack — every load the engine begins (switch, retry, deadline
   *  restart) mints a new attempt, so consumers can tell an event of a
   *  previous load from the current one even on the same track id. Distinct
   *  from `loadRequestSeq` (supersede tracking, F8-1) and from the
   *  intent-level attemptId of RC-1/R3.1. Monotonic; never reset. */
  private loadAttemptSeq = 0;
  /** Latest `stream-proxy-error` for the current stream (R05) — state only,
   *  never a display channel: mpv's end-file is the single place an error
   *  surfaces (the two events describe the same failure — dedupe). */
  private lastProxyError: ProxyErrorRecord | null = null;
  /**
   * The RAW `paused-for-cache` fact mpv last reported. Kept even while the
   * user paused: the user's pause suppresses the UI SIGNAL, not the fact, and
   * the tracker is re-synced with this value on resume — so it always knows
   * whether mpv is stalled NOW, not what it was when the user paused.
   */
  private lastPausedForCache = false;
  private lastTrack: Track | null = null;
  private currentTrackId: string | null = null;
  private playbackFinished = true;
  private paused = false;
  // Why (R3.2): engine-owned playback truth. The engine no longer reads OR
  // writes the store — the policy adapter projects every fact it emits. A
  // load starts rolling unless the user paused in the load window (pauseIntent
  // is consumed by beginTrack), pause/play property pushes flip this, and
  // terminal outcomes/release clear it. The watchdog, interpolator and
  // reconciler gate on it (the reconciler also re-checks paused/finished so a
  // stale flag can never look active).
  private playing = false;
  // Why (RC1/RC5): mpv's playback chain is UP for the current attempt
  // (`playback-restart`). `playing` alone is true from the loadfile on, so
  // only this fact may arm the time-pos watchdog (it polls `time-pos` over
  // IPC) and dismiss the startup loader — a track that was loaded but never
  // started is not a track that is playing.
  private chainReady = false;
  // Why (F5-6/F8-2): pause() is fire-and-forget and no-ops before beginTrack,
  // so a pause requested inside the load window (or before a deadline sidecar
  // restart) would leave no trace — beginTrack then forced mpv back to play
  // and the pause=false push dragged the store to playing. This latch records
  // "the user asked to pause" until an explicit play request supersedes it.
  // The store is deliberately NOT the source: playbackFailure/end-file set
  // isPlaying=false with no user pause, and a retry (retryCurrentTrack) must
  // still start playing, not resume pinned.
  private pauseIntent = false;
  // Why (F8-6): a crash mid-loadfile fires BOTH onEngineClosed and the
  // command-rejection catch — this latch keeps a single terminal failure
  // surface (error/log/store) per load attempt. Reset at every new attempt
  // (playTrack entry / a deadline restart / beginTrack) and on release.
  private failureSurfacedForAttempt = false;
  private currentTime = 0;
  private duration = 0;
  private cacheRanges: MpvRange[] = [];
  private pendingSeek: number | null = null;
  // Why (S1): mpv's time-pos push chain + watchdog polls can still carry
  // pre-seek values in flight. Until a report lands within tolerance of the
  // requested target, every time-pos is either stale or unacknowledged.
  private seekTarget: number | null = null;
  /** Sidecar restarts spent on the current load (bounded by
   *  LOADFILE_RESTART_MAX_ATTEMPTS, reset per user/UI load attempt). */
  private loadRestarts = 0;
  /**
   * Video-output watchdog (audio -> video black screen): the latest
   * `vo-configured` push — true once mpv has a live video output for the
   * current load. Reset at the start of every loadTrack (see below), so a
   * previous video's `true` can never satisfy a new load.
   */
  private voConfigured = false;
  /** Last `current-vo` push (diagnostic only — the watchdog decides on
   *  `vo-configured`, this only names the driver in its log line). */
  private lastCurrentVo: string | null = null;
  /** Last REAL time-pos (property pushes + watchdog backfill only — the
   *  interpolator's synthetic clock never writes here, so a value > 0 is
   *  proof audio bytes are actually flowing). */
  private lastRealTimePos = 0;
  /** What the armed watchdog belongs to: the track + load attempt + session
   *  epoch it was armed for. The fire-time checks compare against these so
   *  a superseded load can never retry (or fail) the track that replaced it. */
  private videoOutputWatchdogArmed: {
    trackId: string;
    attempt: number;
    epoch: number;
  } | null = null;
  /** Track id the single video-output retry was already spent on. Per
   *  TRACK, not per attempt: the retry reload mints a new attempt (and
   *  re-arms the watchdog), so a per-attempt budget would loop forever.
   *  Cleared when a different track loads. */
  private videoOutputRetryTrackId: string | null = null;
  /** F5 reload in progress: the engine is being shut down for a page
   *  refresh. Playback entry points stay locked and late end-file/ipc-closed
   *  events are ignored until the page goes away (or the shutdown fails and
   *  this flag reopens for a retry). */
  private reloadInProgress = false;
  /** Shared reload-shutdown promise: concurrent reload requests join the
   *  first one instead of issuing a second `mpv_shutdown`. */
  private reloadShutdown: Promise<void> | null = null;
  // Why: guards the once-per-track `first-audio` emit so interpolated
  // timeupdates (which bypass onTimeUpdate) can never fake it.
  private firstAudioEmitted = false;
  private readonly volumeCtrl: VolumeController;
  /** Owns the ONE playback timer registry (R1.5) and the two emit throttle
   *  windows — assigned first in the constructor, before the machines that
   *  arm their intervals through its registry. */
  private readonly playbackTimers: PlaybackTimers;
  private readonly buffering: BufferingTracker;
  private readonly watchdog: TimePosWatchdog;
  private readonly interpolator: TimeInterpolator;
  /**
   * Pinned-playhead self-heal (mpv can freeze time-pos with no end-file/error
   * ever arriving — the clock stops with zero logs and only an app restart
   * used to cure it): poll the truth while progress is silent, settle a
   * spinner whose paused-for-cache=false was lost, reload the stream after a
   * bounded pin, then surface a bounded error the user can retry.
   */
  private readonly reconciler: StallReconciler;
  private readonly events: MpvEventCallbacks;
  /** Engine lifecycle/connection state (spawn dedupe, epochs, proxy port). */
  private readonly session: EngineSession;

  /**
   * Why the collaborators are built here and not as field initializers: they
   * form a dependency chain — the timer registry must exist before the
   * machines take it, and `events` must exist before the session that
   * dispatches into it. Field order used to encode that chain implicitly;
   * this constructor states it in one place.
   */
  constructor() {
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
    this.reconciler = new StallReconciler(
      {
        isActive: () => this.playing && !this.paused && !this.playbackFinished,
        isBusy: () => this.seekTarget !== null,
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
    this.events = {
      onTimeUpdate: (time) => {
        if (this.seekTarget !== null) {
          // Seek ack (S1): drop every report that is not close to the target —
          // queued pre-seek pushes and in-flight watchdog polls both land here,
          // so this single filter protects the clock, the interpolator base,
          // first-audio and the spinner tick from stale regressions.
          if (!isSeekAckReport(time, this.seekTarget)) return;
          this.clearSeekAck();
        }
        this.currentTime = time;
        // Real time-pos only (see the field comment): the video-output
        // watchdog reads this as its "audio is actually flowing" proof.
        this.lastRealTimePos = time;
        this.interpolator.noteRealTime(time);
        this.watchdog.noteEmit();
        this.reconciler.noteTick(time);
        this.buffering.onTimeTick(time);
        // Why: only the REAL mpv push path proves audio bytes flow — the
        // interpolator calls emitTimeupdate directly and never lands here.
        if (!this.firstAudioEmitted) {
          this.firstAudioEmitted = true;
          // Timing: the first REAL time-pos push is the only proof audio bytes
          // are flowing (the interpolator never lands here), so this is the
          // honest first-frame milestone — no new Rust event is needed.
          markPlayback("firstFrame", {
            trackId: this.currentTrackId ?? undefined,
          });
          this.emit("first-audio", undefined);
        }
        this.emitTimeupdate(time);
      },
      onDuration: (dur) => {
        this.duration = dur;
        this.emit("durationchange", { duration: dur });
      },
      onPauseChange: (paused) => {
        this.paused = paused;
        // Why (R3): mpv's `pause` is process-global — an observe push can arrive
        // with no track loaded (spawn), after end-file, or between tracks. Only
        // an active track may drive the store or arm timers; this.paused above
        // still records the engine truth unconditionally.
        const active = this.currentTrackId !== null && !this.playbackFinished;
        if (paused) {
          // Stop unconditionally (idempotent): a stray pause=true must never
          // leave orphan timers behind, even for an inactive engine.
          // Drop the base: elapsed wall time during the pause must never drift
          // into the interpolation when playback resumes.
          this.interpolator.reset();
          this.watchdog.stop();
          this.reconciler.stop();
          // Why (W14): a user pause is NOT buffering — the spinner must turn
          // off, or the UI spins forever over a paused track.
          this.buffering.settle();
          // The user's pause takes over from mpv's cache state: forget the
          // stall, so a stale "active" stall can neither block the tick-pair
          // settle nor make the 8s net re-arm forever while the user is paused.
          this.buffering.clearStall();
          if (!active) return;
          this.emit("pause", undefined);
          this.playing = false;
        } else {
          if (!active) return;
          // Re-sync the tracker with the RAW cache fact: after the resume it
          // must know whether mpv is stalled NOW (a real stall after the resume
          // has to show), not what it was when the user paused.
          this.buffering.reportMpvBuffering(this.lastPausedForCache);
          // v3: pause=false no longer settles the spinner (S3/S4) — it also
          // follows a switch-while-paused clearing mpv's global flag, proving
          // nothing about audio flow. Truth settles via ticks/end-file/mpv.
          this.emit("play", undefined);
          this.playing = true;
          this.watchdog.start();
          this.reconciler.start();
          this.interpolator.start();
        }
      },
      onBuffering: (isBuffering) => {
        this.lastPausedForCache = isBuffering;
        // Why: a user pause is NOT buffering. mpv computes `paused-for-cache`
        // from the cache state alone — it does not depend on the user's pause —
        // so a push can arrive while the user paused. Promoting the spinner
        // there would misrepresent a deliberate pause as a wait for the cache,
        // and the UI trusts this signal as the engine's single truth. The raw
        // fact is kept and replayed on resume.
        if (this.paused) return;
        this.buffering.reportMpvBuffering(isBuffering);
      },
      onCacheState: (ranges) => {
        this.cacheRanges = ranges;
        this.emitProgress();
      },
      onFileLoaded: () => {
        // The load completed: the wedged-chain deadline no longer applies.
        this.clearLoadDeadline();
        markPlayback("fileLoaded", {
          trackId: this.currentTrackId ?? undefined,
        });
        this.applyPendingSeek();
        // Why: mpv's pause flag does not change across a loadfile replace, so
        // track N>1 never gets a pause=false event — file-loaded is the moment
        // the stall reconciler must be (re)armed. The time-pos watchdog is NOT
        // armed here: only mpv's `playback-restart` proves the chain is up.
        this.reconciler.start();
      },
      onPlaybackRestart: () => {
        // Why (RC4/RC5): mpv's playback chain is UP for this attempt — the
        // only proof that playback really started. It dismisses the startup
        // loader (nothing else may) and arms the time-pos watchdog.
        this.chainReady = true;
        this.buffering.onPlaybackStart();
        this.watchdog.start();
      },
      onEndFile: (outcome, mpvError) => {
        // A reload shutdown is commandeered by the user, not a playback failure:
        // mpv may report end-file while going down — never auto-advance or
        // surface an error for it.
        if (this.reloadInProgress) return;
        this.playbackFinished = true;
        this.playing = false;
        this.clearLoadDeadline();
        this.clearVideoOutputWatchdog();
        this.interpolator.reset();
        // Why (S4): the track is terminal — no more ticks can confirm progress,
        // so the spinner must not ride the 8s safety net (eof and error alike).
        this.buffering.settle();
        this.watchdog.stop();
        this.reconciler.stop();
        if (outcome === "eof") {
          this.emit("ended", undefined);
          return;
        }
        const proxyStatus = this.proxyStatusForCurrentStream();
        if (classifyEndFileError(mpvError, proxyStatus) === "network") {
          // Why (R02-1): a transport failure is retryable — do NOT mark the
          // track broken and do NOT auto-advance (same surface as a failed
          // command), unlike the terminal format_error path below.
          this.playbackFailure("end-file-network-error", mpvError);
          return;
        }
        this.emitEndFileError();
      },
      onEngineClosed: (cause) => {
        // The reload shutdown closes the engine on purpose — the "engine died"
        // surface (log/error/reset) belongs to a real crash, not to the refresh.
        if (this.reloadInProgress) return;
        // Why (R02-2): mpv died without an end-file — nothing else tells the
        // engine; reset lifecycle so the next playTrack respawns via mpv_spawn.
        logError(`mpv engine closed: ${cause}`);
        this.session.markEngineClosed();
        this.clearLoadDeadline();
        detachListeners(this.unlistenFns);
        this.unlistenFns = [];
        this.playbackFinished = true;
        this.watchdog.stop();
        this.reconciler.stop();
        this.interpolator.reset();
        // playbackFailure dedupes (F8-6): if the command-rejection catch
        // surfaced this same crash already, this call is the no-op duplicate.
        // Why `engine_closed`, not `network_interrupted`: the pipe EOF says
        // nothing about the network — mpv can die on a wedged chain, an OOM or
        // a sidecar crash mid-download. Labelling it a network loss told the
        // user to check their connection for a failure that has none. Only the
        // end-file classification path (classifyEndFileError) speaks about the
        // network, so `engine_closed` is the honest code here. Recovery is
        // untouched: the same resets + the next playTrack respawn apply.
        this.playbackFailure(
          "mpv-engine-closed",
          cause,
          undefined,
          "engine_closed",
        );
      },
      onMalformed: (detail) => {
        logWarn(detail);
      },
      onVoConfigured: (configured) => {
        this.voConfigured = configured;
        if (configured) {
          // Timing: mpv configures the VO before the first frame can present, so
          // this observer push is the existing "vo-configured" milestone.
          markPlayback("vo", { trackId: this.currentTrackId ?? undefined });
          // The VO is live: the video-output watchdog has nothing left to
          // watch for this load (a presented first frame implies this too —
          // mpv configures the VO before the first frame can present — so no
          // separate first-frame signal is needed here).
          this.clearVideoOutputWatchdog();
        }
      },
      onCurrentVo: (currentVo) => {
        this.lastCurrentVo = currentVo;
      },
    };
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
    });
    this.volumeCtrl = new VolumeController({
      isEngineStarted: () => this.session.isStarted,
      sendCommand: (cmd) => this.sendCommand(cmd),
    });
  }

  /** Read-only observability bridge: the epoch/conn state lives in the
   *  session, but guard tests pin its resets through these property reads. */
  protected get engineEpoch(): number {
    return this.session.engineEpoch;
  }

  protected get engineConn(): number | null {
    return this.session.engineConn;
  }

  public on<K extends keyof AudioEventMap>(
    event: K,
    handler: AudioEventHandler<K>,
  ): () => void {
    return this.hub.on(event, handler);
  }

  /** Identity attached to every emitted event (R2.1). `trackIdOverride`
   *  attributes an event to a load target the engine has not begun yet (a
   *  failed new load); such an event carries no attempt — no engine load
   *  identity exists for it. A missing current track yields `{}` so the
   *  event stays untagged and consumers keep legacy behavior. */
  private eventIdentity(trackIdOverride?: string): AudioEventIdentity {
    return buildEventIdentity(
      this.currentTrackId,
      this.loadAttemptSeq,
      trackIdOverride,
    );
  }

  private emit<K extends keyof AudioEventMap>(
    event: K,
    payload: AudioEventMap[K],
    trackIdOverride?: string,
  ) {
    const handlers = this.hub.handlersFor(event);
    if (handlers) {
      const tagged = tagPayload(this.eventIdentity(trackIdOverride), payload);
      handlers.forEach((h) => {
        h(tagged);
      });
    }
  }

  private emitTimeupdate(time: number): void {
    this.playbackTimers.emitTimeUpdateThrottled(() => {
      this.emit("timeupdate", { currentTime: time, duration: this.duration });
    });
  }

  private emitProgress(): void {
    this.playbackTimers.emitProgressThrottled(() => {
      this.emit("progress", undefined);
    });
  }

  /** Record one `stream-proxy-error` payload (R05): status memory only. */
  private noteProxyError(payload: unknown): void {
    const parsed = parseProxyError(payload);
    if (parsed === null) {
      logWarn("stream-proxy-error payload malformed (skipped)");
      return;
    }
    this.lastProxyError = parsed;
  }

  /** The proxy status usable for THIS stream only — a stale event (other
   *  fileId, previous stream) must never steer end-file classification. */
  private proxyStatusForCurrentStream(): number | null {
    return proxyStatusForStream(this.lastProxyError, this.currentTrackId);
  }

  private emitEndFileError(): void {
    logError("mpv end-file reason=error (track failed to play)");
    this.emit("error", {
      message: "File lỗi định dạng, đang bỏ qua...",
      code: "format_error",
    });
    // Why: parity with the old web engine (git 71bc085^: error THEN ended) —
    // `ended` is what drives auto-advance. PlayerBar marks the track broken on
    // the error and its storm guard caps the retry loop, so the queue moves on.
    this.emit("ended", undefined);
  }

  private async sendCommand(cmd: string[]): Promise<unknown> {
    return invoke(TAURI_COMMANDS.mpvCommand, { cmd });
  }

  /** Why (F8-1): true when a load-deadline's load was superseded while the
   *  restart awaited — released, a newer track request, or a terminal outcome.
   *  A method (not inline field reads) so TypeScript's flow narrowing cannot
   *  freeze the fields across the restart's awaits. */
  private deadlineSuperseded(
    epoch: number,
    trackId: string,
    seq: number,
  ): boolean {
    return (
      this.session.isStale(epoch) ||
      this.playbackFinished ||
      this.currentTrackId !== trackId ||
      this.loadRequestSeq !== seq
    );
  }

  private beginTrack(track: Track, startTime?: number): void {
    this.lastTrack = track;
    this.currentTrackId = track.id;
    // Timing: an engine-owned load that no click started (deadline restart,
    // recovery reload) opens its own timeline; a click-driven one is already
    // live because the hook stamped the intent earlier, which is the point —
    // startedAt is the click, not the loadfile. A track whose attempt already
    // reached its terminal event must NOT be re-opened: a recovery reload of
    // the same track would otherwise emit a second log entry for one click.
    if (this.timingTrackId !== track.id && !isTimelineFinishedFor(track.id)) {
      this.timingTrackId = track.id;
      startPlaybackTimeline(track.id);
    }
    this.loadAttemptSeq += 1;
    this.playbackFinished = false;
    // A live track starts its own failure scope (F8-6).
    this.failureSurfacedForAttempt = false;
    // Why (W17): a new attempt has no playback chain yet — the previous
    // attempt's `playback-restart` must not arm this one.
    this.chainReady = false;
    // A new stream resets the proxy-error signal: an event from the previous
    // track must never classify THIS track's end-file (R05).
    this.lastProxyError = null;
    // The raw cache fact belongs to the previous stream: a new track starts
    // with "no stall known" until mpv reports one.
    this.lastPausedForCache = false;
    // mpv resets the playhead on loadfile replace — report 0 immediately (plan 2.3 race rule).
    this.currentTime = 0;
    this.duration = 0;
    this.cacheRanges = [];
    this.pendingSeek = startTime ?? null;
    // Why: a new track invalidates any seek filter from the previous one.
    this.clearSeekAck();
    this.playbackTimers.resetForTrack();
    // Why: a new track has produced no audio yet — re-arm first-audio.
    this.firstAudioEmitted = false;
    // mpv's pause flag is process-global and a loadfile never resets it: a
    // switch made while mpv is paused would start the new track frozen, and a
    // lost `pause` push (the property-push class TimePosWatchdog covers) meant
    // the cached flag below never learned the real state — the new track then
    // stayed silent while the app believed it played. Clear the flag for a
    // newly loaded track — EXCEPT when the user paused inside the load window
    // or before a deadline sidecar restart: that intent is consumed here, so
    // the reload comes up pinned instead of erasing the pause (F5-6/F8-2).
    // Consumed BEFORE the machines below: the interpolator is armed off
    // `playing` and a fresh load must already know whether it starts rolling
    // (R3.2).
    const keepPaused = this.pauseIntent;
    this.pauseIntent = false;
    this.paused = keepPaused;
    // R3.2: the load begins rolling unless the user paused in the load window
    // — the same fact the (former) store carried in from the play intent.
    this.playing = !keepPaused;
    // New track: no truth for it yet — the interpolator stays silent until
    // the first real time-pos push of THIS track (never drift from the old).
    this.interpolator.reset();
    this.interpolator.start();
    // Fresh track, fresh stall window: drop the previous track's baselines
    // and its (possibly spent) recovery budget.
    this.reconciler.reset();
    // Why (R2): stop() bumps the watchdog generation, so a poll of the
    // PREVIOUS track already awaiting its IPC reply can never land on this
    // one (onFileLoaded re-arms for the new track).
    this.watchdog.stop();
    this.armLoadDeadline(track.id);
    // Video-output watchdog (audio -> video black screen): a new track gets
    // a fresh retry budget only when it is a DIFFERENT track — the retry
    // reload below mints a new attempt for the SAME track and must not
    // reset the budget, or the watchdog would loop forever. Audio tracks
    // never arm it (no VO is expected for them).
    if (
      this.videoOutputRetryTrackId !== null &&
      this.videoOutputRetryTrackId !== track.id
    ) {
      this.videoOutputRetryTrackId = null;
    }
    this.armVideoOutputWatchdog(track);
    // Why (R4): the buffering session state (sticky stall flag, tick
    // baselines, safety net) belongs to the previous track — the new track
    // must start clean instead of inheriting a spinner it cannot settle.
    this.buffering.resetForTrack();
    void this.sendCommand([
      MPV_COMMANDS.setProperty,
      MPV_PROPERTY_ARGS.pause,
      keepPaused ? MPV_BOOL.yes : MPV_BOOL.no,
    ]).catch((e: unknown) => {
      logWarn(`initial-pause-apply-failed: ${describeError(e)}`);
    });
  }

  /**
   * @param code the surfaced error code. Defaults to `network_interrupted`
   *   because every transport-ish caller (end-file network classification,
   *   command rejection, stall/deadline exhaustion) IS a network failure; the
   *   engine-death path passes `engine_closed` explicitly (see onEngineClosed).
   * @param message the surfaced message. Defaults to the generic
   *   "cannot play" copy; the video-output path passes its own so the toast
   *   can say the picture (not the sound) failed.
   */
  private playbackFailure(
    where: string,
    e: unknown,
    trackIdOverride?: string,
    code: string = "network_interrupted",
    message: string = "Không phát được tệp này, hãy thử lại.",
  ): void {
    // Why (F8-6): one failure surface per attempt — a crash mid-loadfile
    // fires both onEngineClosed and the command-rejection catch, and only
    // the first may surface (log/error/store), whichever order they land in.
    if (this.failureSurfacedForAttempt) return;
    this.failureSurfacedForAttempt = true;
    // Timing: a failed load is a terminal event for the attempt — close the
    // timeline with the failure site as the reason (one entry, nothing else
    // will report for this attempt).
    finishPlaybackTimeline(where);
    // The load is terminal either way: a video-output timer for it must
    // never fire (and retry) after the failure surfaced.
    this.clearVideoOutputWatchdog();
    // Why (F8-5): a failed load/command is terminal — without this flag a
    // later playTrack of the same track took the same-track resume branch
    // (no-op, or a resume command into the same broken engine) instead of
    // reloading. All other callers set it before surfacing already.
    this.playbackFinished = true;
    this.playing = false;
    logError(`${where}: ${describeError(e)}`);
    // Why (S4): a failed command means no ticks will ever confirm progress —
    // never leave the spinner hanging on a dead path.
    this.buffering.settle();
    this.emit(
      "error",
      {
        message,
        code,
      },
      trackIdOverride,
    );
  }

  public async playTrack(track: Track, startTime?: number): Promise<void> {
    // The reload flow owns the engine until the page goes away: a late click
    // must not load a track into an engine that is being shut down.
    if (this.reloadInProgress) return;
    const epoch = this.session.epoch;
    // Any explicit play request supersedes a pending pause intent — including
    // a retry after a failure, where the store is false without a user pause.
    this.pauseIntent = false;
    // A fresh attempt owns a fresh failure surface (F8-6).
    this.failureSurfacedForAttempt = false;
    try {
      if (this.currentTrackId === track.id && !this.playbackFinished) {
        // Same-track replay: paused -> resume only; playing -> no-op (web parity).
        if (this.paused) {
          await this.sendCommand([
            MPV_COMMANDS.setProperty,
            MPV_PROPERTY_ARGS.pause,
            MPV_BOOL.no,
          ]);
        }
        return;
      }
      // Why (F8-1): only a request that actually changes the track supersedes
      // an in-flight deadline restart of the previous one. Same-track
      // no-op/resume clicks deliberately do not bump: the restart's reload is
      // still the cure for the track they refer to.
      this.loadRequestSeq += 1;
      if (!(await this.session.ensureStarted(epoch))) return;
      // Why: release() mid-start must abort silently — no loadfile into a
      // shutdown mpv and no state resurrection after the teardown.
      if (this.session.isStale(epoch)) return;
      // A user/UI load attempt owns a fresh sidecar-restart budget (the
      // restart-reload below must NOT reset its own budget).
      this.loadRestarts = 0;
      await this.loadTrack(track, startTime, epoch);
    } catch (e: unknown) {
      // Why: a command failing because release() tore the engine down is not
      // a playback failure — release paths are deliberately silent.
      if (this.session.isStale(epoch)) return;
      // Why (R2.1): this failure is ABOUT the requested track, which the
      // engine may not have begun yet (loadfile/command rejected) — attribute
      // it to that target so a track-switch failure still surfaces on it.
      this.playbackFailure("play-track-failed", e, track.id);
    }
  }

  /** Issue one `loadfile replace` for a track and begin its per-track
   *  bookkeeping (spinner, pause flag, load deadline). Shared by the user
   *  load path and the load-deadline sidecar restart. */
  private async loadTrack(
    track: Track,
    startTime: number | undefined,
    epoch: number,
    requestSeq?: number,
  ): Promise<void> {
    const port = await this.session.ensureProxyPort();
    if (this.session.isStale(epoch)) return;
    // Video-output watchdog: reset the VO signal BEFORE the load starts, so
    // a push for the previous load (delivered late, or the previous video's
    // `true`) can never satisfy this one. Reset here — not in beginTrack,
    // which runs after the loadfile — because a `vo-configured=true` push
    // for THIS load can already arrive while the commands below are in
    // flight, and beginTrack would erase it.
    this.voConfigured = false;
    this.lastCurrentVo = null;
    this.lastRealTimePos = 0;
    // Phase B: mpv's `video` is a PROCESS-GLOBAL option (like `pause`), so it
    // is set on EVERY load — a video->audio switch must turn the video output
    // back off or the last movie's window stays up. Set before the loadfile so
    // the engine never even opens a video decoder for an audio track: `no` is
    // byte-identical to the `--no-video` startup flag this replaced, and the
    // value comes from the track's own kind (unknown name -> audio).
    const videoValue =
      classifyMediaKind(track.originalName ?? track.title) === MEDIA_KIND_VIDEO
        ? MPV_VIDEO.on
        : MPV_VIDEO.off;
    await this.sendCommand([
      MPV_COMMANDS.setProperty,
      MPV_PROPERTY_ARGS.video,
      videoValue,
    ]);
    if (this.session.isStale(epoch)) return;
    const reply = await this.sendCommand([
      MPV_COMMANDS.loadfile,
      // Same localhost Range proxy URL as audio — video needs no new scheme,
      // no token and no Drive URL.
      buildProxyStreamUrl(track.id, port),
      MPV_COMMANDS.replace,
    ]);
    // Timing: the loadfile command has been accepted by mpv (the reply landed)
    // — this is the last point the app controls before demux/decode.
    markPlayback("loadfile", { trackId: track.id });
    this.session.noteLoadEpoch(reply);
    if (this.session.isStale(epoch)) return;
    // Why (F8-1): a deadline restart's reload must not begin the stale track
    // if a newer load request landed while the loadfile reply was in flight —
    // the loadfile itself predates the switch, but the newcomer owns the
    // engine state and must not be superseded by beginTrack(track).
    if (requestSeq !== undefined && this.loadRequestSeq !== requestSeq) return;
    this.beginTrack(track, startTime);
    // v3 (S2): a new track promotes the spinner immediately — waiting for
    // the 250ms display delay left a no-source gap between first-audio and
    // the promote (the button flashed the Pause icon mid-load).
    this.buffering.request(true);
  }

  public togglePlay(): void {
    if (this.reloadInProgress) return;
    if (!this.lastTrack) return;
    if (this.playbackFinished) {
      // Mirror HTMLMediaElement.play() on an ended element: restart from top.
      void this.playTrack(this.lastTrack);
      return;
    }
    const resuming = this.paused;
    // Keep the latch in step with the command sent: a toggle that pauses is a
    // pause intent for the next load, a resume supersedes an older one.
    this.pauseIntent = !resuming;
    void this.sendCommand([
      MPV_COMMANDS.setProperty,
      MPV_PROPERTY_ARGS.pause,
      resuming ? MPV_BOOL.no : MPV_BOOL.yes,
    ]).catch((e: unknown) => {
      logWarn(`toggle-play-failed: ${describeError(e)}`);
    });
  }

  public pause(): void {
    // Record the intent BEFORE the no-op guards: in the load window there is
    // no track yet, so the request has nowhere to land until beginTrack —
    // dropping it here is exactly how the user's pause was swallowed (F5-6).
    this.pauseIntent = true;
    if (!this.currentTrackId || this.playbackFinished) return;
    void this.sendCommand([
      MPV_COMMANDS.setProperty,
      MPV_PROPERTY_ARGS.pause,
      MPV_BOOL.yes,
    ]).catch((e: unknown) => {
      logWarn(`pause-failed: ${describeError(e)}`);
    });
  }

  public seek(time: number): void {
    // Symmetric with pause(): after end-file there is no live track — a seek
    // would hit an idle mpv, reject, and arm a dead spinner window.
    if (!this.currentTrackId || this.playbackFinished) {
      logWarn(`seek dropped: no active track, requested=${String(time)}s`);
      return;
    }
    this.sendSeek(time);
  }

  public setVolume(vol: number): void {
    this.volumeCtrl.setVolume(vol);
  }

  public toggleMute(): boolean {
    return this.volumeCtrl.toggleMute();
  }

  public getVolume(): number {
    return this.volumeCtrl.getVolume();
  }
  public isMuted(): boolean {
    return this.volumeCtrl.isMuted();
  }
  public getCurrentTime(): number {
    return this.currentTime;
  }

  /**
   * Identity of the track the engine is actually on (R2.4a/SC6) — null before
   * the first load and after release(). Consumers that pair engine readings
   * with a store track must check this first (mpvAudio.ts:103).
   */
  public getCurrentTrackId(): string | null {
    return this.currentTrackId;
  }

  public getDuration(): number {
    return this.duration;
  }

  public getBuffered(): BufferedSource {
    return {
      duration: this.duration,
      currentTime: this.currentTime,
      buffered: toTimeRanges(this.cacheRanges),
    };
  }

  /**
   * The localhost port of the stream proxy this engine is streaming through.
   *
   * Exposed for readers that must fetch a DIFFERENT slice of the file the player
   * is already streaming (embedded chapters today). It delegates to the
   * session's own `ensureProxyPort` — the exact call `loadTrack` makes — so
   * there is ONE proxy lifetime: no second port, no second start command, and no
   * way for a reader to point at a proxy the player is not using. It resolves
   * the memoized port when the proxy is already up (the normal case after
   * `first-audio`), and starts it otherwise.
   *
   * Rejects on a failed `stream_proxy_start`: the caller (a decoration-only
   * read) decides whether that is worth reporting, which it is not.
   */
  public getProxyPort(): Promise<number> {
    return this.session.ensureProxyPort();
  }

  /** Live playback timers (R1.5) — 0 after release(), by invariant. */
  public activeTimerCount(): number {
    return this.playbackTimers.activeTimerCount();
  }

  /** Names of the live playback timers, for tests/diagnostics (R1.5). */
  public activeTimerNames(): string[] {
    return this.playbackTimers.activeTimerNames();
  }

  public release(): void {
    // Why: bump FIRST so every in-flight continuation (listener attach, spawn,
    // loadfile) observes the teardown at its next await boundary and aborts.
    this.session.beginRelease();
    this.teardownReleasedState();
    // A reload shutdown already owns the single mpv_shutdown call.
    if (!this.reloadInProgress) {
      void invoke(TAURI_COMMANDS.mpvShutdown).catch((e: unknown) => {
        logWarn(`mpv-shutdown-failed: ${describeError(e)}`);
      });
    }
  }

  /**
   * Stop the native engine and resolve only once the shutdown completed — the
   * F5 refresh path. The WebView reload must not start while mpv is
   * still playing (the engine lives in the Rust process, not in the page).
   * Listeners/state are torn down only after the shutdown resolves.
   *
   * The timeout bounds THIS wait, it never cancels the Rust command and is
   * never evidence that the engine stopped: after a timeout the controller
   * stays locked (no Play/spawn) and a retry joins the SAME `mpv_shutdown`.
   * Only a successful native reply reopens the page lifecycle.
   */
  public shutdownForReload(): Promise<void> {
    // Lock first, for every attempt: during an unresolved teardown no
    // playback entry point may start a second native session.
    this.reloadInProgress = true;
    if (this.reloadShutdown === null) {
      // Invalidate in-flight continuations before the engine goes away.
      this.session.beginRelease();
      this.reloadShutdown = this.runReloadShutdown();
    }
    return withStallQueryTimeout(
      this.reloadShutdown,
      RELOAD_SHUTDOWN_TIMEOUT_MS,
    );
  }

  /** One native shutdown + local teardown, shared by every reload attempt.
   *  A rejection clears the memo so a retry issues a fresh `mpv_shutdown`
   *  (Rust answers from its real lifecycle state); playback stays locked. */
  private async runReloadShutdown(): Promise<void> {
    try {
      await invoke(TAURI_COMMANDS.mpvShutdown);
      this.teardownReleasedState();
    } catch (e: unknown) {
      // Never cache a rejected attempt: a later F5 must run a fresh one
      // (Rust reports the true lifecycle state). Playback stays locked.
      this.reloadShutdown = null;
      throw e;
    }
  }

  /** Shared release teardown: detach the listeners, finish the lifecycle and
   *  reset every playback-owned field/timer. Runs for release() and for the
   *  successful reload shutdown; never issues mpv_shutdown itself. */
  private teardownReleasedState(): void {
    detachListeners(this.unlistenFns);
    this.unlistenFns = [];
    this.session.finishRelease();
    this.lastProxyError = null;
    this.lastPausedForCache = false;
    this.lastTrack = null;
    this.currentTrackId = null;
    // Timing: the release is terminal for the attempt in flight — report what
    // was observed instead of leaking its marks into the next track.
    finishPlaybackTimeline("release");
    this.timingTrackId = null;
    this.playbackFinished = true;
    this.paused = false;
    this.playing = false;
    this.chainReady = false;
    this.pauseIntent = false;
    this.failureSurfacedForAttempt = false;
    this.currentTime = 0;
    this.duration = 0;
    this.cacheRanges = [];
    this.pendingSeek = null;
    this.clearSeekAck();
    // Why: torn-down engine owns no track — stale flag must not suppress
    // the next track's first-audio after re-spawn.
    this.firstAudioEmitted = false;
    this.buffering.cancel();
    this.watchdog.stop();
    // Stop first (kills the interval), then a clean slate for the next engine.
    this.reconciler.stop();
    this.reconciler.reset();
    this.playbackTimers.release();
    this.clearVideoOutputWatchdog();
    this.loadRestarts = 0;
    this.interpolator.reset();
  }

  /**
   * S1 seek-ack: snap the clock to the target, filter stale pre-seek reports
   * until mpv confirms, and re-arm the spinner (display-delay anti-flash).
   */
  private sendSeek(target: number): void {
    this.clearSeekAck();
    this.seekTarget = target;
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
    this.playbackTimers.armSeekFailsafe(SEEK_ACK_TIMEOUT_MS, () => {
      this.seekTarget = null;
    });
    this.buffering.request();
    void this.sendCommand([
      MPV_COMMANDS.seek,
      String(target),
      MPV_COMMANDS.absolute,
    ]).catch((e: unknown) => {
      // A failed seek cannot ack: unfilter at once instead of waiting out the
      // failsafe timer.
      this.clearSeekAck();
      logWarn(`seek-failed: ${describeError(e)}`);
    });
  }

  /** Drops the seek-ack filter + its failsafe (ack, new track, release). */
  private clearSeekAck(): void {
    this.seekTarget = null;
    this.playbackTimers.clearSeekFailsafe();
  }

  private applyPendingSeek(): void {
    if (this.pendingSeek === null) return;
    const target = this.pendingSeek;
    this.pendingSeek = null;
    this.sendSeek(target);
  }

  /** Polled mpv truth for one reconcile round (each query bounded). */
  private async queryStallTruth(): Promise<StallTruth> {
    const [timePosRaw, bufferingRaw, cacheRaw] = await Promise.all([
      withStallQueryTimeout(
        invoke(TAURI_COMMANDS.mpvGetProperty, { prop: MPV_PROPERTIES.timePos }),
      ),
      withStallQueryTimeout(
        invoke(TAURI_COMMANDS.mpvGetProperty, {
          prop: MPV_PROPERTIES.pausedForCache,
        }),
      ),
      withStallQueryTimeout(
        invoke(TAURI_COMMANDS.mpvGetProperty, {
          prop: MPV_PROPERTIES.cacheState,
        }),
      ),
    ]);
    return parseStallTruth(timePosRaw, bufferingRaw, cacheRaw);
  }

  /** Stall self-heal step 1: reload the stream at the pinned position. */
  private recoverFromStall(pinnedTime: number, attempt: number): void {
    const trackId = this.currentTrackId;
    const port = this.session.port;
    if (trackId === null || port === null) {
      logWarn(
        `stall-recovery attempt=${String(attempt)} skipped: no active stream`,
      );
      return;
    }
    logWarn(
      `stall-recovery attempt=${String(attempt)} pinned=${pinnedTime.toFixed(1)}s`,
    );
    // Why: resume at the pinned position once the reloaded file reports ready
    // — the existing file-loaded -> applyPendingSeek path does the seek.
    this.pendingSeek = pinnedTime > STALL_MIN_RESUME_SECS ? pinnedTime : null;
    void this.sendCommand([
      MPV_COMMANDS.loadfile,
      buildProxyStreamUrl(trackId, port),
      MPV_COMMANDS.replace,
    ])
      .then((reply) => {
        this.session.noteLoadEpoch(reply);
      })
      .catch((e: unknown) => {
        // Why: a failed reload consumes this attempt only — the next reconcile
        // window still runs and the exhausted path is the single error surface.
        logWarn(`stall-recovery-reload-failed: ${describeError(e)}`);
      });
    // Keep the spinner up across the reload window.
    this.buffering.request(true);
  }

  /** Stall self-heal step 2: budget spent — bounded error, replayable track. */
  private handleStallExhausted(): void {
    this.failTerminal(
      "stall-recovery-exhausted",
      "playhead pinned; reload failed",
    );
  }

  /** Terminal playback failure: no ticks can confirm progress anymore — stop
   *  the self-heal machinery, then surface the bounded error + play state. */
  private failTerminal(where: string, detail: unknown): void {
    // Why these flags: playbackFailure surfaces `network_interrupted` and
    // flips isPlaying off; playbackFinished=true is what routes a later
    // playTrack(same track) through the full reload path (mpvAudio guard).
    this.playbackFinished = true;
    this.clearLoadDeadline();
    this.interpolator.reset();
    this.watchdog.stop();
    this.reconciler.stop();
    this.playbackFailure(where, detail);
  }

  /** Arm the `file-loaded` deadline for the load just issued. H1 (2026-09-17
   *  freeze report): mpv can wedge its playback chain after `loadfile
   *  replace` — no `file-loaded`, no `end-file`, no error, pipe alive, the
   *  demuxer still downloading. Nothing in the IPC contract reports it, so
   *  the engine treats "no file-loaded within the deadline" as a wedged
   *  chain and restarts the sidecar (the only proven cure). */
  private armLoadDeadline(trackId: string): void {
    this.clearLoadDeadline();
    // Why (F8-1): the epoch this deadline belongs to is captured BEFORE the
    // arm — a fire must be attributed to the session it was armed under.
    const epoch = this.session.epoch;
    this.playbackTimers.armLoadDeadline(LOADFILE_DEADLINE_MS, () => {
      // Timing: the watchdog fired before any first frame — close the
      // timeline now (this is the "watchdog fire" terminal event). A
      // deadline restart that later succeeds cannot re-open it: the marks
      // are gone, and the restart's own beginTrack saw the same track id.
      finishPlaybackTimeline("load-deadline");
      void this.onLoadDeadline(trackId, epoch);
    });
  }

  private clearLoadDeadline(): void {
    this.playbackTimers.clearLoadDeadline();
  }

  /** Arm the video-output watchdog for a video load (no-op for audio).
   *  The timer is owned by the TimerRegistry, so release() clears it; the
   *  armed record is what the fire-time checks compare against. */
  private armVideoOutputWatchdog(track: Track): void {
    this.clearVideoOutputWatchdog();
    if (
      classifyMediaKind(track.originalName ?? track.title) !== MEDIA_KIND_VIDEO
    ) {
      return;
    }
    this.videoOutputWatchdogArmed = {
      trackId: track.id,
      attempt: this.loadAttemptSeq,
      epoch: this.session.epoch,
    };
    this.playbackTimers.armVideoOutputWatchdog(VIDEO_OUTPUT_WATCHDOG_MS, () => {
      void this.onVideoOutputWatchdog();
    });
  }

  private clearVideoOutputWatchdog(): void {
    this.playbackTimers.clearVideoOutputWatchdog();
    this.videoOutputWatchdogArmed = null;
  }

  /** The armed watchdog's fire-time guards, shared by the pre-poll and
   *  post-poll checks (a track switch / pause / release may land while the
   *  poll is in flight). A method, not inline reads: TS narrows these
   *  properties from the first guard and would flag a second inline read as
   *  always-false, even though the await in between can change them. */
  private videoOutputWatchdogStillArmed(
    trackId: string,
    attempt: number,
    epoch: number,
  ): boolean {
    if (this.session.isStale(epoch)) return false;
    if (this.currentTrackId !== trackId) return false;
    if (this.loadAttemptSeq !== attempt) return false;
    if (this.playbackFinished || !this.playing || this.paused) return false;
    return true;
  }

  /**
   * Video-output watchdog (audio -> video black screen): a video track whose
   * playhead is already advancing but whose VO never configured is exactly
   * the reported bug — audio plays, the video area stays black, and nothing
   * else in the engine can see it (the time-pos watchdog and the stall
   * reconciler both go green on advancing audio). The cure is the user's
   * own manual one: switch the video output off and back on and reload the
   * track, which is what made the second video load work.
   *
   * - Fires once per load, ~8s after beginTrack (VIDEO_OUTPUT_WATCHDOG_MS).
   *   Every guard is re-checked here (not at arm time): a superseded load, a
   *   pause, a finished track or a VO that configured late all abort silently.
   * - `vo-configured` is re-polled live before deciding: a push can be lost
   *   (or arrive before the arm), so the push state alone is not the truth.
   * - Retry budget is one per TRACK (see the field comment): the retry
   *   reload mints a new attempt and re-arms this watchdog, so a per-attempt
   *   budget would loop forever. A second fire for the same track surfaces
   *   a terminal error instead of black forever.
   * - Deliberately NOT the load deadline's job (30s, file-loaded) or the
   *   stall reconciler's (pinned playhead): this load DID start — its
   *   playhead advances — it just has no picture.
   * - The retry reload RESUMES at the playhead being watched (and inside the
   *   known duration, see videoOutputResumeTarget): the whole point is to
   *   give the picture back without taking the position away.
   */
  private async onVideoOutputWatchdog(): Promise<void> {
    const armed = this.videoOutputWatchdogArmed;
    this.videoOutputWatchdogArmed = null;
    if (armed === null) return;
    if (
      !this.videoOutputWatchdogStillArmed(
        armed.trackId,
        armed.attempt,
        armed.epoch,
      )
    ) {
      return;
    }
    // The chain must be up: without playback-restart the load may still be
    // starting, and the load deadline (not this watchdog) owns that case.
    if (!this.chainReady) return;
    // A live poll is the truth — a lost push must not trigger a reload of a
    // healthy video. An unreadable poll (IPC error) is not evidence either
    // way, so it falls through to the push state below.
    try {
      const live = await withStallQueryTimeout(
        invoke(TAURI_COMMANDS.mpvGetProperty, {
          prop: MPV_PROPERTIES.voConfigured,
        }),
      );
      if (asBoolean(live) === true) {
        this.voConfigured = true;
        // Timing: the live poll proved the VO is up even though the push was
        // lost; same milestone as the observer path.
        markPlayback("vo", { trackId: armed.trackId });
        return;
      }
    } catch (e: unknown) {
      logWarn(`video-output-watchdog poll failed: ${describeError(e)}`);
    }
    // Re-check after the await: a track switch / pause / release / VO push
    // may have landed while the poll was in flight.
    if (
      !this.videoOutputWatchdogStillArmed(
        armed.trackId,
        armed.attempt,
        armed.epoch,
      )
    ) {
      return;
    }
    if (this.voConfigured) return;
    // Time-pos must actually have advanced: a playhead that never left 0
    // is a load that never started, owned by the load deadline / stall
    // reconciler — not a video-output failure. (Null time-pos pushes/polls
    // are dropped before onTimeUpdate — mpv sends null while idle/between
    // files, never while audio flows — so a null can neither fake this
    // proof nor mask a real black-screen case, whose pushes are numeric.)
    if (this.lastRealTimePos <= 0) return;
    const track = this.lastTrack;
    if (track === null || track.id !== armed.trackId) return;
    if (this.videoOutputRetryTrackId === armed.trackId) {
      // The one retry is spent and the VO is still not configured: surface
      // a terminal error so the UI shows it instead of black forever.
      logWarn(
        `video-output-watchdog: vo-configured still false for ${armed.trackId} after the video-output retry (current-vo=${this.lastCurrentVo ?? "none"}) — surfacing video_output_missing`,
      );
      this.failVideoOutputMissing();
      return;
    }
    this.videoOutputRetryTrackId = armed.trackId;
    logWarn(
      `video-output-watchdog: vo-configured still false for ${armed.trackId} after ${String(VIDEO_OUTPUT_WATCHDOG_MS)}ms with time-pos at ${this.lastRealTimePos.toFixed(1)}s (current-vo=${this.lastCurrentVo ?? "none"}) — retrying the video output once`,
    );
    // The user is watching at this playhead (the > 0 guard above proves it), so
    // the cure must keep it: `loadfile replace` rewinds mpv to the top, and a
    // retry that silently restarts the movie at 0:00 is the very loss the
    // user reported. `null` (a playhead with no resume value) becomes
    // `undefined` — "do not seek" — never `0`, which WOULD seek to the top.
    const resumeAt = videoOutputResumeTarget(
      this.lastRealTimePos,
      this.duration,
    );
    try {
      // Off then on, exactly like the user's manual switch to another video
      // and back: `no` tears the stuck VO state down, `auto` (via
      // loadTrack) re-selects the default video track of THIS file.
      await this.sendCommand([
        MPV_COMMANDS.setProperty,
        MPV_PROPERTY_ARGS.video,
        MPV_VIDEO.off,
      ]);
      if (this.session.isStale(armed.epoch)) return;
      if (this.currentTrackId !== armed.trackId) return;
      await this.loadTrack(track, resumeAt ?? undefined, armed.epoch);
    } catch (e: unknown) {
      if (this.session.isStale(armed.epoch)) return;
      // A failed retry is terminal for this load — surface the bounded
      // error instead of retrying the video output forever.
      this.failVideoOutputMissing();
      logWarn(`video-output-retry-failed: ${describeError(e)}`);
    }
  }

  /** Terminal video-output failure: stop the self-heal machinery, then
   *  surface the bounded error + play state (mirrors failTerminal, but with
   *  the video-output code/message instead of the generic network one). */
  private failVideoOutputMissing(): void {
    this.clearVideoOutputWatchdog();
    this.playbackFinished = true;
    this.clearLoadDeadline();
    this.interpolator.reset();
    this.watchdog.stop();
    this.reconciler.stop();
    this.playbackFailure(
      "video-output-missing",
      new Error("vo-configured stayed false after a video-output retry"),
      undefined,
      "video_output_missing",
      "Không hiển thị được hình ảnh video, hãy thử lại.",
    );
  }

  /** One load-deadline sidecar swap (F8-1) lives in EngineSession.swapSidecar;
   *  the restart promise is shared through the session so concurrent load
   *  requests wait it out instead of racing a dying process. */
  private async onLoadDeadline(trackId: string, epoch: number): Promise<void> {
    // Stale (release/teardown) or superseded (another track loading, or a
    // terminal outcome already decided): this deadline has nothing to cure.
    if (this.session.isStale(epoch)) return;
    if (this.currentTrackId !== trackId) return;
    if (this.playbackFinished) return;
    // The deadline restart is a fresh load sub-attempt: its own failure
    // surface (F8-6) — e.g. a restart whose reload rejects must still report.
    this.failureSurfacedForAttempt = false;
    if (this.loadRestarts >= LOADFILE_RESTART_MAX_ATTEMPTS) {
      this.failTerminal(
        "load-deadline-exhausted",
        `no file-loaded within ${String(LOADFILE_DEADLINE_MS)}ms after a sidecar restart`,
      );
      return;
    }
    this.loadRestarts += 1;
    logWarn(
      `load-deadline: no file-loaded for ${trackId} within ${String(LOADFILE_DEADLINE_MS)}ms — restarting the mpv sidecar (attempt ${String(this.loadRestarts)})`,
    );
    const track = this.lastTrack;
    if (track === null) return;
    // Why (F8-1): the load request this deadline belongs to. A newer request
    // must never be clobbered by the stale reload below.
    const seq = this.loadRequestSeq;
    const swap = this.session.swapSidecar(epoch);
    this.session.trackRestart(swap);
    try {
      await swap;
      // Superseded while the sidecar swapped (user switched, release, or a
      // terminal outcome landed): the newer request owns playback and loads
      // through its own path on the fresh sidecar. Reloading the stale track
      // here is exactly the F8-1 clobber.
      if (this.deadlineSuperseded(epoch, trackId, seq)) return;
      // Why (F3-9): the wedged load never reached file-loaded, so its pending
      // resume position (the playTrack startTime) is still queued — replay it
      // after the recovery instead of restarting the track from the top.
      const resumeAt = this.pendingSeek;
      await this.loadTrack(track, resumeAt ?? undefined, epoch, seq);
    } catch (e: unknown) {
      if (this.session.isStale(epoch)) return;
      // Why (per 0/6): a failed restart or reload is terminal for this load —
      // surface the bounded error instead of retrying the sidecar forever.
      this.failTerminal("load-deadline-restart-failed", e);
    } finally {
      this.session.clearRestart(swap);
    }
  }
}
