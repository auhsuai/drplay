import { invoke } from "@tauri-apps/api/core";
import type { BufferedSource } from "../../utils/bufferedRange";
import {
  describeError,
  RELOAD_SHUTDOWN_TIMEOUT_MS,
  TAURI_COMMANDS,
  toTimeRanges,
  withStallQueryTimeout,
} from "../mpvProtocol";
import { finishPlaybackTimeline } from "../playbackTiming";
import { MpvAudioControllerBoot } from "./boot";
import { detachListeners } from "./eventHub";
import { logWarn } from "./log";

/** MpvEngine ? mpv sidecar playback over Tauri JSON IPC; Rust contract + watchdog in mpvProtocol.ts. */
export class MpvAudioController extends MpvAudioControllerBoot {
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
  public getAudioDevice(): string {
    return this.volumeCtrl.getAudioDevice();
  }
  public setAudioDevice(name: string): Promise<void> {
    return this.volumeCtrl.setAudioDevice(name);
  }
  /** Boot hydration from persisted settings (no send, no persist). */
  public hydrateAudioSettings(
    settings: {
      volume: number;
      muted: boolean;
      audioDevice: string;
    },
    engineTruth: boolean,
  ): void {
    this.volumeCtrl.hydrateAudioSettings(settings, engineTruth);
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

  /** The capability segment of the started stream proxy (see `getProxyPort`).
   *  Readers that build a stream URL need BOTH; both come from the same
   *  idempotent start, so they always describe the same proxy. */
  public async getProxyCapability(): Promise<string> {
    return (await this.session.ensureProxyInfo()).capability;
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
  protected async runReloadShutdown(): Promise<void> {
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
  protected teardownReleasedState(): void {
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
    this.rehydrating = false;
    this.bootEpoch = null;
    this.bootProbe = null;
    this.lastCurrentAo = null;
    this.lastAudioDeviceNames = null;
    this.audioDeviceFallbackAttempt = null;
    this.currentTime = 0;
    this.duration = 0;
    this.cacheRanges = [];
    this.seekAck.release();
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
}
