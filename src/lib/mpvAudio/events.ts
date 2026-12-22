import type {
  AudioEventIdentity,
  AudioEventMap,
  AudioEventHandler,
} from "../audioNativeEvents";
import {
  classifyEndFileError,
  parseProxyError,
  type MpvEventCallbacks,
} from "../mpvProtocol";
import { markPlayback } from "../playbackTiming";
import { MpvAudioControllerBase } from "./base";
import { buildEventIdentity, proxyStatusForStream, tagPayload } from "./derive";
import { detachListeners } from "./eventHub";
import { logError, logWarn } from "./log";

export abstract class MpvAudioControllerEvents extends MpvAudioControllerBase {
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
  protected eventIdentity(trackIdOverride?: string): AudioEventIdentity {
    return buildEventIdentity(
      this.currentTrackId,
      this.loadAttemptSeq,
      trackIdOverride,
    );
  }

  protected emit<K extends keyof AudioEventMap>(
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

  protected emitTimeupdate(time: number): void {
    this.playbackTimers.emitTimeUpdateThrottled(() => {
      this.emit("timeupdate", { currentTime: time, duration: this.duration });
    });
  }

  protected emitProgress(): void {
    this.playbackTimers.emitProgressThrottled(() => {
      this.emit("progress", undefined);
    });
  }

  /** Record one `stream-proxy-error` payload (R05): status memory only. */
  protected noteProxyError(payload: unknown): void {
    const parsed = parseProxyError(payload);
    if (parsed === null) {
      logWarn("stream-proxy-error payload malformed (skipped)");
      return;
    }
    // Why (F2): end-file already settled this stream's failure; a proxy error
    // arriving after it is late and must not classify a later end-file.
    if (this.playbackFinished) return;
    this.lastProxyError = parsed;
  }

  /** The proxy status usable for THIS stream only — a stale event (other
   *  fileId, previous stream) must never steer end-file classification. */
  protected proxyStatusForCurrentStream(): number | null {
    return proxyStatusForStream(this.lastProxyError, this.currentTrackId);
  }

  protected emitEndFileError(): void {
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

  protected buildEventCallbacks(): MpvEventCallbacks {
    return {
      onTimeUpdate: (time) => {
        // Seek ack (S1): the seek state drops stale pre-seek reports and acks.
        if (!this.seekAck.acceptReport(time)) return;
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
        this.seekAck.flushPending();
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
        // Why (F2): a transient proxy error (e.g. a seek fetch mpv recovered
        // from) belongs to the past chain, not to a later end-file.
        this.lastProxyError = null;
        this.chainReady = true;
        this.buffering.onPlaybackStart();
        this.watchdog.start();
      },
      onEndFile: (outcome, mpvError) => {
        // A reload shutdown is commandeered by the user, not a playback failure:
        // mpv may report end-file while going down — never auto-advance or
        // surface an error for it.
        if (this.reloadInProgress) return;
        // Explicit device loss can surface as an end-file error for the same
        // attempt after the auto fallback already fired: that is a device
        // failure, not a format failure — never mark broken / auto-advance.
        if (
          outcome === "error" &&
          this.audioDeviceFallbackAttempt === this.loadAttemptSeq &&
          !this.volumeCtrl.isExplicitAudioDevice()
        ) {
          logWarn(
            "end-file-error-suppressed: audio device loss fallback active for this attempt",
          );
          this.lastProxyError = null;
          this.playbackFinished = true;
          this.playing = false;
          this.clearLoadDeadline();
          this.clearVideoOutputWatchdog();
          this.interpolator.reset();
          this.buffering.settle();
          this.watchdog.stop();
          this.reconciler.stop();
          return;
        }
        // Why (F2): the proxy error is consumed by THIS terminal event — it
        // must not misattribute a later end-file on the same track.
        const proxyStatus = this.proxyStatusForCurrentStream();
        this.lastProxyError = null;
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
      onCurrentAo: (currentAo) => {
        this.noteCurrentAo(currentAo);
      },
      onAudioDeviceList: (deviceNames) => {
        this.noteAudioDeviceList(deviceNames);
      },
      onSeeking: (seeking) => {
        this.seekAck.noteSeeking(seeking);
      },
      isTimePosExpected: () => this.isTimePosExpected(),
    };
  }
}
