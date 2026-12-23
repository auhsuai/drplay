import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import {
  asBoolean,
  asNumber,
  asString,
  describeError,
  MPV_PROPERTIES,
  TAURI_COMMANDS,
  withStallQueryTimeout,
} from "../mpvProtocol";
import { parseEngineStatus } from "./bootRehydrate";
import { detachListeners } from "./eventHub";
import { logWarn } from "./log";
import { buildPausePropertyCommand } from "./protocol";
import type { EngineBootSnapshot } from "./types";
import { MpvAudioControllerWatchdogs } from "./watchdogs";

const BOOT_PROPERTIES = [
  MPV_PROPERTIES.path,
  MPV_PROPERTIES.timePos,
  MPV_PROPERTIES.duration,
  MPV_PROPERTIES.pause,
  MPV_PROPERTIES.pausedForCache,
  MPV_PROPERTIES.volume,
  MPV_PROPERTIES.mute,
  MPV_PROPERTIES.audioDevice,
  MPV_PROPERTIES.voConfigured,
  MPV_PROPERTIES.idleActive,
] as const;

/** mpv properties that are unavailable while no file is loaded (idle engine). */
const IDLE_UNAVAILABLE_PROPERTIES: ReadonlySet<string> = new Set([
  MPV_PROPERTIES.path,
  MPV_PROPERTIES.timePos,
  MPV_PROPERTIES.duration,
  MPV_PROPERTIES.pausedForCache,
]);

export class MpvAudioControllerBoot extends MpvAudioControllerWatchdogs {
  /** Read-only probe of the running engine, then pause it immediately,
   *  attach conn-filtered listeners BEFORE the snapshot, and read the
   *  read-only property set. On any failure returns null (caller cold-restores)
   *  and never spawns/touches the surface. The engine stays paused even when
   *  the caller later discards the snapshot (idle/unmappable path). */
  public probeAndSuspendEngineForBoot(): Promise<EngineBootSnapshot | null> {
    if (this.bootProbe !== null) return this.bootProbe;
    const attempt = this.runProbeAndSuspend()
      .catch((e: unknown) => {
        logWarn(`boot-engine-probe-failed: ${describeError(e)}`);
        this.cleanupBootListeners();
        return null;
      })
      .then((result) => {
        if (result === null) this.bootProbe = null;
        return result;
      });
    this.bootProbe = attempt;
    return attempt;
  }

  private async runProbeAndSuspend(): Promise<EngineBootSnapshot | null> {
    if (this.reloadInProgress || this.rehydrating) return null;
    let statusRaw: unknown;
    try {
      statusRaw = await withStallQueryTimeout(
        invoke(TAURI_COMMANDS.mpvEngineStatus),
      );
    } catch (e: unknown) {
      logWarn(`boot-engine-status-failed: ${describeError(e)}`);
      return null;
    }
    const status = parseEngineStatus(statusRaw);
    if (status === null) {
      logWarn("boot-engine-status-invalid: expected {running, conn}");
      return null;
    }
    if (!status.running || status.conn === null) return null;

    const epoch = this.session.epoch;
    // Owner contract: stop playback immediately on boot, before any slow
    // session/token/queue work. Already-paused engines accept this idempotently.
    let paused = false;
    for (let attempt = 0; attempt < 2 && !paused; attempt += 1) {
      try {
        await withStallQueryTimeout(
          this.sendCommand(buildPausePropertyCommand(true)),
        );
        paused = true;
      } catch (e: unknown) {
        logWarn(
          `boot-engine-pause-failed attempt=${String(attempt + 1)}: ${describeError(e)}`,
        );
      }
    }
    if (this.bootLifecycleStale(epoch)) return null;

    this.rehydrating = true;
    this.bootEpoch = epoch;
    const attached = await this.session.attachToRunning(epoch, status.conn);
    if (!attached) {
      this.rehydrating = false;
      this.bootEpoch = null;
      return null;
    }

    const snapshot = await this.readBootSnapshot(status.conn, epoch);
    if (snapshot === null) {
      this.cleanupBootListeners();
      return null;
    }
    // Volume/mute are engine truth even if the active track later turns out
    // unmappable or idle: seed them now so a later spawn never jumps to 100%.
    this.volumeCtrl.seedFromEngine(snapshot.volume, snapshot.mute);
    this.volumeCtrl.seedAudioDevice(snapshot.audioDevice);
    return snapshot;
  }

