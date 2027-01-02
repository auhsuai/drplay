import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "../../utils/mediaKind";
import {
  buildTrackProxyStreamUrl,
  describeError,
  MPV_VIDEO,
  TAURI_COMMANDS,
} from "../mpvProtocol";
import {
  finishPlaybackTimeline,
  isTimelineFinishedFor,
  markPlayback,
  startPlaybackTimeline,
} from "../playbackTiming";
import { isSportsTrack } from "../../utils/sportsRoot";
import { MpvAudioControllerEvents } from "./events";
import { logError, logWarn } from "./log";
import {
  buildLoadfileCommand,
  buildPausePropertyCommand,
  buildSportsLiveProfileCommands,
  buildVideoPropertyCommand,
  buildVodProfileRestoreCommands,
} from "./protocol";

/** Keep a seek target at least this far before the known end so an exact-EOF
 *  target cannot make mpv report end-file/eof and auto-advance. */
const SEEK_EOF_GUARD_SECS = 0.5;

export abstract class MpvAudioControllerPlayback extends MpvAudioControllerEvents {
  /** True once the sports live cache/live-edge profile was applied; the next
   *  non-sports load must restore the VOD cache values (engine options are
   *  process-global and persist across loadfile). */
  private liveProfileApplied = false;

  protected async sendCommand(
    cmd: string[],
    orderSeq?: number,
  ): Promise<unknown> {
    return invoke(
      TAURI_COMMANDS.mpvCommand,
      orderSeq === undefined ? { cmd } : { cmd, seq: orderSeq },
    );
  }

  /** True when this load belongs to a superseded request (a newer load
   *  request landed while an await was in flight) or a torn-down lifecycle.
   *  A method, not inline reads, so TypeScript narrowing cannot freeze the
   *  fields across the awaits. */
  protected loadRequestStale(epoch: number, requestSeq?: number): boolean {
    return (
      this.session.isStale(epoch) ||
      (requestSeq !== undefined && this.loadRequestSeq !== requestSeq)
    );
  }

