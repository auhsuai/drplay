import type { Track } from "../types";
import type { BufferedSource } from "../utils/bufferedRange";
import { captureError } from "../utils/errorLog";
import {
  writeAudioSettings,
  type StoredAudioSettings,
} from "../utils/playerPersistence";
import type { AudioEventMap, AudioEventHandler } from "./audioNativeEvents";
import { MpvAudioController } from "./mpvAudio";
import type { EngineBootSnapshot } from "./mpvAudio/types";

export type { AudioEventMap, AudioEventHandler } from "./audioNativeEvents";

const AUDIO_SETTINGS_SAVE_DEBOUNCE_MS = 250;
const LOGGER_SOURCE = "AudioController";

/**
 * Facade giữ NGUYÊN 100% public API của engine web cũ (plan
 * 2026-09-11-mpv-engine mục 2.1) — ruột đã chuyển sang mpv sidecar qua
 * `MpvAudioController`. UI/hooks tiếp tục gọi `AudioController.getInstance()`
 * mà không đổi import nào.
 */
export class AudioController {
  private static instance: AudioController | undefined;
  private readonly engine: MpvAudioController;
  private pendingAudioSettings: StoredAudioSettings | null = null;
  private audioSettingsTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor() {
    this.engine = new MpvAudioController({
      onAudioSettingsChanged: (settings) => {
        this.scheduleAudioSettingsSave(settings);
      },
    });
  }

  private scheduleAudioSettingsSave(settings: StoredAudioSettings): void {
    this.pendingAudioSettings = settings;
    if (this.audioSettingsTimer !== null) {
      clearTimeout(this.audioSettingsTimer);
    }
    this.audioSettingsTimer = setTimeout(() => {
      this.audioSettingsTimer = null;
      this.flushAudioSettingsSave();
    }, AUDIO_SETTINGS_SAVE_DEBOUNCE_MS);
  }

  private flushAudioSettingsSave(): void {
    const settings = this.pendingAudioSettings;
    this.pendingAudioSettings = null;
    if (settings === null) return;
    void writeAudioSettings(settings).catch((e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      void captureError({
        level: "warn",
        source: LOGGER_SOURCE,
        kind: "audio-settings-save-failed",
        message: `audio-settings-save-fail: ${message}`,
      });
    });
  }

  public static getInstance(): AudioController {
    if (!AudioController.instance) {
      AudioController.instance = new AudioController();
    }
    return AudioController.instance;
  }

  public on<K extends keyof AudioEventMap>(
    event: K,
    handler: AudioEventHandler<K>,
  ): () => void {
    return this.engine.on(event, handler);
  }

  public async playTrack(track: Track, startTime?: number): Promise<void> {
    await this.engine.playTrack(track, startTime);
  }

  /** Forced same-track reload (new `streamUrl`), optionally pinned paused. */
  public async reloadTrack(
    track: Track,
    startTime?: number,
    keepPaused = false,
  ): Promise<void> {
    await this.engine.reloadTrack(track, startTime, keepPaused);
  }

  public pause(): void {
    this.engine.pause();
  }

  public seek(time: number): void {
    this.engine.seek(time);
  }

  public setVolume(vol: number): void {
    this.engine.setVolume(vol);
  }

  public toggleMute(): boolean {
    return this.engine.toggleMute();
  }

  public getVolume(): number {
    return this.engine.getVolume();
  }

  public isMuted(): boolean {
    return this.engine.isMuted();
  }

  public getAudioDevice(): string {
    return this.engine.getAudioDevice();
  }

  public setAudioDevice(name: string): Promise<void> {
    return this.engine.setAudioDevice(name);
  }

  /** Boot hydration from persisted settings (engine snapshot wins volume/mute
   *  when `engineTruth` is true). Never sends a command or schedules a write. */
  public hydrateAudioSettings(
    settings: StoredAudioSettings,
    engineTruth: boolean,
  ): void {
    this.engine.hydrateAudioSettings(settings, engineTruth);
  }

  public getCurrentTime(): number {
    return this.engine.getCurrentTime();
  }

  public getCurrentTrackId(): string | null {
    return this.engine.getCurrentTrackId();
  }

  public getDuration(): number {
    return this.engine.getDuration();
  }

  public getBuffered(): BufferedSource {
    return this.engine.getBuffered();
  }

  /**
   * The stream proxy's localhost port for the CURRENT engine session.
   *
   * The one accessor every non-engine reader of the stream uses (embedded
   * chapters today), because it is the same `ensureProxyPort` the player's own
   * `loadfile` goes through: a second accessor would be a second port to start,
   * clear and re-create.
   */
  public getProxyPort(): Promise<number> {
    return this.engine.getProxyPort();
  }

  /**
   * The random path capability of that same stream proxy.
   *
   * A stream URL is `/stream/{capability}/{fileId}`, so a reader that builds
   * one needs both halves. Same singleton start as `getProxyPort` — the two
   * accessors resolve against ONE proxy instance, never a second one.
   */
  public getProxyCapability(): Promise<string> {
    return this.engine.getProxyCapability();
  }

  public release(): void {
    this.engine.release();
  }

  /** Awaitable engine shutdown used before a WebView reload (F5). */
  public shutdownForReload(): Promise<void> {
    // Flush any debounced volume/device change before the WebView goes away.
    if (this.audioSettingsTimer !== null) {
      clearTimeout(this.audioSettingsTimer);
      this.audioSettingsTimer = null;
    }
    this.flushAudioSettingsSave();
    return this.engine.shutdownForReload();
  }

  /** Read-only boot probe: pause a surviving engine and snapshot it, or null
   *  when no engine is running. See MpvAudioControllerBoot. */
  public probeAndSuspendEngineForBoot(): Promise<EngineBootSnapshot | null> {
    return this.engine.probeAndSuspendEngineForBoot();
  }

  public adoptBootSnapshot(
    snapshot: EngineBootSnapshot,
    track: Track,
    stopTime: number,
    duration: number,
  ): Promise<boolean> {
    return this.engine.adoptBootSnapshot(snapshot, track, stopTime, duration);
  }

  public discardBootSnapshot(snapshot?: EngineBootSnapshot | null): void {
    this.engine.discardBootSnapshot(snapshot);
  }
}
