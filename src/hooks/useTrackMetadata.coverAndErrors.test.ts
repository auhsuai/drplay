// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefObject } from "react";
import { useTrackMetadata } from "./useTrackMetadata";
import type { CachedMetadata } from "../utils/metadata";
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
  it("clears the img src on unmount when the <img> was already mounted", async () => {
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

  it("clears the img src when the <img> mounted AFTER the effect ran (ref read at cleanup)", async () => {
    // Real card lifecycle: the effect runs before the cover node exists (a
    // consumer only renders its <img> once a URL is available), so a ref read
    // at setup is null. The cleanup must read imgRef.current instead.
    mockedFetch.mockResolvedValue(
      makeMetadata({ pictureData: new Uint8Array([1]) }),
    );
    const imgRef: RefObject<HTMLImageElement | null> = { current: null };
    const { result, unmount } = renderTrackMetadata({ imgRef });
    await waitFor(() => {
      expect(result.current.coverUrl).toBe("blob:mock-cover");
    });

    const img = document.createElement("img");
    img.src = result.current.coverUrl ?? "";
    document.body.appendChild(img);
    imgRef.current = img;
    expect(img.getAttribute("src")).toBe("blob:mock-cover");

    unmount();
    expect(img.getAttribute("src")).toBe("");
    img.remove();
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