  private async readBootSnapshot(
    conn: number,
    epoch: number,
  ): Promise<EngineBootSnapshot | null> {
    const entries = await Promise.all(
      BOOT_PROPERTIES.map(async (prop) => {
        try {
          const value = await withStallQueryTimeout(
            invoke(TAURI_COMMANDS.mpvGetProperty, { prop }),
          );
          return { prop, value, failed: false } as const;
        } catch (error: unknown) {
          return { prop, value: undefined, failed: true, error } as const;
        }
      }),
    );
    if (this.bootLifecycleStale(epoch) || !this.rehydrating) return null;
    const values = new Map<string, unknown>(
      entries.map((entry) => [entry.prop, entry.value]),
    );
    const idle = asBoolean(values.get(MPV_PROPERTIES.idleActive)) === true;
    for (const entry of entries) {
      if (!entry.failed) continue;
      // Idle mpv (no file loaded) reports these as unavailable by contract;
      // that is a normal boot state, not a failed read.
      if (idle && IDLE_UNAVAILABLE_PROPERTIES.has(entry.prop)) continue;
      logWarn(
        `boot-property-read-failed prop=${entry.prop}: ${describeError(entry.error)}`,
      );
    }
    return {
      conn,
      path: asString(values.get(MPV_PROPERTIES.path)),
      timePos: asNumber(values.get(MPV_PROPERTIES.timePos)),
      duration: asNumber(values.get(MPV_PROPERTIES.duration)),
      pause: asBoolean(values.get(MPV_PROPERTIES.pause)),
      pausedForCache: asBoolean(values.get(MPV_PROPERTIES.pausedForCache)),
      volume: asNumber(values.get(MPV_PROPERTIES.volume)),
      mute: asBoolean(values.get(MPV_PROPERTIES.mute)),
      audioDevice: asString(values.get(MPV_PROPERTIES.audioDevice)),
      voConfigured: asBoolean(values.get(MPV_PROPERTIES.voConfigured)),
      idleActive: asBoolean(values.get(MPV_PROPERTIES.idleActive)),
    };
  }

  /** Seed the controller from the boot snapshot at the stopped position. The
   *  MPV file is already loaded and paused, so the first Play takes the
   *  same-track resume branch (no loadfile / restart). Returns false when the
   *  lifecycle was invalidated (release/unmount) and nothing was seeded. */
  public async adoptBootSnapshot(
    snapshot: EngineBootSnapshot,
    track: Track,
    stopTime: number,
    duration: number,
  ): Promise<boolean> {
    if (!this.bootAdoptionCurrent()) return false;
    try {
      await this.session.ensureProxyInfo();
    } catch (e: unknown) {
      logWarn(`boot-proxy-info-failed: ${describeError(e)}`);
    }
    if (!this.bootAdoptionCurrent()) return false;
    const time = Number.isFinite(stopTime) && stopTime > 0 ? stopTime : 0;
    const knownDuration =
      Number.isFinite(duration) && duration > 0 ? duration : 0;

    this.lastTrack = track;
    this.currentTrackId = track.id;
    this.loadAttemptSeq += 1;
    this.playbackFinished = false;
    this.paused = true;
    this.playing = false;
    // The file was already playing before reload: its playback chain is up;
    // the watchdog/reconciler must not treat resume as a brand-new load.
    this.chainReady = true;
    this.pauseIntent = false;
    this.failureSurfacedForAttempt = false;
    this.currentTime = time;
    this.lastRealTimePos = time;
    this.duration = knownDuration;
    this.cacheRanges = [];
    this.lastPausedForCache = snapshot.pausedForCache === true;
    this.lastProxyError = null;
    this.voConfigured = snapshot.voConfigured === true;
    this.lastCurrentVo = null;
    this.seekAck.release();
    this.seekAck.setPendingResume(null);
    this.buffering.resetForTrack();
    this.watchdog.stop();
    this.reconciler.stop();
    this.reconciler.reset();
    this.playbackTimers.resetForTrack();
    this.interpolator.reset();
    this.firstAudioEmitted = false;
    this.videoOutputRetryTrackId = null;
    this.clearVideoOutputWatchdog();
    this.loadRestarts = 0;
    this.volumeCtrl.seedFromEngine(snapshot.volume, snapshot.mute);
    this.volumeCtrl.seedAudioDevice(snapshot.audioDevice);
    this.rehydrating = false;
    this.bootEpoch = null;
    this.bootProbe = null;
    return true;
  }

  /** Cold fallback (idle/EOF/unmappable): detach the boot listeners and reset
   *  the pending session. The engine was already paused in the probe; its
   *  volume/mute snapshot stays seeded so a later spawn cannot jump to 100%. */
  public discardBootSnapshot(snapshot?: EngineBootSnapshot | null): void {
    const active = this.rehydrating || this.bootEpoch !== null;
    if (!active) return;
    this.cleanupBootListeners();
    if (snapshot !== null && snapshot !== undefined) {
      this.volumeCtrl.seedFromEngine(snapshot.volume, snapshot.mute);
      this.volumeCtrl.seedAudioDevice(snapshot.audioDevice);
    }
  }

  private bootLifecycleStale(epoch: number): boolean {
    return this.session.isStale(epoch) || this.reloadInProgress;
  }

  private bootAdoptionCurrent(): boolean {
    return (
      this.rehydrating &&
      this.bootEpoch !== null &&
      !this.session.isStale(this.bootEpoch) &&
      !this.reloadInProgress
    );
  }

  private cleanupBootListeners(): void {
    // A release() (logout/F5) may already have torn this boot down and a new
    // play may own the listeners by now: only the still-pending boot may clean.
    if (!this.rehydrating && this.bootEpoch === null) return;
    detachListeners(this.unlistenFns);
    this.unlistenFns = [];
    this.session.finishRelease();
    this.rehydrating = false;
    this.bootEpoch = null;
    this.bootProbe = null;
  }
}
