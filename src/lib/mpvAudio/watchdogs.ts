import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "../../utils/mediaKind";
import {
  asBoolean,
  buildProxyStreamUrl,
  buildTrackProxyStreamUrl,
  describeError,
  LOADFILE_DEADLINE_MS,
  LOADFILE_RESTART_MAX_ATTEMPTS,
  MPV_PROPERTIES,
  MPV_VIDEO,
  STALL_MIN_RESUME_SECS,
  TAURI_COMMANDS,
  VIDEO_OUTPUT_WATCHDOG_MS,
  withStallQueryTimeout,
} from "../mpvProtocol";
import type { StallTruth } from "../mpvPlaybackMachines";
import { finishPlaybackTimeline, markPlayback } from "../playbackTiming";
import {
  classifyVideoTrackPresence,
  parseStallTruth,
  videoOutputResumeTarget,
} from "./derive";
import { logWarn } from "./log";
import { MpvAudioControllerPlayback } from "./playback";
import { buildLoadfileCommand, buildVideoPropertyCommand } from "./protocol";

export class MpvAudioControllerWatchdogs extends MpvAudioControllerPlayback {
  /** Polled mpv truth for one reconcile round (each query bounded). */
  protected async queryStallTruth(): Promise<StallTruth> {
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
  protected recoverFromStall(pinnedTime: number, attempt: number): void {
    const trackId = this.currentTrackId;
    const port = this.session.port;
    const capability = this.session.capability;
    if (trackId === null || port === null || capability === null) {
      logWarn(
        `stall-recovery attempt=${String(attempt)} skipped: no active stream`,
      );
      return;
    }
    logWarn(
      `stall-recovery attempt=${String(attempt)} pinned=${pinnedTime.toFixed(1)}s`,
    );
    // Why: resume at the pinned position once the reloaded file reports ready
    // — the existing file-loaded -> flushPending path does the seek.
    this.seekAck.setPendingResume(
      pinnedTime > STALL_MIN_RESUME_SECS ? pinnedTime : null,
    );
    const track = this.lastTrack?.id === trackId ? this.lastTrack : null;
    const streamUrl =
      track !== null
        ? buildTrackProxyStreamUrl(track, port, capability)
        : buildProxyStreamUrl(trackId, port, capability);
    void this.sendCommand(
      buildLoadfileCommand(streamUrl),
      ++this.loadCommandSeq,
    )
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
  protected handleStallExhausted(): void {
    this.failTerminal(
      "stall-recovery-exhausted",
      "playhead pinned; reload failed",
    );
  }

  /** Terminal playback failure: no ticks can confirm progress anymore — stop
   *  the self-heal machinery, then surface the bounded error + play state. */
  protected failTerminal(where: string, detail: unknown): void {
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
  protected armLoadDeadline(trackId: string): void {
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

  protected clearLoadDeadline(): void {
    this.playbackTimers.clearLoadDeadline();
  }

  /** Arm the video-output watchdog for a video load (no-op for audio).
   *  The timer is owned by the TimerRegistry, so release() clears it; the
   *  armed record is what the fire-time checks compare against. */
  protected armVideoOutputWatchdog(track: Track): void {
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

  protected clearVideoOutputWatchdog(): void {
    this.playbackTimers.clearVideoOutputWatchdog();
    this.videoOutputWatchdogArmed = null;
  }

  /** The armed watchdog's fire-time guards, shared by the pre-poll and
   *  post-poll checks (a track switch / pause / release may land while the
   *  poll is in flight). A method, not inline reads: TS narrows these
   *  properties from the first guard and would flag a second inline read as
   *  always-false, even though the await in between can change them. */
  protected videoOutputWatchdogStillArmed(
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

  /** Post-await guard for the track-list step: the armed checks plus the live
   *  VO state (a vo-configured=true push during the await disarms the retry).
   *  A method because TS narrowing from the earlier `if (this.voConfigured)`
   *  would make the inline post-await read look always-falsy. */
  protected videoOutputWatchdogStillPending(
    trackId: string,
    attempt: number,
    epoch: number,
  ): boolean {
    return (
      !this.voConfigured &&
      this.videoOutputWatchdogStillArmed(trackId, attempt, epoch)
    );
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
  protected async onVideoOutputWatchdog(): Promise<void> {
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
    // A file with a video extension can still be audio-only (e.g. an audio
    // file named .mp4), or vid=no can leave no video track selected. mpv's
    // track-list is the truth: when it proves no video track is selected this
    // is an audio-only load — never retry the VO or surface a false
    // video_output_missing. Unreadable/malformed lists fall back to video.
    try {
      const rawTracks = await withStallQueryTimeout(
        invoke(TAURI_COMMANDS.mpvGetProperty, {
          prop: MPV_PROPERTIES.trackList,
        }),
      );
      if (
        !this.videoOutputWatchdogStillPending(
          armed.trackId,
          armed.attempt,
          armed.epoch,
        )
      ) {
        return;
      }
      if (classifyVideoTrackPresence(rawTracks) === "absent") {
        logWarn(
          `video-output-watchdog: no selected video track for ${armed.trackId} — treating as audio-only, skipping the video-output retry`,
        );
        return;
      }
    } catch (e: unknown) {
      logWarn(
        `video-output-watchdog track-list poll failed: ${describeError(e)}`,
      );
      if (
        !this.videoOutputWatchdogStillPending(
          armed.trackId,
          armed.attempt,
          armed.epoch,
        )
      ) {
        return;
      }
    }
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
    const seq = this.loadRequestSeq;
    try {
      // Off then on, exactly like the user's manual switch to another video
      // and back: `no` tears the stuck VO state down, `auto` (via
      // loadTrack) re-selects the default video track of THIS file.
      await this.sendCommand(
        buildVideoPropertyCommand(MPV_VIDEO.off),
        ++this.loadCommandSeq,
      );
      if (this.loadRequestStale(armed.epoch, seq)) return;
      if (this.currentTrackId !== armed.trackId) return;
      await this.loadTrack(track, resumeAt ?? undefined, armed.epoch, seq);
    } catch (e: unknown) {
      if (this.loadRequestStale(armed.epoch, seq)) return;
      if (this.currentTrackId !== armed.trackId) return;
      // A failed retry is terminal for this load — surface the bounded
      // error instead of retrying the video output forever.
      this.failVideoOutputMissing();
      logWarn(`video-output-retry-failed: ${describeError(e)}`);
    }
  }

  /** Terminal video-output failure: stop the self-heal machinery, then
   *  surface the bounded error + play state (mirrors failTerminal, but with
   *  the video-output code/message instead of the generic network one). */
  protected failVideoOutputMissing(): void {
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
  protected async onLoadDeadline(
    trackId: string,
    epoch: number,
  ): Promise<void> {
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
      const resumeAt = this.seekAck.peekResume();
      await this.loadTrack(track, resumeAt ?? undefined, epoch, seq);
    } catch (e: unknown) {
      // A superseded reload's late rejection must not fail the live track.
      if (this.deadlineSuperseded(epoch, trackId, seq)) return;
      // Why (per 0/6): a failed restart or reload is terminal for this load —
      // surface the bounded error instead of retrying the sidecar forever.
      this.failTerminal("load-deadline-restart-failed", e);
    } finally {
      this.session.clearRestart(swap);
    }
  }
}
