// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefObject } from "react";
import {
  useTrackMetadata,
  TRACK_METADATA_DEBOUNCE_MS,
  METADATA_AUTO_RETRY_DELAY_MS,
  METADATA_MAX_AUTO_RETRIES,
} from "./useTrackMetadata";
import type { TrackMetadataOptions } from "./useTrackMetadata";
import { getTrackMetadata } from "../utils/metadata";
import {
  buildCoverBlobUrl,
  buildCoverUrl,
  revokeCoverBlobUrl,
} from "../utils/coverStore";
import type { CachedMetadata } from "../utils/metadata";
import { hasCachedRow } from "../utils/metadata/cache";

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
  buildCoverUrl: vi.fn(),
  revokeCoverBlobUrl: vi.fn(),
}));

const mockedFetch = vi.mocked(getTrackMetadata);
const mockedBuildCover = vi.mocked(buildCoverBlobUrl);
const mockedBuildCoverUrl = vi.mocked(buildCoverUrl);
const mockedRevokeBlob = vi.mocked(revokeCoverBlobUrl);

function makeMetadata(overrides: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    // exactOptionalPropertyTypes forbids an explicit undefined for the
    // optional pictureFormat — only add it when an override provides it.
    ...(overrides.pictureFormat !== undefined
      ? { pictureFormat: overrides.pictureFormat }
      : {}),
    ...overrides,
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderTrackMetadata(options: Partial<TrackMetadataOptions> = {}) {
  // Stable callback identities across re-renders: inline vi.fn()s would change
  // identity on every render and retrigger the effect (they are in the deps).
  const onMetadata = vi.fn();
  const onError = vi.fn();
  const renderResult = renderHook(() =>
    useTrackMetadata({
      fileId: "file-1",
      token: "tok",
      size: 1024,
      originalName: "song.mp3",
      onMetadata,
      onError,
      ...options,
    }),
  );
  return { ...renderResult, onMetadata, onError };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue(makeMetadata());
  mockedBuildCover.mockReset();
  mockedBuildCover.mockReturnValue("blob:mock-cover");
  mockedBuildCoverUrl.mockReset();
  mockedBuildCoverUrl.mockReturnValue("drplay:mock-cover-url");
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

describe("useTrackMetadata cover blob URL", () => {
  it("builds the cover from pictureDataFull (full preferred) and sets coverUrl", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({
        pictureData: new Uint8Array([1]),
        pictureDataFull: new Uint8Array([1, 2, 3]),
        pictureFormat: "image/jpeg",
      }),
    );
    const { result, onMetadata } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });
    expect(mockedBuildCover).toHaveBeenCalledWith(
      new Uint8Array([1, 2, 3]),
      "image/jpeg",
    );
    expect(onMetadata.mock.calls[0]?.[1]).toBe("blob:mock-cover");
  });

  it("falls back to thumb bytes when pictureDataFull is null", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({
        pictureData: new Uint8Array([9]),
        pictureFormat: "image/png",
      }),
    );
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });
    expect(mockedBuildCover).toHaveBeenCalledWith(
      new Uint8Array([9]),
      "image/png",
    );
  });

  it("uses pictureFullFormat for the full bytes when it differs from the thumb format", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({
        pictureData: new Uint8Array([1]),
        pictureDataFull: new Uint8Array([1, 2, 3]),
        pictureFormat: "image/jpeg",
        pictureFullFormat: "image/png",
      }),
    );
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });
    // The full bytes are PNG here while the persisted thumb is JPEG — the
    // blob MIME must follow the bytes actually rendered, not the thumb.
    expect(mockedBuildCover).toHaveBeenCalledWith(
      new Uint8Array([1, 2, 3]),
      "image/png",
    );
  });

  it("keeps coverUrl null when there are no picture bytes (icon path)", async () => {
    const { result, onMetadata } = renderTrackMetadata();
    await waitFor(() => {
      expect(onMetadata).toHaveBeenCalledTimes(1);
    });
    expect(result.current.coverUrl).toBeNull();
    expect(mockedBuildCover).not.toHaveBeenCalled();
    expect(onMetadata.mock.calls[0]?.[1]).toBeNull();
  });

  it("exposes setCoverUrl so callers can clear the cover on img error", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({ pictureData: new Uint8Array([1]) }),
    );
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });
    act(() => {
      result.current.setCoverUrl(null);
    });
    expect(result.current.coverUrl).toBeNull();
  });

  it("revokes the hook-created blob URL on unmount (caller-owned revocation)", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({ pictureData: new Uint8Array([1]) }),
    );
    const { result, unmount } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });
    // Still displayed -> nothing revoked yet.
    expect(mockedRevokeBlob).not.toHaveBeenCalled();

    unmount();

    expect(mockedRevokeBlob).toHaveBeenCalledTimes(1);
    expect(mockedRevokeBlob).toHaveBeenCalledWith("blob:mock-cover");
  });

  it("revokes the previous blob URL when a refetch replaces it (after the state swap)", async () => {
    mockedBuildCover
      .mockReturnValueOnce("blob:cover-1")
      .mockReturnValueOnce("blob:cover-2");
    mockedFetch.mockResolvedValue(
      makeMetadata({ pictureData: new Uint8Array([1]) }),
    );
    const onMetadata = vi.fn();
    const onError = vi.fn();
    const { result, rerender } = renderHook(
      ({ refreshKey }: { refreshKey: number }) =>
        useTrackMetadata({
          fileId: "file-1",
          token: "tok",
          refreshKey,
          onMetadata,
          onError,
        }),
      { initialProps: { refreshKey: 1 } },
    );
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:cover-1");
    });

    rerender({ refreshKey: 2 });
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:cover-2");
    });

    expect(mockedRevokeBlob).toHaveBeenCalledTimes(1);
    expect(mockedRevokeBlob).toHaveBeenCalledWith("blob:cover-1");
  });

  it("revokes the hook-created URL when the consumer clears the cover (setCoverUrl(null))", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({ pictureData: new Uint8Array([1]) }),
    );
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });

    act(() => {
      result.current.setCoverUrl(null);
    });

    expect(result.current.coverUrl).toBeNull();
    expect(mockedRevokeBlob).toHaveBeenCalledTimes(1);
    expect(mockedRevokeBlob).toHaveBeenCalledWith("blob:mock-cover");
  });

  it("never revokes the drplay:// disk URL (not hook-created)", async () => {
    mockedFetch.mockResolvedValue(makeMetadata({ coverOnDisk: true }));
    const { result, unmount } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("drplay:mock-cover-url");
    });

    unmount();

    expect(mockedRevokeBlob).not.toHaveBeenCalled();
  });
});

