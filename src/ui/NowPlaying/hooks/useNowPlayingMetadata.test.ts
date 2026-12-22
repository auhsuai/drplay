// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { MockInstance } from "vitest";
import type { Track } from "../../../types";
import type { CachedMetadata } from "../../../utils/metadata";
import { getTrackMetadata } from "../../../utils/metadata";
import { getPalette } from "../../../utils/color";
import { captureError } from "../../../utils/errorLog";
import { useNowPlayingMetadata } from "./useNowPlayingMetadata";

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
}));

vi.mock("../../../utils/color", () => ({
  getPalette: vi.fn(),
}));

const { rehydrateFullPictureMock } = vi.hoisted(() => ({
  rehydrateFullPictureMock: vi.fn(),
}));

vi.mock("../../../utils/metadata/cache", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/metadata/cache")>();
  return {
    ...actual,
    rehydrateFullPictureFromIdb: rehydrateFullPictureMock,
  };
});

vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

// TASK-3: the shared metadata hook now waits for the engine's proof that audio
// flows before it spends a ~1.5MB Drive head read (that read used to race
// mpv's own first stream request). This suite is about the cover/palette
// pipeline, not about the gate, so it plays the engine's part: a fake with the
// two probes the gate reads plus the `first-audio` event the defer listens to.
// `emitFirstAudio` is the engine proving itself for that track.
const audioMock = vi.hoisted(() => {
  const handlers = new Map<string, Set<(payload?: unknown) => void>>();
  const engine = { trackId: null as string | null, currentTime: 0 };
  return {
    handlers,
    engine,
    on: vi.fn((event: string, handler: (payload?: unknown) => void) => {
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
    reset: () => {
      handlers.clear();
      engine.trackId = null;
      engine.currentTime = 0;
    },
  };
});

vi.mock("../../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

const mockedGetTrackMetadata = vi.mocked(getTrackMetadata);
const mockedGetPalette = vi.mocked(getPalette);
const mockedCaptureError = vi.mocked(captureError);

/** Engine proof for `trackId`: the one `first-audio` a real load emits. */
function emitFirstAudio(trackId: string): void {
  audioMock.engine.trackId = trackId;
  audioMock.engine.currentTime = 1;
  for (const handler of [...(audioMock.handlers.get("first-audio") ?? [])]) {
    handler({ trackId, attempt: 1 });
  }
}

/** renderHook + the engine's first-audio, i.e. a player that is really playing. */
function renderNowPlaying(
  track: Track = makeTrack(),
  token: string | null = "token",
) {
  const rendered = renderHook(() => useNowPlayingMetadata(track, token));
  emitFirstAudio(track.id);
  return rendered;
}

const BLOB_URL = "blob:mock-nowplaying-cover";

// jsdom does NOT implement URL.createObjectURL / revokeObjectURL (both are
// undefined at runtime) — install observable spies once so the hook's blob URL
// lifecycle can be asserted.
beforeAll(() => {
  if (typeof URL.createObjectURL !== "function") {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  }
  if (typeof URL.revokeObjectURL !== "function") {
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  }
});

let createObjectURLSpy: MockInstance<(obj: Blob | MediaSource) => string>;
let revokeObjectURLSpy: MockInstance<(url: string) => void>;

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "file-123",
    title: "Test Song",
    artist: "Test Artist",
    streamUrl: "https://example.com/test-song",
    originalName: "test-song.mp3",
    ...overrides,
  };
}

function metadataWithPicture(): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    pictureDataFull: null,
    pictureFormat: "image/png",
    v: 10,
  };
}

