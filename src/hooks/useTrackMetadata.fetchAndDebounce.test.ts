// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTrackMetadata, TRACK_METADATA_DEBOUNCE_MS } from "./useTrackMetadata";
import { hasCachedRow } from "../utils/metadata/cache";
import { mockedFetch, mockedBuildCover, mockedRevokeBlob, makeMetadata, flushMicrotasks, renderTrackMetadata } from "./useTrackMetadata.testUtils";

vi.mock("../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
}));

// C17: the defer gate probes IDB via hasCachedRow. These consumers do not use
// deferUntilPlayback, so the probe is never reached — but the partial mock
// keeps the suite off Dexie entirely (an accidental probe would otherwise run a
// real IndexedDB query in jsdom instead of failing loudly here).
const { hasCachedRowMock } = vi.hoisted(() => ({ hasCachedRowMock: vi.fn() }));

vi.mock("../utils/metadata/cache", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/metadata/cache")>();
  return { ...actual, hasCachedRow: hasCachedRowMock };
});

vi.mock("../utils/coverStore", () => ({
  buildCoverBlobUrl: vi.fn(),
  revokeCoverBlobUrl: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue(makeMetadata());
  mockedBuildCover.mockReset();
  mockedBuildCover.mockReturnValue("blob:mock-cover");
  mockedRevokeBlob.mockReset();
  // Default: no persisted row (see the partial mock above).
  vi.mocked(hasCachedRow).mockReset();
  vi.mocked(hasCachedRow).mockResolvedValue(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useTrackMetadata fetch lifecycle", () => {
  it("(TASK-3 opt-in) the flag defaults to false: a non-player consumer fetches on mount exactly as before", async () => {
    // Guards the scope decision: card grids/rails are not on the playback path
    // and must not wait on the engine. The player surfaces pass true explicitly
    // (TrackInfo / useNowPlayingMetadata), covered by their own suites.
    renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
  });

  it("fetches with id/token/size/name + AbortSignal + viewport priority by default", async () => {
    const { onMetadata } = renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(mockedFetch).toHaveBeenCalledWith(
      "file-1",
      "tok",
      1024,
      "song.mp3",
      expect.any(AbortSignal),
      false,
      "viewport",
    );
    expect(onMetadata).toHaveBeenCalledTimes(1);
    expect(onMetadata.mock.calls[0]?.[0]).toMatchObject({
      title: "Real Title",
    });
  });

  it("forwards an explicit playback priority to the metadata layer (B5)", async () => {
    renderTrackMetadata({ priority: "playback" });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(mockedFetch).toHaveBeenCalledWith(
      "file-1",
      "tok",
      1024,
      "song.mp3",
      expect.any(AbortSignal),
      false,
      "playback",
    );
  });

  it("passes undefined token through when token is null (NowPlaying fetch-without-token path)", async () => {
    renderTrackMetadata({ token: null });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(mockedFetch).toHaveBeenCalledWith(
      "file-1",
      undefined,
      1024,
      "song.mp3",
      expect.any(AbortSignal),
      false,
      "viewport",
    );
  });

  it("guards on enabled=false: no fetch, no callbacks", async () => {
    const { onMetadata, onError } = renderTrackMetadata({ enabled: false });
    await flushMicrotasks();
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(onMetadata).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("re-fetches when refreshKey changes (consumer extra dep)", async () => {
    const { result, rerender } = renderHook(
      ({ refreshKey }: { refreshKey: number }) =>
        useTrackMetadata({
          fileId: "file-1",
          token: "tok",
          refreshKey,
          onMetadata: vi.fn(),
          onError: vi.fn(),
        }),
      { initialProps: { refreshKey: 1 } },
    );
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    rerender({ refreshKey: 2 });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    expect(result.current.coverUrl).toBeNull();
  });
});

describe("useTrackMetadata debounce", () => {
  it("debounces: no fetch before the window elapses, exactly one after", async () => {
    vi.useFakeTimers();
    renderTrackMetadata({ debounceMs: TRACK_METADATA_DEBOUNCE_MS });
    await flushMicrotasks();
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(TRACK_METADATA_DEBOUNCE_MS - 1);
      await Promise.resolve();
    });
    expect(mockedFetch).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});