describe("useTrackMetadata coverOnDisk (drplay:// disk covers)", () => {
  it("renders the drplay:// GET URL (thumb=true) for a disk entry with no full picture", async () => {
    mockedFetch.mockResolvedValue(makeMetadata({ coverOnDisk: true }));
    const { result, onMetadata } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("drplay:mock-cover-url");
    });
    expect(mockedBuildCoverUrl).toHaveBeenCalledWith("file-1", true);
    expect(onMetadata.mock.calls[0]?.[1]).toBe("drplay:mock-cover-url");
  });

  it("renders the drplay:// GET URL (thumb=false) when a full picture is present", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({
        coverOnDisk: true,
        pictureDataFull: new Uint8Array([1, 2, 3]),
      }),
    );
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("drplay:mock-cover-url");
    });
    expect(mockedBuildCoverUrl).toHaveBeenCalledWith("file-1", false);
  });

  it("keeps the blob path when coverOnDisk is false/undefined", async () => {
    mockedFetch.mockResolvedValue(
      makeMetadata({ pictureData: new Uint8Array([9]) }),
    );
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });
    expect(mockedBuildCoverUrl).not.toHaveBeenCalled();
    expect(mockedBuildCover).toHaveBeenCalledWith(
      new Uint8Array([9]),
      undefined,
    );
  });
});

