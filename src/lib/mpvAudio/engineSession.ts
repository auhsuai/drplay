import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ensureVideoHostAcquired } from "../videoHost";
import {
  dispatchMpvEvent,
  dispatchPropertyEvent,
  isRecord,
  LOADFILE_RESTART_TIMEOUT_MS,
  PROXY_START_TIMEOUT_MS,
  TAURI_COMMANDS,
  TAURI_EVENTS,
  withStallQueryTimeout,
  type MpvEventCallbacks,
} from "../mpvProtocol";
import { detachListeners } from "./eventHub";

/** Everything the session needs from the controller — explicit, one-way. */
export interface EngineSessionDeps {
  events: MpvEventCallbacks;
  noteProxyError(payload: unknown): void;
  applyVolume(): void;
  getUnlistenFns(): UnlistenFn[];
  setUnlistenFns(fns: UnlistenFn[]): void;
  /** Boot adoption is reading its snapshot: events are ignored until the
   *  snapshot seeds the controller (snapshot is authoritative). */
  isRehydrating?: () => boolean;
}

/** The started proxy's addressing info: the loopback port plus the random
 *  per-process path capability every stream URL carries. */
export interface ProxyInfo {
  port: number;
  capability: string;
}

/** Lifecycle/connection session extracted from MpvAudioController (Chặng B):
 *  spawn dedupe, lifecycle epoch, per-connection identity (Fix B3/R2.2),
 *  proxy info and the load-deadline sidecar swap. Playback state machines
 *  stay in the controller. */
export class EngineSession {
  private started = false;
  // Why: release() must invalidate every async continuation still in flight
  // (listener attach / spawn / loadfile) so none resurrects engine state.
  private lifecycleEpoch = 0;
  // Why (Fix B3): stale-event identity across a loadfile — Rust tags every
  // mpv-property/mpv-event with the load-epoch of the sidecar connection it
  // was dispatched under, and every `mpv_command` reply carries the current
  // tag (`load_epoch`). Events below the latest loadfile reply's epoch belong
  // to the previous track and must not drive the new one.
  private engineEpochValue = 0;
  // Why (R2.2): the epoch counter is per connection — a fresh sidecar restarts
  // it at 0 (Fix B3), so an in-flight event of the REPLACED connection can sit
  // above the new base and pass the epoch filter (B1), and release() resetting
  // the base to 0 lets late events drive a torn-down engine (RC-1). Rust mints
  // a process-wide monotonic `conn` per connection and tags every event with
  // it; the engine adopts it from the `mpv_spawn` reply and drops every event
  // of another connection. `null` = no live connection (pre-spawn / released).
  private engineConnValue: number | null = null;
  /** Shared in-flight spawn attempt — concurrent playTrack calls join it. */
  private startPromise: Promise<boolean> | null = null;
  /** Shared in-flight sidecar swap of a load-deadline restart (F8-1): every
   *  new load request parks on it (ensureStarted) instead of issuing a
   *  loadfile into the dying process. */
  private restartInFlight: Promise<void> | null = null;
  private proxyInfo: ProxyInfo | null = null;
  /** Shared in-flight `stream_proxy_start`, so concurrent callers join it.
   *
   * Distinct from `proxyInfo`: that holds the RESOLVED port + capability, this
   * holds the pending start. Both are needed because the info is only assigned
   * once the invoke resolves, leaving a window in which every caller would
   * otherwise issue its own start. The chapter reader lives in that window by
   * design (it begins at load time, next to the player's own `loadTrack`). */
  private infoPromise: Promise<ProxyInfo> | null = null;
  private readonly deps: EngineSessionDeps;

  constructor(deps: EngineSessionDeps) {
    this.deps = deps;
  }

  public get isStarted(): boolean {
    return this.started;
  }

  public get epoch(): number {
    return this.lifecycleEpoch;
  }

  public get port(): number | null {
    return this.proxyInfo?.port ?? null;
  }

  /** The capability segment of the started proxy, or null before it starts. */
  public get capability(): string | null {
    return this.proxyInfo?.capability ?? null;
  }

  /** Read-only state for the controller's private observability bridge
   *  (guard tests pin the epoch/connection resets). */
  public get engineEpoch(): number {
    return this.engineEpochValue;
  }