function metadataWithFullPicture(): CachedMetadata {
  return {
    ...metadataWithPicture(),
    pictureDataFull: new Uint8Array([9, 9, 9, 9, 9, 9]),
    pictureFullFormat: "image/webp",
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  audioMock.reset();
  audioMock.on.mockImplementation(
    (event: string, handler: (payload?: unknown) => void) => {
      let set = audioMock.handlers.get(event);
      if (!set) {
        set = new Set();
        audioMock.handlers.set(event, set);
      }
      set.add(handler);
      return () => {
        audioMock.handlers.get(event)?.delete(handler);
      };
    },
  );
  // Reset once-implementations too: a mockResolvedValueOnce left unconsumed
  // by one test would leak into the next (clearAllMocks keeps them).
  mockedGetTrackMetadata.mockReset();
  mockedGetPalette.mockReset();
  rehydrateFullPictureMock.mockReset();
  rehydrateFullPictureMock.mockResolvedValue(null);
  createObjectURLSpy = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue(BLOB_URL);
  revokeObjectURLSpy = vi
    .spyOn(URL, "revokeObjectURL")
    .mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useNowPlayingMetadata blob cover URL (picture bytes, no drplay://)", () => {
  it("builds the cover from the full picture bytes + full format and passes the blob URL to getPalette", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockResolvedValue(["rgba(0, 0, 0, 0.8)"]);

    const { result } = renderNowPlaying();
    await flushMicrotasks();

    expect(result.current.coverUrl).toBe(BLOB_URL);
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg.size).toBe(6);
    expect(blobArg.type).toBe("image/webp");
    expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    expect(mockedGetPalette).toHaveBeenCalledTimes(1);
    expect(mockedGetPalette).toHaveBeenCalledWith(BLOB_URL, "dark");
  });

  it("thumb-only result triggers one forced refetch then falls back to the thumb bytes", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithPicture());
    mockedGetPalette.mockResolvedValue(["rgba(0, 0, 0, 0.8)"]);

    const { result } = renderNowPlaying();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe(BLOB_URL);
    });

    expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(2);
    expect(mockedGetTrackMetadata.mock.calls[0]?.[5]).toBe(false);
    expect(mockedGetTrackMetadata.mock.calls[1]?.[5]).toBe(true);
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg.size).toBe(4);
    expect(blobArg.type).toBe("image/png");
    expect(mockedGetPalette).toHaveBeenCalledTimes(1);
    expect(mockedGetPalette).toHaveBeenCalledWith(BLOB_URL, "dark");
  });

  it("keeps coverUrl null and skips the palette when there is no picture at all", async () => {
    mockedGetTrackMetadata.mockResolvedValue({
      ...metadataWithPicture(),
      pictureData: null,
      pictureDataFull: null,
    });

    const { result } = renderNowPlaying();
    await flushMicrotasks();

    expect(result.current.coverUrl).toBeNull();
    expect(mockedGetPalette).not.toHaveBeenCalled();
  });

  it("creates exactly one blob URL from the picture bytes and revokes it on unmount", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockResolvedValue(["rgba(0, 0, 0, 0.8)"]);

    const { result, unmount } = renderNowPlaying();
    await flushMicrotasks();

    expect(result.current.coverUrl).toBe(BLOB_URL);
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    // Still displayed -> nothing revoked yet.
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();

    unmount();

    // New contract (B05-2): the hook revokes the blob URL it created once the
    // cover is no longer displayed (unmount/cleanup).
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith(BLOB_URL);
  });

  it("resets the palette when the blob palette decode fails (one attempt only)", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockRejectedValue(new Error("Image load error"));

    const { result } = renderNowPlaying();
    await flushMicrotasks();

    // The blob URL stays set (the bytes are still the best cover we have) but
    // the color treatment is dropped.
    expect(result.current.coverUrl).toBe(BLOB_URL);
    expect(mockedGetPalette).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    expect(result.current.bgColor).toBe("");
    expect(result.current.bgPalette).toEqual([]);
  });

  it("does not create a blob URL when there are no picture bytes (icon path)", async () => {
    mockedGetTrackMetadata.mockResolvedValue({
      ...metadataWithPicture(),
      pictureData: null,
      pictureDataFull: null,
    });
    mockedGetPalette.mockRejectedValue(new Error("Image load error"));

    const { result } = renderNowPlaying();
    await flushMicrotasks();

    expect(createObjectURLSpy).not.toHaveBeenCalled();
    expect(result.current.coverUrl).toBeNull();
    expect(mockedGetPalette).not.toHaveBeenCalled();
  });

  it("logs a warn via captureError with the module source when palette decoding fails", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockRejectedValue(new Error("decode failed"));

    const { result } = renderNowPlaying();
    await flushMicrotasks();

    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "useNowPlayingMetadata",
        message: expect.stringContaining("palette-failed") as unknown as string,
      }),
    );
    // A failed palette must not leave the previous track's colors behind.
    expect(result.current.bgColor).toBe("");
    expect(result.current.bgPalette).toEqual([]);
  });

  it("does not log via captureError when metadata rejects with AbortError (cleanup abort is not an error)", async () => {
    mockedGetTrackMetadata.mockRejectedValue(
      new DOMException("Aborted", "AbortError"),
    );

    renderNowPlaying();
    await flushMicrotasks();

    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});