describe("useTrackMetadata abort / error handling", () => {
  it("skips onMetadata when the fetch resolves after unmount (cleanup abort)", async () => {
    let resolveFetch!: (value: CachedMetadata) => void;
    mockedFetch.mockReturnValue(
      new Promise<CachedMetadata>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    const { unmount, onMetadata, onError } = renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    unmount();
    await act(async () => {
      resolveFetch(makeMetadata());
      await Promise.resolve();
    });
    expect(onMetadata).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("skips onError when the fetch rejects after unmount (deliberate cleanup abort)", async () => {
    let rejectFetch!: (reason: unknown) => void;
    mockedFetch.mockReturnValue(
      new Promise<CachedMetadata>((_, reject) => {
        rejectFetch = reject;
      }),
    );
    const { unmount, onError, result } = renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    unmount();
    await act(async () => {
      rejectFetch(new Error("aborted"));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(result.current.coverUrl).toBeNull();
  });

  it("skips onError when the fetch rejects with DOMException AbortError while mounted", async () => {
    mockedFetch.mockRejectedValue(new DOMException("Aborted", "AbortError"));
    const { onError } = renderTrackMetadata();
    await flushMicrotasks();
    expect(onError).not.toHaveBeenCalled();
  });

  it("skips onError when the fetch rejects with a duck-typed { name: 'AbortError' } object while mounted", async () => {
    mockedFetch.mockRejectedValue({ name: "AbortError" });
    const { onError } = renderTrackMetadata();
    await flushMicrotasks();
    expect(onError).not.toHaveBeenCalled();
  });

  it("calls onError with the failure when the fetch rejects while mounted", async () => {
    mockedFetch.mockRejectedValue(new Error("boom"));
    const { onError, result } = renderTrackMetadata();
    await waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "boom" }),
    );
    expect(result.current.coverUrl).toBeNull();
  });

  it("passes a signal to onMetadata that reads aborted after unmount (palette guard support)", async () => {
    const { unmount, onMetadata } = renderTrackMetadata();
    await waitFor(() => {
      expect(onMetadata).toHaveBeenCalledTimes(1);
    });
    const signal = onMetadata.mock.calls[0]?.[2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });
});

describe("useTrackMetadata img cleanup", () => {
  it("clears the captured img src on unmount (ref captured at setup)", async () => {
    const img = document.createElement("img");
    const imgRef: RefObject<HTMLImageElement | null> = { current: img };
    const { unmount } = renderTrackMetadata({ imgRef });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    unmount();
    // jsdom resolves the empty src property to the document base URL — the
    // attribute keeps the raw value the cleanup assigned.
    expect(img.getAttribute("src")).toBe("");
  });

  it("runs onCleanup on every cleanup (consumer state the hook cannot reach)", async () => {
    const onCleanup = vi.fn();
    const { unmount } = renderTrackMetadata({ onCleanup });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    unmount();
    expect(onCleanup).toHaveBeenCalledTimes(1);
  });
});

// ---- Phase A6: retry lifecycle (no remount) --------------------------------
describe("useTrackMetadata retry / provisional outcomes", () => {
  it("exposes retry() which re-runs the fetch exactly once for this mount", async () => {
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    // No polling loop: nothing else fires without another retry().
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  it("retry() ALWAYS forces the network: the next fetch passes forceNetwork=true (A3)", async () => {
    const { result } = renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    // The mount read honours mem/IDB/cooldown exactly as before.
    expect(mockedFetch.mock.calls[0]?.[5]).toBe(false);
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    // 7 args: id, token, size, name, signal, forceNetwork=true, priority.
    expect(mockedFetch.mock.calls[1]).toHaveLength(7);
    expect(mockedFetch.mock.calls[1]?.slice(5)).toEqual([true, "viewport"]);
  });

  it("the force flag is consumed by exactly ONE run (a later refreshKey re-run is a normal read)", async () => {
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
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    expect(mockedFetch.mock.calls[1]?.[5]).toBe(true);
    rerender({ refreshKey: 2 });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(3);
    });
    // A3: only the retry run forces — a card cannot be made to hammer Drive.
    expect(mockedFetch.mock.calls[2]?.[5]).toBe(false);
  });

  it("auto-retries a TRANSIENT provisional outcome after the cooldown, without a remount", async () => {
    vi.useFakeTimers();
    mockedFetch
      .mockResolvedValueOnce(
        makeMetadata({
          v: 9,
          outcome: "transient_failure",
          provisional: true,
        }),
      )
      .mockResolvedValue(makeMetadata());
    const { onMetadata } = renderTrackMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(onMetadata.mock.calls[0]?.[0]).toMatchObject({
      outcome: "transient_failure",
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(METADATA_AUTO_RETRY_DELAY_MS + 1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(onMetadata.mock.calls[1]?.[0]).toMatchObject({ v: 8 });
  });

  it("an AUTO-retry (transient) does NOT force the network — cooldown/cache stay authoritative", async () => {
    vi.useFakeTimers();
    mockedFetch
      .mockResolvedValueOnce(
        makeMetadata({
          v: 9,
          outcome: "transient_failure",
          provisional: true,
        }),
      )
      .mockResolvedValue(makeMetadata());
    renderTrackMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(METADATA_AUTO_RETRY_DELAY_MS + 1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    // A3: the automatic path must respect mem/IDB/cooldown like any re-mount;
    // only the explicit retry() bypasses them.
    expect(mockedFetch.mock.calls[1]?.[5]).toBe(false);
  });

  it("never auto-retries a FINAL outcome (unsupported / no_metadata)", async () => {
    vi.useFakeTimers();
    mockedFetch.mockResolvedValue(
      makeMetadata({ v: 9, outcome: "unsupported", provisional: false }),
    );
    renderTrackMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(METADATA_AUTO_RETRY_DELAY_MS * 4);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("caps automatic retries so a broken Drive cannot loop", async () => {
    vi.useFakeTimers();
    mockedFetch.mockResolvedValue(
      makeMetadata({ v: 9, outcome: "transient_failure", provisional: true }),
    );
    renderTrackMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // Walk well past the budget: only METADATA_MAX_AUTO_RETRIES extra calls.
    for (let i = 0; i < METADATA_MAX_AUTO_RETRIES + 3; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(METADATA_AUTO_RETRY_DELAY_MS + 1);
      });
    }
    expect(mockedFetch).toHaveBeenCalledTimes(1 + METADATA_MAX_AUTO_RETRIES);
  });

  it("a pending auto-retry is cancelled on unmount (no fetch after cleanup)", async () => {
    vi.useFakeTimers();
    mockedFetch.mockResolvedValue(
      makeMetadata({ v: 9, outcome: "transient_failure", provisional: true }),
    );
    const { unmount } = renderTrackMetadata();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(METADATA_AUTO_RETRY_DELAY_MS * 3);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});

// ---- C18: the settings toggle follows a CROSS-WINDOW change ----------------
describe("useTrackMetadata cross-window settings toggle", () => {
  const SETTINGS_KEY = "drplay_metadata_fetch_enabled";

  it("re-runs the fetch when another window flips the toggle (no forced network)", async () => {
    renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: SETTINGS_KEY, newValue: "false" }),
      );
    });
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    // A NORMAL lifecycle pass: the metadata layer decides on its own with the
    // fresh value (OFF -> "disabled" placeholder, ON -> real fetch).
    expect(mockedFetch.mock.calls[1]?.[5]).toBe(false);
  });

  it("ignores storage events for unrelated keys", async () => {
    renderTrackMetadata();
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "drplay_language", newValue: "en" }),
      );
    });
    await flushMicrotasks();
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});