  public get engineConn(): number | null {
    return this.engineConnValue;
  }

  public trackRestart(swap: Promise<void>): void {
    this.restartInFlight = swap;
  }

  public clearRestart(swap: Promise<void>): void {
    if (this.restartInFlight === swap) this.restartInFlight = null;
  }

  /** release() part 1 — runs BEFORE listener detach: bump FIRST so every
   *  in-flight continuation observes the teardown at its next await boundary. */
  public beginRelease(): void {
    this.lifecycleEpoch += 1;
    this.startPromise = null;
    this.restartInFlight = null;
  }

  /** release() part 2 — runs AFTER listener detach (same teardown order). */
  public finishRelease(): void {
    this.started = false;
    // Fix B3: a torn-down sidecar owns no epoch — the next spawn starts fresh.
    this.engineEpochValue = 0;
    // R2.2: and no connection — late events of the torn-down sidecar must not
    // revive timers/state (RC-1).
    this.engineConnValue = null;
    this.proxyInfo = null;
    // The in-flight start belongs to the teardown too: a caller that joined it
    // must not keep a reference after the engine is gone (the next play starts a
    // fresh one).
    this.infoPromise = null;
  }

  /** onEngineClosed: mpv died without an end-file — reset lifecycle so the
   *  next playTrack respawns via mpv_spawn. */
  public markEngineClosed(): void {
    this.started = false;
    // R2.2: the connection is gone — any further event tagged with its id is
    // late by definition and must not drive the engine.
    this.engineConnValue = null;
  }

  public async ensureStarted(epoch: number): Promise<boolean> {
    // Why (F8-1): a load-deadline restart swaps the sidecar internally — the
    // old mpv is going away and its replacement is not up yet, so issuing a
    // loadfile now would race a dying process (and the restart's own reload
    // would then clobber the newcomer). Park the request until the swap
    // settles; `started` deliberately stays true across it. A failed swap
    // resolves the wait and lets the request surface its own bounded failure.
    if (this.restartInFlight) {
      try {
        await this.restartInFlight;
      } catch {
        // onLoadDeadline owns the swap's single failure surface (F8-6 dedupe).
      }
      // Release during the wait: this request belongs to a torn-down
      // lifecycle — it must not boot a fresh engine (no resurrection).
      if (this.isStale(epoch)) return false;
    }
    if (this.started) return true;
    // Why: dedupe concurrent playTrack calls — one spawn attempt wins, the
    // rest join it instead of attaching a second listener set.
    if (this.startPromise) return this.startPromise;
    const attempt = this.startEngine();
    this.startPromise = attempt;
    try {
      return await attempt;
    } finally {
      // Identity check: only this exact attempt owns the memo — a release or
      // a newer attempt must never be clobbered here.
      if (this.startPromise === attempt) this.startPromise = null;
    }
  }

  /** Spawn attempt body. Returns false when release() made it stale mid-flight. */
  private async startEngine(): Promise<boolean> {
    const epoch = this.lifecycleEpoch;
    const attached: UnlistenFn[] = [];
    try {
      const listeners = await this.attachListeners(epoch);
      if (listeners === null) return false;
      attached.push(...listeners);
      // ORDERING CONTRACT (Slice 2): mpv reads `--wid` ONCE, at spawn, so the
      // native video host must exist BEFORE this call — otherwise video opens
      // in mpv's own top-level window for the whole engine session. The
      // acquire resolves 0 (never throws) when the host is unavailable, which
      // degrades to exactly that pre-Slice-1 behavior instead of failing the
      // spawn. App also acquires on startup (src/App.tsx), so by the time a
      // first play reaches here the handle is usually already memoized.
      await ensureVideoHostAcquired();
      if (this.isStale(epoch)) return this.disposeStaleStart(attached);
      const reply = await invoke(TAURI_COMMANDS.mpvSpawn);
      if (this.isStale(epoch)) return this.disposeStaleStart(attached);
      // Fix B3: a fresh sidecar's load epoch restarts at 0 (the Rust counter
      // is per connection) — adopting that base keeps its events from being
      // dropped below a previous track's epoch after a crash respawn.
      this.engineEpochValue = 0;
      // R2.2: adopt the new connection's identity so its events — and only
      // its — are accepted from here on.
      this.noteSpawnReply(reply);
    } catch (e: unknown) {
      detachListeners(attached);
      throw e;
    }
    this.deps.setUnlistenFns(attached);
    this.started = true;
    // Fresh mpv starts at volume 100 — re-apply the stored (or muted) volume.
    this.deps.applyVolume();
    return true;
  }