describe("useNowPlayingMetadata — metadata deferred (TASK-3)", () => {
  it("does not fetch on commit; fetches once after first-audio", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockResolvedValue(["rgba(0, 0, 0, 0.8)"]);

    const { result } = renderHook(() =>
      useNowPlayingMetadata(makeTrack(), "token"),
    );
    await flushMicrotasks();
    // Nothing requested while the engine has produced no audio.
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();

    emitFirstAudio("file-123");
    await flushMicrotasks();

    expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    expect(mockedGetTrackMetadata).toHaveBeenCalledWith(
      "file-123",
      "token",
      undefined,
      "test-song.mp3",
      expect.any(AbortSignal),
      false,
      // B5: NowPlaying is a player surface.
      "playback",
    );
    expect(result.current.coverUrl).toBe(BLOB_URL);
  });

  it("opening NowPlaying mid-track paints at once from the engine probe (no event replay needed)", async () => {
    // `first-audio` is emitted once per engine load: the view opening after it
    // must not wait out the 9s fallback. The engine truth is the proof.
    audioMock.engine.trackId = "file-123";
    audioMock.engine.currentTime = 42;
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockResolvedValue(["rgba(0, 0, 0, 0.8)"]);

    const { result } = renderHook(() =>
      useNowPlayingMetadata(makeTrack(), "token"),
    );
    await flushMicrotasks();

    expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    expect(result.current.coverUrl).toBe(BLOB_URL);
  });

  it("track switch before first-audio: the old track's metadata is never fetched", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockResolvedValue(["rgba(0, 0, 0, 0.8)"]);

    const { rerender } = renderHook(
      ({ track }: { track: Track }) => useNowPlayingMetadata(track, "token"),
      { initialProps: { track: makeTrack() } },
    );
    await flushMicrotasks();
    rerender({ track: makeTrack({ id: "file-999", title: "Second" }) });
    await flushMicrotasks();

    emitFirstAudio("file-999");
    await flushMicrotasks();

    expect(mockedGetTrackMetadata.mock.calls.map((call) => call[0])).toEqual([
      "file-999",
    ]);
  });

  it("unmount before first-audio: no fetch at all", async () => {
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    const { unmount } = renderHook(() =>
      useNowPlayingMetadata(makeTrack(), "token"),
    );
    await flushMicrotasks();
    unmount();
    await flushMicrotasks();
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
    expect(audioMock.handlers.get("first-audio")?.size ?? 0).toBe(0);
  });
});

