import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  driveFetch,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
import { makeResponse } from "./driveApi.testUtils";


// Mock the auth-bound transport so we can simulate Drive API responses and
// exercise driveFetch's retry/backoff path without real network calls.
vi.mock("./apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock("./errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./errorLog")>()),
  captureError: vi.fn(),
}));

const mockedFetch = vi.mocked(fetchWithAuth);

describe("driveFetch caller abort (Bug 1b)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("does NOT retry when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    mockedFetch.mockRejectedValue(new DOMException("aborted", "AbortError"));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files", {
      signal: controller.signal,
    });
    const assertion = expect(p).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(200_000);

    await assertion;
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("aborts the retry chain immediately when the caller aborts mid-retry", async () => {
    const controller = new AbortController();
    mockedFetch
      .mockRejectedValueOnce(new Error("network down"))
      .mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(new DOMException("aborted", "AbortError"));
      })
      .mockRejectedValue(new DOMException("aborted", "AbortError"));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files", {
      signal: controller.signal,
    });
    const assertion = expect(p).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(200_000);

    await assertion;
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  // Mirror of driveRangeTokenizer's "caller abort during 429 backoff exits
  // immediately" regression: a retryable-status response (429/5xx + Retry-After)
  // that resolves AFTER the caller cancelled must not park the loop in the
  // full backoff sleep (up to MAX_DELAY_MS = 32s) just to fire one doomed
  // attempt afterwards.
  it("caller abort when a retryable-status response resolves exits immediately instead of sleeping", async () => {
    const controller = new AbortController();
    const retryAfterResponse = {
      status: 500,
      ok: false,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "retry-after" ? "32" : null,
      },
      json: () => ({}),
    } as unknown as Response;
    mockedFetch.mockImplementationOnce(() => {
      // Caller cancels exactly when the failed response arrives — the signal
      // is already aborted the moment the backoff sleep would start.
      controller.abort();
      return Promise.resolve(retryAfterResponse);
    });

    let settled = false;
    const guarded = driveFetch("https://www.googleapis.com/drive/v3/files", {
      signal: controller.signal,
    }).then(
      (v) => {
        settled = true;
        return v;
      },
      (e: unknown) => {
        settled = true;
        return e;
      },
    );
    // 1ms of fake time: enough for the response microtasks to run, nowhere
    // near the 32s Retry-After — the rejection must already have happened
    // with NO second fetch attempt queued behind the sleep.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const err = await guarded;
    expect(err).toBeInstanceOf(DOMException);
    expect(err).toMatchObject({ name: "AbortError" });
    expect(mockedFetch).toHaveBeenCalledTimes(1); // no doomed second attempt
  });

  // B02-1: abort arrives DURING the backoff sleep (the guard above only covers
  // an abort that already happened when the response resolved). The sleep must
  // be signal-aware so the loop exits at once instead of parking for the full
  // Retry-After (up to MAX_DELAY_MS = 32s) and then firing a doomed retry.
  it("aborts the backoff sleep immediately when the caller aborts mid-wait", async () => {
    const controller = new AbortController();
    const retryAfterResponse = {
      status: 500,
      ok: false,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "retry-after" ? "32" : null,
      },
      json: () => ({}),
    } as unknown as Response;
    mockedFetch.mockResolvedValue(retryAfterResponse);

    let settled = false;
    const guarded = driveFetch("https://www.googleapis.com/drive/v3/files", {
      signal: controller.signal,
    }).then(
      (v) => {
        settled = true;
        return v;
      },
      (e: unknown) => {
        settled = true;
        return e;
      },
    );
    // Let the retryable response resolve and the loop enter the 32s sleep.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);

    controller.abort();
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toBe(true); // not parked in the full 32s Retry-After
    const err = await guarded;
    expect(err).toMatchObject({ name: "AbortError" });
    expect(mockedFetch).toHaveBeenCalledTimes(1); // no doomed second attempt
  });

  // B02-1 (catch path): the network-error/timeout branch sleeps too — an abort
  // mid-wait must exit at once instead of parking for the exponential backoff.
  it("aborts the catch-path backoff sleep immediately when the caller aborts mid-wait", async () => {
    const controller = new AbortController();
    mockedFetch.mockRejectedValue(new Error("network down"));

    let settled = false;
    const guarded = driveFetch("https://www.googleapis.com/drive/v3/files", {
      signal: controller.signal,
    }).then(
      (v) => {
        settled = true;
        return v;
      },
      (e: unknown) => {
        settled = true;
        return e;
      },
    );
    // First attempt rejects as a network error; the loop enters the backoff sleep.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);

    controller.abort();
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toBe(true);
    const err = await guarded;
    expect(err).toMatchObject({ name: "AbortError" });
    expect(mockedFetch).toHaveBeenCalledTimes(1); // no doomed second attempt
  });

  // Variation guard: only a USER abort stops the retry chain. An AbortError
  // fired by our own merged timeout (caller signal still NOT aborted) must
  // keep retrying as a transient failure — otherwise the 1b fix would also
  // kill retry for genuine timeouts.
  it("still retries a self-generated timeout even when a caller signal exists (caller not aborted)", async () => {
    const controller = new AbortController();
    mockedFetch
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
      .mockResolvedValueOnce(makeResponse(200));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files", {
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
  });
});