  /** Attach the three Tauri listeners filtered by connection identity. The
   *  same listener set serves fresh spawn and boot rehydration (listener
   *  before snapshot). Returns null when release() invalidated the attempt. */
  private async attachListeners(epoch: number): Promise<UnlistenFn[] | null> {
    const attached: UnlistenFn[] = [];
    try {
      attached.push(
        await listen(TAURI_EVENTS.property, (event) => {
          if (this.isStaleEnginePayload(event.payload)) return;
          if (this.deps.isRehydrating?.() === true) return;
          dispatchPropertyEvent(event.payload, this.deps.events);
        }),
      );
      if (this.isStale(epoch)) {
        detachListeners(attached);
        return null;
      }
      attached.push(
        await listen(TAURI_EVENTS.event, (event) => {
          if (this.isStaleEnginePayload(event.payload)) return;
          if (this.deps.isRehydrating?.() === true) return;
          dispatchMpvEvent(event.payload, this.deps.events);
        }),
      );
      if (this.isStale(epoch)) {
        detachListeners(attached);
        return null;
      }
      attached.push(
        await listen(TAURI_EVENTS.streamProxyError, (event) => {
          if (this.deps.isRehydrating?.() === true) return;
          this.deps.noteProxyError(event.payload);
        }),
      );
      if (this.isStale(epoch)) {
        detachListeners(attached);
        return null;
      }
      return attached;
    } catch (e: unknown) {
      detachListeners(attached);
      throw e;
    }
  }

  /** Boot adoption: attach conn-filtered listeners to an already-running
   *  engine without spawning or touching the surface. The controller keeps
   *  events gated until it seeds its snapshot, or discards via release. */
  public async attachToRunning(epoch: number, conn: number): Promise<boolean> {
    if (this.isStale(epoch) || this.started) return false;
    const attached = await this.attachListeners(epoch);
    if (attached === null) return false;
    this.engineConnValue = conn;
    this.engineEpochValue = 0;
    this.started = true;
    this.deps.setUnlistenFns(attached);
    return true;
  }

  /** True when release() bumped the epoch past the captured one. */
  public isStale(epoch: number): boolean {
    return epoch !== this.lifecycleEpoch;
  }

  /** A stale start owns handles release() never saw: drop them, touch no state. */
  private disposeStaleStart(attached: UnlistenFn[]): boolean {
    detachListeners(attached);
    return false;
  }

  public async ensureProxyPort(): Promise<number> {
    return (await this.ensureProxyInfo()).port;
  }

  /** Resolve the started proxy's `{port, capability}`. Both URL segments come
   *  from ONE invoke, so the player's loadfile and the chapter reader can never
   *  disagree about which proxy they mean. */
  public async ensureProxyInfo(): Promise<ProxyInfo> {
    if (this.proxyInfo !== null) return this.proxyInfo;
    // Why the in-flight promise is shared: `proxyInfo` is only written AFTER
    // the await resolves, so two concurrent callers used to both see `null` and
    // both invoke `stream_proxy_start`. That is what the chapter reader meets
    // now that it starts at load time instead of at `first-audio` — it races the
    // player's own `loadTrack`, which is exactly the window this dedupe closes.
    // The Rust command is idempotent (it returns the started port+capability
    // from a mutex-guarded slot), so the duplicate was never a correctness bug,
    // but it was a wasted IPC round trip on every first play and a second lock
    // contention against the very startup it was trying to join.
    if (this.infoPromise) return this.infoPromise;
    // Why (D8): a hung stream_proxy_start reply must not hold the playback
    // attempt open forever. The timeout throws before the assignment, so
    // proxyInfo stays null — the next attempt re-invokes (Rust side is
    // idempotent) and a late reply can never write stale info.
    const attempt = withStallQueryTimeout(
      invoke<unknown>(TAURI_COMMANDS.streamProxyStart),
      PROXY_START_TIMEOUT_MS,
    ).then(
      (reply) => {
        // The reply is `StreamProxyInfo { port, capability }`; a malformed one
        // is a failed start, not a URL with `undefined`/`[object Object]` in it.
        if (
          !isRecord(reply) ||
          typeof reply["port"] !== "number" ||
          typeof reply["capability"] !== "string"
        ) {
          throw new Error("stream_proxy_start replied without port/capability");
        }
        const info: ProxyInfo = {
          port: reply["port"],
          capability: reply["capability"],
        };
        this.proxyInfo = info;
        return info;
      },
      (error: unknown) => {
        // A failed start is not memoized: the next caller must be allowed to try
        // again (the comment above describes the same intent for `proxyInfo`).
        throw error;
      },
    );
    this.infoPromise = attempt;
    try {
      return await attempt;
    } finally {
      // Identity check: only this exact attempt owns the memo, so a release (or
      // a newer attempt after a failed start) is never clobbered here.
      if (this.infoPromise === attempt) this.infoPromise = null;
    }
  }