describe("useNowPlayingMetadata theme-aware palette", () => {
  const DARK_COLORS = ["rgba(0, 0, 0, 0.8)"];
  const LIGHT_COLORS = ["rgba(0, 0, 0, 0.15)"];

  function paletteByMode(_url: string, mode?: string): Promise<string[]> {
    return Promise.resolve(mode === "light" ? LIGHT_COLORS : DARK_COLORS);
  }

  // Tests unmount their hook before this reset so no observer reacts to it.
  afterEach(() => {
    document.documentElement.className = "";
  });

  it("requests the light palette when <html> has class 'light'", async () => {
    document.documentElement.className = "light";
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockImplementation(paletteByMode);

    const { result, unmount } = renderNowPlaying();
    await flushMicrotasks();

    expect(mockedGetPalette).toHaveBeenCalledWith(BLOB_URL, "light");
    expect(result.current.bgPalette).toEqual(LIGHT_COLORS);
    expect(result.current.bgColor).toBe(LIGHT_COLORS[0]);
    unmount();
  });

  it("treats a missing theme class as dark (back-compat with the old behavior)", async () => {
    document.documentElement.className = "";
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockImplementation(paletteByMode);

    const { result, unmount } = renderNowPlaying();
    await flushMicrotasks();

    expect(mockedGetPalette).toHaveBeenCalledWith(BLOB_URL, "dark");
    expect(result.current.bgPalette).toEqual(DARK_COLORS);
    unmount();
  });

  it("recomputes the palette for the new mode when the theme class toggles while a cover is loaded", async () => {
    document.documentElement.className = "dark";
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockImplementation(paletteByMode);

    const { result, unmount } = renderNowPlaying();
    await flushMicrotasks();
    expect(result.current.bgPalette).toEqual(DARK_COLORS);

    await act(async () => {
      document.documentElement.className = "light";
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(mockedGetPalette).toHaveBeenCalledWith(BLOB_URL, "light");
    expect(result.current.bgPalette).toEqual(LIGHT_COLORS);
    // Same track throughout: the theme change must not refetch metadata.
    expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("stops recomputing the palette after unmount (observer disconnected)", async () => {
    // Unique cover URL: hooks left mounted by earlier tests still resolve
    // immediately, so only this track's palette calls are countable.
    const unique = "blob:observer-cleanup-cover";
    createObjectURLSpy.mockReturnValue(unique);
    document.documentElement.className = "dark";
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    mockedGetPalette.mockImplementation(paletteByMode);
    const callsForCover = () =>
      mockedGetPalette.mock.calls.filter(([url]) => url === unique).length;

    const { unmount } = renderNowPlaying();
    await flushMicrotasks();
    expect(callsForCover()).toBe(1);

    await act(async () => {
      document.documentElement.className = "light";
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(callsForCover()).toBe(2);

    unmount();
    await act(async () => {
      document.documentElement.className = "dark";
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(callsForCover()).toBe(2);
  });

  it("drops a stale palette response when the theme toggles again mid-flight", async () => {
    const unique = "blob:stale-race-cover";
    const resolvers: Array<(colors: string[]) => void> = [];
    createObjectURLSpy.mockReturnValue(unique);
    document.documentElement.className = "dark";
    mockedGetTrackMetadata.mockResolvedValue(metadataWithFullPicture());
    // Only this track's requests are deferred so their resolve order is
    // controlled; other mounted hooks from earlier tests resolve immediately.
    mockedGetPalette.mockImplementation((url) =>
      url === unique
        ? new Promise<string[]>((resolve) => resolvers.push(resolve))
        : Promise.resolve(DARK_COLORS),
    );

    const { result, unmount } = renderNowPlaying();
    await flushMicrotasks();
    expect(resolvers.length).toBe(1);
    resolvers[0]?.(DARK_COLORS);
    await flushMicrotasks();
    expect(result.current.bgPalette).toEqual(DARK_COLORS);

    await act(async () => {
      document.documentElement.className = "light";
      await Promise.resolve();
    });
    await act(async () => {
      document.documentElement.className = "dark";
      await Promise.resolve();
    });
    await flushMicrotasks();
    // Initial load + one reload per toggle.
    expect(resolvers.length).toBe(3);

    // Newest (dark) resolves first, stale (light) last: light must be dropped.
    resolvers[2]?.(DARK_COLORS);
    await flushMicrotasks();
    resolvers[1]?.(LIGHT_COLORS);
    await flushMicrotasks();

    expect(result.current.bgPalette).toEqual(DARK_COLORS);
    unmount();
  });
});

describe("useNowPlayingMetadata Telegram metadata guard", () => {
  it("never calls Drive metadata for a Telegram track even with a token", async () => {
    mockedGetTrackMetadata.mockClear();
    renderNowPlaying(
      makeTrack({ id: "-1001:7", source: "telegram", streamUrl: "" }),
      "token",
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
  });
});
