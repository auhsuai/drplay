// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTrackMetadata, METADATA_AUTO_RETRY_DELAY_MS, METADATA_MAX_AUTO_RETRIES } from "./useTrackMetadata";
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
