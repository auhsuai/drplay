import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deferMetadataFetch,
  isPlaybackFlowingFor,
  METADATA_DEFER_FALLBACK_MS,
  type MetadataDeferAudio,
} from "./metadataDefer";

type Handler = (payload?: unknown) => void;

/** Minimal engine double: the event surface + the two re-entry probes. */
function makeAudio(options: { trackId?: string; currentTime?: number } = {}) {
  const handlers = new Map<string, Set<Handler>>();
  const engine = {
    trackId: options.trackId ?? null,
    currentTime: options.currentTime ?? 0,
  };
  const audio: MetadataDeferAudio = {
    on: (event, handler) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler as Handler);
      return () => {
        handlers.get(event)?.delete(handler as Handler);
      };
    },
    getCurrentTrackId: () => engine.trackId,
    getCurrentTime: () => engine.currentTime,
  };
  const emit = (event: string, payload?: unknown) => {
    for (const h of [...(handlers.get(event) ?? [])]) h(payload);
  };
  return {
    audio,
    engine,
    emit,
    listenerCount: (event: string) => handlers.get(event)?.size ?? 0,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isPlaybackFlowingFor", () => {
  it("is false with no engine identity (nothing loaded / released)", () => {
    const audio: MetadataDeferAudio = { on: () => () => {} };
    expect(isPlaybackFlowingFor(audio, "t1")).toBe(false);
  });

  it("is false for ANOTHER track even when audio is flowing on it", () => {
    const { audio } = makeAudio({ trackId: "other", currentTime: 42 });
    expect(isPlaybackFlowingFor(audio, "t1")).toBe(false);
  });

  it("is false for the right track while its playhead is still 0 (no real push yet)", () => {
    const { audio } = makeAudio({ trackId: "t1", currentTime: 0 });
    expect(isPlaybackFlowingFor(audio, "t1")).toBe(false);
  });

  it("is true once the engine is on this track past 0", () => {
    const { audio } = makeAudio({ trackId: "t1", currentTime: 0.25 });
    expect(isPlaybackFlowingFor(audio, "t1")).toBe(true);
  });

  it("rejects a non-finite playhead (defensive: NaN must not read as flowing)", () => {
    const { audio } = makeAudio({ trackId: "t1", currentTime: Number.NaN });
    expect(isPlaybackFlowingFor(audio, "t1")).toBe(false);
  });
});

describe("deferMetadataFetch", () => {
  it("fires at once from the engine probe and registers no listener", () => {
    const { audio, listenerCount } = makeAudio({
      trackId: "t1",
      currentTime: 12,
    });
    const onFire = vi.fn();
    deferMetadataFetch(audio, new AbortController().signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire,
      onDrop: vi.fn(),
    });
    expect(onFire).toHaveBeenCalledTimes(1);
    expect(listenerCount("first-audio")).toBe(0);
  });

  it("otherwise waits: fires on this track's first-audio, exactly once", () => {
    const { audio, emit } = makeAudio();
    const onFire = vi.fn();
    deferMetadataFetch(audio, new AbortController().signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire,
      onDrop: vi.fn(),
    });
    emit("first-audio", { trackId: "other", attempt: 1 });
    expect(onFire).not.toHaveBeenCalled();
    emit("first-audio", { trackId: "t1", attempt: 2 });
    emit("first-audio", { trackId: "t1", attempt: 2 });
    expect(onFire).toHaveBeenCalledTimes(1);
  });

  it("fires on the shared fallback when the engine stays silent", () => {
    vi.useFakeTimers();
    const { audio } = makeAudio();
    const onFire = vi.fn();
    deferMetadataFetch(audio, new AbortController().signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire,
      onDrop: vi.fn(),
    });
    vi.advanceTimersByTime(METADATA_DEFER_FALLBACK_MS - 1);
    expect(onFire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFire).toHaveBeenCalledTimes(1);
  });

  it("drops on this track's playback error and never fires late", () => {
    vi.useFakeTimers();
    const { audio, emit } = makeAudio();
    const onFire = vi.fn();
    const onDrop = vi.fn();
    deferMetadataFetch(audio, new AbortController().signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire,
      onDrop,
    });
    emit("error", { message: "boom", code: "format_error", trackId: "t1" });
    expect(onDrop).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(METADATA_DEFER_FALLBACK_MS * 3);
    expect(onFire).not.toHaveBeenCalled();
  });

  it("drops on abort (track change / unmount) and frees the listeners", () => {
    const { audio, listenerCount } = makeAudio();
    const controller = new AbortController();
    const onDrop = vi.fn();
    deferMetadataFetch(audio, controller.signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire: vi.fn(),
      onDrop,
    });
    controller.abort();
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(listenerCount("first-audio")).toBe(0);
    expect(listenerCount("error")).toBe(0);
  });

  it("does nothing at all on an already-aborted signal", () => {
    const { audio, listenerCount } = makeAudio();
    const controller = new AbortController();
    controller.abort();
    const onFire = vi.fn();
    const onDrop = vi.fn();
    deferMetadataFetch(audio, controller.signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire,
      onDrop,
    });
    expect(onFire).not.toHaveBeenCalled();
    expect(onDrop).not.toHaveBeenCalled();
    expect(listenerCount("first-audio")).toBe(0);
  });

  it("dispose releases the listeners/timer silently (no fire, no drop)", () => {
    vi.useFakeTimers();
    const { audio, listenerCount } = makeAudio();
    const onFire = vi.fn();
    const onDrop = vi.fn();
    const dispose = deferMetadataFetch(audio, new AbortController().signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire,
      onDrop,
    });
    dispose();
    expect(listenerCount("first-audio")).toBe(0);
    vi.advanceTimersByTime(METADATA_DEFER_FALLBACK_MS * 3);
    expect(onFire).not.toHaveBeenCalled();
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("a fired defer never fires a second time when the fallback would have run", () => {
    vi.useFakeTimers();
    const { audio, emit } = makeAudio();
    const onFire = vi.fn();
    deferMetadataFetch(audio, new AbortController().signal, {
      trackId: "t1",
      fallbackMs: METADATA_DEFER_FALLBACK_MS,
      onFire,
      onDrop: vi.fn(),
    });
    emit("first-audio", { trackId: "t1", attempt: 1 });
    vi.advanceTimersByTime(METADATA_DEFER_FALLBACK_MS * 3);
    expect(onFire).toHaveBeenCalledTimes(1);
  });
});
