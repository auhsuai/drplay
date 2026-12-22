import {
  describeError,
  MPV_AUDIO_DEVICE,
  MPV_COMMANDS,
  MPV_PROPERTY_ARGS,
  VOLUME_SCALE,
} from "../mpvProtocol";
import { toMpvVolume } from "./derive";
import { logWarn } from "./log";
import type { StoredAudioSettings } from "../../utils/playerPersistence";

/** Everything the volume/audio-device facade needs from the controller —
 *  the engine lifecycle stays owned by EngineSession. */
export interface VolumePort {
  /** Has the sidecar been spawned (`session.isStarted`)? */
  isEngineStarted(): boolean;
  /** The engine's single IPC path. */
  sendCommand(cmd: string[]): Promise<unknown>;
  /** User-driven settings change (not hydration/seeding) for persistence. */
  onSettingsChanged?: ((settings: StoredAudioSettings) => void) | undefined;
}

function normalizeAudioDevice(name: string): string {
  const trimmed = name.trim();
  return trimmed === "" ? MPV_AUDIO_DEVICE.auto : trimmed;
}

/** Facade volume/mute/audio-device state extracted from MpvAudioController
 *  (plan 02, CP2). Owns only these settings; it never reads playback state
 *  and never arms a timer. */
export class VolumeController {
  private volume = 1;
  private muted = false;
  private audioDevice: string = MPV_AUDIO_DEVICE.auto;
  /** One-shot fallback guard: reset only when the user explicitly selects a
   *  device again (`setAudioDevice`). */
  private audioDeviceFallbackHandled = false;
  private readonly port: VolumePort;

  constructor(port: VolumePort) {
    this.port = port;
  }

  private snapshot(): StoredAudioSettings {
    return {
      volume: this.volume,
      muted: this.muted,
      audioDevice: this.audioDevice,
    };
  }

  private notifySettingsChanged(): void {
    this.port.onSettingsChanged?.(this.snapshot());
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    this.notifySettingsChanged();
    // Muted: keep silent at 0 (unmute restores); pre-spawn it just stores — applied in ensureStarted.
    if (!this.muted && this.port.isEngineStarted()) this.apply();
  }

  public toggleMute(): boolean {
    this.muted = !this.muted;
    this.notifySettingsChanged();
    if (this.port.isEngineStarted()) this.apply();
    return this.muted;
  }

  /** Seed facade state from a running engine's snapshot without sending a
   *  command: the engine is already at this level, and a later spawn/swap
   *  re-applies it instead of jumping back to 100%. */
  public seedFromEngine(mpvVolume: number | null, muted: boolean | null): void {
    if (mpvVolume !== null && Number.isFinite(mpvVolume)) {
      this.volume = Math.max(0, Math.min(1, mpvVolume / VOLUME_SCALE));
    }
    if (muted !== null) this.muted = muted;
  }

  /** Seed the persisted/engine device selection without sending or persisting. */
  public seedAudioDevice(device: string | null): void {
    if (device === null) return;
    this.audioDevice = normalizeAudioDevice(device);
    this.audioDeviceFallbackHandled = false;
  }

  /** Boot hydration: when a live engine snapshot exists (`engineTruth`), its
   *  volume/mute truth is kept; otherwise the persisted values seed the
   *  facade so the next spawn applies them instead of jumping to 100%. */
  public hydrateAudioSettings(
    settings: StoredAudioSettings,
    engineTruth: boolean,
  ): void {
    if (!engineTruth) {
      if (Number.isFinite(settings.volume)) {
        this.volume = Math.max(0, Math.min(1, settings.volume));
      }
      this.muted = settings.muted;
    }
    this.audioDevice = normalizeAudioDevice(settings.audioDevice);
    this.audioDeviceFallbackHandled = false;
  }

  public getVolume(): number {
    return this.volume;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public getAudioDevice(): string {
    return this.audioDevice;
  }

  public isExplicitAudioDevice(): boolean {
    return this.audioDevice !== MPV_AUDIO_DEVICE.auto;
  }

  public isAudioDeviceFallbackHandled(): boolean {
    return this.audioDeviceFallbackHandled;
  }

  /** User-selected device: store, re-arm the one-shot fallback, persist, and
   *  apply immediately when the engine is running. Rejects on IPC failure so
   *  the menu can surface it (the caller owns the toast). */
  public async setAudioDevice(name: string): Promise<void> {
    const device = normalizeAudioDevice(name);
    this.audioDevice = device;
    this.audioDeviceFallbackHandled = false;
    this.notifySettingsChanged();
    if (!this.port.isEngineStarted()) return;
    try {
      await this.port.sendCommand([
        MPV_COMMANDS.setProperty,
        MPV_PROPERTY_ARGS.audioDevice,
        device,
      ]);
    } catch (e: unknown) {
      logWarn(`audio-device-apply-failed: ${describeError(e)}`);
      throw e;
    }
  }

  /** Explicit device loss fallback: reset to auto once and tell mpv to reload
   *  its audio output (writing `audio-device` schedules AO reloading per mpv
   *  manual). Returns false when the one-shot was already spent. */
  public fallbackAudioDeviceToAuto(): boolean {
    if (this.audioDeviceFallbackHandled) return false;
    this.audioDeviceFallbackHandled = true;
    this.audioDevice = MPV_AUDIO_DEVICE.auto;
    this.notifySettingsChanged();
    if (this.port.isEngineStarted()) {
      void this.port
        .sendCommand([
          MPV_COMMANDS.setProperty,
          MPV_PROPERTY_ARGS.audioDevice,
          MPV_AUDIO_DEVICE.auto,
        ])
        .catch((e: unknown) => {
          logWarn(`audio-device-fallback-apply-failed: ${describeError(e)}`);
        });
    }
    return true;
  }

  /** Mirror the stored volume/device onto mpv — also the re-apply after spawn/swap. */
  public apply(): void {
    const mpvVolume = toMpvVolume(this.volume, this.muted);
    void this.port
      .sendCommand([
        MPV_COMMANDS.setProperty,
        MPV_PROPERTY_ARGS.volume,
        String(mpvVolume),
      ])
      .catch((e: unknown) => {
        logWarn(`volume-apply-failed: ${describeError(e)}`);
      });
    if (this.isExplicitAudioDevice()) {
      void this.port
        .sendCommand([
          MPV_COMMANDS.setProperty,
          MPV_PROPERTY_ARGS.audioDevice,
          this.audioDevice,
        ])
        .catch((e: unknown) => {
          logWarn(`audio-device-apply-failed: ${describeError(e)}`);
        });
    }
  }
}
