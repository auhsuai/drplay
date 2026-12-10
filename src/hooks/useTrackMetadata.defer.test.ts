// @vitest-environment jsdom
/**
 * TASK-3 (a/c) — the metadata fetch must stay OUT of the first-byte window.
 *
 * Contract under test, on the shared `useTrackMetadata` lifecycle that every
 * player-surface consumer (PlayerBar/TrackInfo, NowPlaying, SongCard,
 * PremiumCard) routes through:
 *
 *  1. A committed track that would go to the NETWORK must not issue
 *     `getTrackMetadata` before the engine proves audio flows
 *     (`first-audio`) — that 1.5MB head range fetch competes with mpv's own
 *     first stream request for Drive quota.
 *  2. `first-audio` never arrives (dead/stuck session) -> the shared fallback
 *     timeout (METADATA_DEFER_FALLBACK_MS, the SAME constant
 *     usePlayerTrackPlayback uses) still fires the fetch.
 *  3. A superseded track (new fileId before first-audio) never fetches the old
 *     file; the old defer is dropped via its AbortSignal.
 *  4. A CACHE HIT (metadata already in the mem cache) is served IMMEDIATELY —
 *     deferring a cached cover would regress "re-open an already-heard track".
 *  5. Unmount while deferred -> no fetch at all.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRACK_METADATA_DEBOUNCE_MS,
  useTrackMetadata,
} from "./useTrackMetadata";
import type { TrackMetadataOptions } from "./useTrackMetadata";
import { getTrackMetadata } from "../utils/metadata";
import { hasCachedRow, metadataCache } from "../utils/metadata/cache";
import { buildCoverBlobUrl, buildCoverUrl } from "../utils/coverStore";
import type { CachedMetadata } from "../utils/metadata";

vi.mock("../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
}));

// C17: the defer gate now probes IDB through hasCachedRow. Only that function
// is replaced — the REAL cache module stays in place so metadataCache is the
// genuine Map the mem-hit path reads (and the test keeps clearing it).
const { hasCachedRowMock } = vi.hoisted(() => ({ hasCachedRowMock: vi.fn() }));

vi.mock("../utils/metadata/cache", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/metadata/cache")>();
  return { ...actual, hasCachedRow: hasCachedRowMock };
});

vi.mock("../utils/coverStore", () => ({
  buildCoverBlobUrl: vi.fn(() => "blob:mock-cover"),
  buildCoverUrl: vi.fn(() => "drplay:mock-cover"),
  revokeCoverBlobUrl: vi.fn(),
}));

type Handler = (payload?: unknown) => void;

const audioMock = vi.hoisted(() => {
  const handlers = new Map<string, Set<Handler>>();
  // Mutable engine truth the defer's re-entry probe reads (mpvAudio: the track
  // it is actually on + a playhead that only a REAL time-pos push advances).
  const engine = { trackId: null as string | null, currentTime: 0 };
  return {
    handlers,
    engine,
    on: vi.fn((event: string, handler: Handler) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler);
      return () => {
        handlers.get(event)?.delete(handler);
      };
    }),
    getCurrentTrackId: vi.fn(() => engine.trackId),
    getCurrentTime: vi.fn(() => engine.currentTime),
  };
});

vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

function emitAudio(event: string, payload?: unknown): void {
  // Model the engine truth the real mpv controller carries alongside the
  // event: first-audio proof means "on this track, past 0".
  if (event === "first-audio") {
    const id = (payload as { trackId?: string } | undefined)?.trackId;
    if (id !== undefined) audioMock.engine.trackId = id;
    audioMock.engine.currentTime = 1.5;
  }
  for (const h of [...(audioMock.handlers.get(event) ?? [])]) h(payload);
}

const mockedFetch = vi.mocked(getTrackMetadata);

function makeMetadata(overrides: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderMetadata(options: Partial<TrackMetadataOptions> = {}) {
  const onMetadata = vi.fn();
  const onError = vi.fn();
  const result = renderHook(
    ({
      fileId,
      size,
      originalName,
    }: {
      fileId: string;
      size?: number;
      originalName?: string;
    }) =>
      useTrackMetadata({
        fileId,
        token: "tok",
        size,
        originalName,
        // The player surfaces opt in (TrackInfo / useNowPlayingMetadata); this
        // suite locks the opted-in contract.
        deferUntilPlayback: true,
        ...options,
        onMetadata,
        onError,
      }),
    {
      initialProps: {
        fileId: options.fileId ?? "file-1",
        size: options.size ?? 1024,
        originalName: options.originalName ?? "song.mp3",
      },
    },
  );
  return { ...result, onMetadata, onError };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  audioMock.handlers.clear();
  audioMock.engine.trackId = null;
  audioMock.engine.currentTime = 0;
  audioMock.on.mockImplementation((event: string, handler: Handler) => {
    let set = audioMock.handlers.get(event);
    if (!set) {
      set = new Set();
      audioMock.handlers.set(event, set);
    }
    set.add(handler);
    return () => {
      audioMock.handlers.get(event)?.delete(handler);
    };
  });
  metadataCache.clear();
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue(makeMetadata());
  // Default: no persisted row. Every pre-C17 test therefore keeps the exact
  // deferral behavior it locked (0 fetch before first-audio, 9s fallback).
  vi.mocked(hasCachedRow).mockReset();
  vi.mocked(hasCachedRow).mockResolvedValue(false);
  vi.mocked(buildCoverBlobUrl).mockReturnValue("blob:mock-cover");
  vi.mocked(buildCoverUrl).mockReturnValue("drplay:mock-cover");
});

afterEach(() => {
  cleanup();
  metadataCache.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useTrackMetadata — metadata deferred out of the first-byte window", () => {
  it("(1) does NOT fetch on a committed track; fetches only after first-audio", async () => {
    renderMetadata();
    await flush();
    // The whole pre-audio window (well past a few hundred ms, still under the
    // 9s fallback) must issue ZERO metadata requests.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      emitAudio("first-audio", { trackId: "file-1", attempt: 1 });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledWith(
      "file-1",
      "tok",
      1024,
      "song.mp3",
      expect.any(AbortSignal),
      false,
      "viewport",
    );
  });

  it("(1b) the deferred fetch is filtered by trackId: another track's first-audio does not open the gate", async () => {
    renderMetadata();
    await flush();
    await act(async () => {
      emitAudio("first-audio", { trackId: "other-track", attempt: 1 });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("(2) fallback: no first-audio ever -> the shared 9s timeout still fires the fetch", async () => {
    renderMetadata();
    await flush();
    // Just under the shared fallback: still silent.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_999);
    });
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("(3) supersede: switching fileId before first-audio never fetches the OLD file", async () => {
    const { rerender } = renderMetadata();
    await flush();

    rerender({ fileId: "file-2", size: 2048, originalName: "song2.mp3" });
    await flush();

    await act(async () => {
      emitAudio("first-audio", { trackId: "file-2", attempt: 2 });
      await vi.advanceTimersByTimeAsync(0);
    });

    const fetchedIds = mockedFetch.mock.calls.map((call) => call[0]);
    expect(fetchedIds).not.toContain("file-1");
    expect(fetchedIds).toEqual(["file-2"]);

    // The old track's fallback timer was dropped with its signal: advancing
    // past the window must not resurrect it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mockedFetch.mock.calls.map((call) => call[0])).not.toContain(
      "file-1",
    );
  });

  it("(3b) supersede then original returns: the first track may still fetch when it is current again", async () => {
    const { rerender } = renderMetadata();
    await flush();
    rerender({ fileId: "file-2", size: 2048, originalName: "song2.mp3" });
    await flush();
    // Back to file-1 while its own first-audio has already landed: the gate is
    // satisfied for this track, so the fetch is immediate (no extra wait).
    await act(async () => {
      emitAudio("first-audio", { trackId: "file-1", attempt: 3 });
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ fileId: "file-1", size: 1024, originalName: "song.mp3" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch.mock.calls.map((call) => call[0])).toEqual(["file-1"]);
  });

  it("(4) CACHE HIT: an already-cached entry is served immediately, no first-audio wait", async () => {
    metadataCache.set("file-1", makeMetadata({ title: "Cached Title" }));
    const { onMetadata } = renderMetadata();
    // No timers advanced at all: the cached cover must paint right away.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(onMetadata).toHaveBeenCalledTimes(1);
    expect(audioMock.on).not.toHaveBeenCalled();
  });

  it("(5) unmount while deferred: no fetch, no listeners left behind", async () => {
    const { unmount } = renderMetadata();
    await flush();
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(audioMock.handlers.get("first-audio")?.size ?? 0).toBe(0);
    expect(audioMock.handlers.get("error")?.size ?? 0).toBe(0);
  });

  it("(6) playback error before first-audio drops the pending fetch (no quota burnt on a dead track)", async () => {
    renderMetadata();
    await flush();
    await act(async () => {
      emitAudio("error", {
        message: "boom",
        code: "format_error",
        trackId: "file-1",
      });
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("(7) the deferring consumer never talks to the engine when it is disabled", async () => {
    renderMetadata({ enabled: false });
    await flush();
    expect(audioMock.on).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("(8) engine probe: a consumer mounting AFTER first-audio fetches at once, with no event and no wait", async () => {
    // The event is emitted once per engine load; a consumer mounting later
    // (NowPlaying opened mid-track, retry, streamUrl refresh) would otherwise
    // sit out the whole fallback window. The engine truth is the proof.
    audioMock.engine.trackId = "file-1";
    audioMock.engine.currentTime = 42;
    renderMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    // Nothing was even registered: the probe short-circuited the deferral.
    expect(audioMock.handlers.get("first-audio")?.size ?? 0).toBe(0);
  });

  it("(8b) engine probe is identity-guarded: another track's playhead never opens this track's gate", async () => {
    audioMock.engine.trackId = "a-previous-track";
    audioMock.engine.currentTime = 42;
    renderMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("(8c) engine probe needs a REAL playhead: a same-track load still at 0 stays deferred", async () => {
    audioMock.engine.trackId = "file-1";
    audioMock.engine.currentTime = 0;
    renderMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      emitAudio("first-audio", { trackId: "file-1", attempt: 1 });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  // ---- C17: the defer gate also reads IDB (a mem miss after a restart is not
  // "no metadata" — the parsed row is on disk, so waiting 9s repaints a cover
  // that is already available).
  it("(9) IDB HIT (mem miss): the fetch runs at once — no first-audio wait, no 9s fallback", async () => {
    vi.mocked(hasCachedRow).mockResolvedValue(true);
    renderMetadata();
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    // Same 7-arg call the deferred path makes (B5: viewport by default).
    expect(mockedFetch).toHaveBeenCalledWith(
      "file-1",
      "tok",
      1024,
      "song.mp3",
      expect.any(AbortSignal),
      false,
      "viewport",
    );
    // C17 (revised): the defer is installed SYNCHRONOUSLY — the first-audio
    // window must never be missed — and the IDB HIT then TEARS IT DOWN. The
    // probe shortens the wait; it no longer gates the subscription. So the
    // engine was consulted and released: no listener survives, and a later
    // first-audio / the fallback window must not add a second fetch.
    expect(audioMock.on).toHaveBeenCalled();
    expect(audioMock.handlers.get("first-audio")?.size ?? 0).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("(9b) IDB HIT still respects the consumer's debounce window", async () => {
    vi.mocked(hasCachedRow).mockResolvedValue(true);
    renderMetadata({ debounceMs: TRACK_METADATA_DEBOUNCE_MS });
    await flush();
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRACK_METADATA_DEBOUNCE_MS - 1);
    });
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("(9c) IDB HIT answered AFTER unmount: the late probe neither fetches nor installs a defer", async () => {
    let resolveProbe!: (value: boolean) => void;
    vi.mocked(hasCachedRow).mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      }),
    );
    const { unmount } = renderMetadata();
    await flush();
    // Nothing may start while the probe is still pending.
    expect(mockedFetch).not.toHaveBeenCalled();

    unmount();
    await act(async () => {
      resolveProbe(true);
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mockedFetch).not.toHaveBeenCalled();
    // The late answer did not resurrect engine listeners either (the sync defer
    // installed at mount was torn down by the cleanup).
    expect(audioMock.handlers.get("first-audio")?.size ?? 0).toBe(0);
  });

  // C17 REGRESSION LOCK (S4 follow-up): the defer used to be installed only
  // AFTER the async IDB probe answered. A player surface that mounts while the
  // track is already playing receives `first-audio` immediately — inside that
  // gap the event had no listener, so the fetch silently waited for the 9s
  // fallback (or forever on a stuck track). The defer must be registered in the
  // SAME tick as the effect.
  it("(10) first-audio arriving BEFORE the probe answers still fetches (no dead window)", async () => {
    let resolveProbe!: (value: boolean) => void;
    vi.mocked(hasCachedRow).mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      }),
    );
    renderMetadata();
    await flush();
    expect(mockedFetch).not.toHaveBeenCalled(); // probe still pending
    // The engine proves audio flows one tick after mount — exactly the window
    // the old code lost.
    await act(async () => {
      emitAudio("first-audio", { trackId: "file-1", attempt: 1 });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    // The late answer (no persisted row) must not re-defer the fetch or add a
    // second one.
    await act(async () => {
      resolveProbe(false);
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("(11) a REJECTING probe (DB missing / DB error) keeps the defer: first-audio still fetches", async () => {
    vi.mocked(hasCachedRow).mockRejectedValue(new Error("MissingAPIError"));
    renderMetadata();
    await flush();
    // The rejection is not a reason to lose the fetch: the defer is already in
    // place, so nothing has fired yet.
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      emitAudio("first-audio", { trackId: "file-1", attempt: 1 });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});