  /** True when a tagged event payload cannot drive THIS engine (Fix B3 +
   *  R2.2): its connection is not the live one, or it predates the latest
   *  loadfile reply. Robust by contract: a payload missing the tag passes, so
   *  an older sender stays compatible. */
  private isStaleEnginePayload(payload: unknown): boolean {
    if (!isRecord(payload)) return false;
    const conn = payload["conn"];
    if (
      typeof conn === "number" &&
      (this.engineConnValue === null || conn !== this.engineConnValue)
    ) {
      // A tagged event of a replaced (or absent) connection: its epoch base
      // was reset by the respawn/release, so it must never drive this engine.
      return true;
    }
    const epoch = payload["epoch"];
    return typeof epoch === "number" && epoch < this.engineEpochValue;
  }

  /** Adopt the connection identity of an `mpv_spawn` reply (R2.2). Idempotent
   *  for the spawn no-op path (running sidecar answers with its own id); a
   *  malformed/legacy reply without a numeric `conn` is a no-op. */
  private noteSpawnReply(reply: unknown): void {
    if (!isRecord(reply)) return;
    const conn = reply["conn"];
    if (typeof conn === "number") this.engineConnValue = conn;
  }

  /** Adopt the load epoch of a `loadfile` reply (Rust returns
   *  `{ data, load_epoch }` for every `mpv_command`). Monotonic — a lower tag
   *  never lowers the base; a missing/malformed tag is a no-op. */
  public noteLoadEpoch(reply: unknown): void {
    if (!isRecord(reply)) return;
    const epoch = reply["load_epoch"];
    if (typeof epoch !== "number") return;
    this.engineEpochValue = Math.max(this.engineEpochValue, epoch);
  }

  /** One load-deadline sidecar swap (F8-1): shutdown the wedged mpv, spawn
   *  the replacement, then re-base the per-connection state (Fix B3 epoch,
   *  facade volume). Shared through `restartInFlight` so concurrent load
   *  requests wait it out instead of racing a dying process. Each IPC call is
   *  bounded; a release mid-swap aborts at the next await boundary. */
  public async swapSidecar(epoch: number): Promise<void> {
    await withStallQueryTimeout(
      invoke(TAURI_COMMANDS.mpvShutdown),
      LOADFILE_RESTART_TIMEOUT_MS,
    );
    if (this.isStale(epoch)) return;
    // Same `--wid` ordering contract as startEngine: the replacement sidecar
    // reads the flag at ITS spawn too. Memoized, so this is a no-op resolve
    // for every restart after the first.
    await ensureVideoHostAcquired();
    if (this.isStale(epoch)) return;
    const reply = await withStallQueryTimeout(
      invoke(TAURI_COMMANDS.mpvSpawn),
      LOADFILE_RESTART_TIMEOUT_MS,
    );
    if (this.isStale(epoch)) return;
    // Fix B3: the replacement sidecar's epoch counter restarts at 0 — a stale
    // epoch base would drop every event of whatever loads next.
    this.engineEpochValue = 0;
    // R2.2: the replacement is a new connection — the old id's events (its
    // epoch base reset above) must never pass again.
    this.noteSpawnReply(reply);
    // A fresh mpv starts at volume 100 — re-apply the facade volume.
    this.deps.applyVolume();
  }
}