  /** Why (F8-1): true when a load-deadline's load was superseded while the
   *  restart awaited — released, a newer track request, or a terminal outcome.
   *  A method (not inline field reads) so TypeScript's flow narrowing cannot
   *  freeze the fields across the restart's awaits. */
  protected deadlineSuperseded(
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

  protected beginTrack(track: Track, startTime?: number): void {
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
    this.seekAck.setPendingResume(startTime ?? null);
    // Why: a new track invalidates any seek filter from the previous one.
    this.seekAck.clear();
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
    void this.sendCommand(buildPausePropertyCommand(keepPaused)).catch(
      (e: unknown) => {
        logWarn(`initial-pause-apply-failed: ${describeError(e)}`);
      },
    );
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
  protected playbackFailure(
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

  /**
   * Force a fresh `loadfile replace` even when `track.id` is already loaded
   * (HHPanda source/quality switch keeps the same synthetic track id and only
   * changes `streamUrl`). `keepPaused` pins mpv paused across the reload and
   * `startTime` queues the resume seek on `file-loaded`.
   */
  public async reloadTrack(
    track: Track,
    startTime?: number,
    keepPaused = false,
  ): Promise<void> {
    if (this.reloadInProgress) return;
    const epoch = this.session.epoch;
    this.pauseIntent = keepPaused;
    this.failureSurfacedForAttempt = false;
    const seq = ++this.loadRequestSeq;
    try {
      if (!(await this.session.ensureStarted(epoch))) return;
      if (this.loadRequestStale(epoch, seq)) return;
      this.loadRestarts = 0;
      await this.loadTrack(track, startTime, epoch, seq);
    } catch (e: unknown) {
      if (this.loadRequestStale(epoch, seq)) return;
      this.playbackFailure("reload-track-failed", e, track.id);
    }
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
    // Request token: a newer track request supersedes this one at every await
    // boundary. Same-track clicks keep the current token so a deadline
    // restart for the track they refer to is not cancelled (F8-1).
    let seq = this.loadRequestSeq;
    try {
      if (this.currentTrackId === track.id && !this.playbackFinished) {
        // Same-track replay: paused -> resume only; playing -> no-op (web parity).
        if (this.paused) {
          await this.sendCommand(buildPausePropertyCommand(false));
        }
        return;
      }
      // Why (F8-1): only a request that actually changes the track supersedes
      // an in-flight deadline restart of the previous one. Same-track
      // no-op/resume clicks deliberately do not bump: the restart's reload is
      // still the cure for the track they refer to.
      seq = ++this.loadRequestSeq;
      if (!(await this.session.ensureStarted(epoch))) return;
      // Why: release() mid-start must abort silently — no loadfile into a
      // shutdown mpv and no state resurrection after the teardown. A newer
      // request superseded this one while the engine started: it owns load.
      if (this.loadRequestStale(epoch, seq)) return;
      // A user/UI load attempt owns a fresh sidecar-restart budget (the
      // restart-reload below must NOT reset its own budget).
      this.loadRestarts = 0;
      await this.loadTrack(track, startTime, epoch, seq);
    } catch (e: unknown) {
      // Why: a command failing because release() tore the engine down is not
      // a playback failure — release paths are deliberately silent. A stale
      // rejection (the request was superseded while the command was in
      // flight) is also silent by design: it must not fail the live request.
      if (this.loadRequestStale(epoch, seq)) return;
      // Why (R2.1): this failure is ABOUT the requested track, which the
      // engine may not have begun yet (loadfile/command rejected) — attribute
      // it to that target so a track-switch failure still surfaces on it.
      this.playbackFailure("play-track-failed", e, track.id);
    }
  }

  /** Issue one `loadfile replace` for a track and begin its per-track
   *  bookkeeping (spinner, pause flag, load deadline). Shared by the user
   *  load path and the load-deadline sidecar restart. */
  protected async loadTrack(
    track: Track,
    startTime: number | undefined,
    epoch: number,
    requestSeq?: number,
  ): Promise<void> {
    const proxy = await this.session.ensureProxyInfo();
    if (this.loadRequestStale(epoch, requestSeq)) return;
    // One order token for this attempt's setup commands (video + loadfile):
    // equal seq is the same batch, a newer attempt has a higher seq.
    const commandSeq = ++this.loadCommandSeq;
    // Video-output watchdog: reset the VO signal BEFORE the load starts, so
    // a push for the previous load (delivered late, or the previous video's
    // `true`) can never satisfy this one. Reset here — not in beginTrack,
    // which runs after the loadfile — because a `vo-configured=true` push
    // for THIS load can already arrive while the commands below are in
    // flight, and beginTrack would erase it.
    this.voConfigured = false;
    this.lastCurrentVo = null;
    this.lastRealTimePos = 0;
    // Slice C5: live sports use a short cache window + HLS live edge; when the
    // previous load applied that profile, a VOD load restores the 60s defaults
    // first. A plain VOD load before any sports keeps the original command set.
    const liveSports = isSportsTrack(track);
    const profileCommands = liveSports
      ? buildSportsLiveProfileCommands()
      : this.liveProfileApplied
        ? buildVodProfileRestoreCommands()
        : [];
    if (liveSports) this.liveProfileApplied = true;
    else if (this.liveProfileApplied) this.liveProfileApplied = false;
    for (const profileCommand of profileCommands) {
      await this.sendCommand(profileCommand, commandSeq);
      if (this.loadRequestStale(epoch, requestSeq)) return;
    }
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
    await this.sendCommand(buildVideoPropertyCommand(videoValue), commandSeq);
    if (this.loadRequestStale(epoch, requestSeq)) return;
    // Why: mpv unloads the previous file as soon as loadfile is sent and can
    // push time-pos unavailable before the reply lands (beginTrack runs only
    // after the await). The old chain must already stop expecting a position
    // so that normal transition is not logged as a nil-drop anomaly.
    this.chainReady = false;
    const reply = await this.sendCommand(
      buildLoadfileCommand(
        // Same localhost Range proxy URL as audio — video needs no new scheme,
        // no token and no Drive URL.
        buildTrackProxyStreamUrl(track, proxy.port, proxy.capability),
      ),
      commandSeq,
    );
    // Superseded while the loadfile reply was in flight: the newcomer owns
    // the engine state and must not be clobbered by this attempt's marks or
    // beginTrack (F8-1).
    if (this.loadRequestStale(epoch, requestSeq)) return;
    // Timing: the loadfile command has been accepted by mpv (the reply landed)
    // — this is the last point the app controls before demux/decode.
    markPlayback("loadfile", { trackId: track.id });
    this.session.noteLoadEpoch(reply);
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
    void this.sendCommand(buildPausePropertyCommand(!resuming)).catch(
      (e: unknown) => {
        logWarn(`toggle-play-failed: ${describeError(e)}`);
      },
    );
  }

  public pause(): void {
    // Record the intent BEFORE the no-op guards: in the load window there is
    // no track yet, so the request has nowhere to land until beginTrack —
    // dropping it here is exactly how the user's pause was swallowed (F5-6).
    this.pauseIntent = true;
    if (!this.currentTrackId || this.playbackFinished) return;
    void this.sendCommand(buildPausePropertyCommand(true)).catch(
      (e: unknown) => {
        logWarn(`pause-failed: ${describeError(e)}`);
      },
    );
  }

  public seek(time: number): void {
    // Symmetric with pause(): after end-file there is no live track — a seek
    // would hit an idle mpv, reject, and arm a dead spinner window.
    if (!this.currentTrackId || this.playbackFinished) {
      logWarn(`seek dropped: no active track, requested=${String(time)}s`);
      return;
    }
    // Clamp only with a known duration: duration 0 means no EOF edge yet, and
    // clamping then would turn every early seek into seek(0).
    const target =
      this.duration > 0
        ? Math.min(time, Math.max(0, this.duration - SEEK_EOF_GUARD_SECS))
        : time;
    this.seekAck.request(target);
  }
}
