import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  driveFetch,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
import { makeResponse, makeRateLimitResponse, makeLegacyRateLimitResponse } from "./driveApi.testUtils";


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

describe("driveFetch retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("retries on 429 then 503 and returns the eventual 200", async () => {
    mockedFetch
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(503))
      .mockResolvedValueOnce(makeResponse(200));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(res.status).toBe(200);
  });

  it("retries on a network error and returns the eventual 200", async () => {
    mockedFetch
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(makeResponse(200));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
  });

  it("does NOT retry a non-retryable 4xx and returns it immediately", async () => {
    mockedFetch.mockResolvedValueOnce(makeResponse(404));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(404);
  });

  it("retries a 403 rate-limit (rateLimitExceeded) and returns the eventual 200", async () => {
    mockedFetch
      .mockResolvedValueOnce(makeRateLimitResponse(403, "rateLimitExceeded"))
      .mockResolvedValueOnce(makeResponse(200));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
  });

  it("retries a 403 rate-limit (userRateLimitExceeded) and returns the eventual 200", async () => {
    mockedFetch
      .mockResolvedValueOnce(
        makeRateLimitResponse(403, "userRateLimitExceeded"),
      )
      .mockResolvedValueOnce(makeResponse(200));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
  });

  it("still retries a 403 whose body uses the legacy top-level error.reason (no regression)", async () => {
    mockedFetch
      .mockResolvedValueOnce(
        makeLegacyRateLimitResponse(403, "rateLimitExceeded"),
      )
      .mockResolvedValueOnce(makeResponse(200));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
  });

  it("does NOT retry a 403 with a non-rate-limit reason (permission error)", async () => {
    mockedFetch.mockResolvedValueOnce(
      makeRateLimitResponse(403, "insufficientFilePermissions"),
    );

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(403);
  });

  it("does NOT retry a 403 when the body clone throws (body already consumed)", async () => {
    const consumed: Response = {
      status: 403,
      ok: false,
      headers: { get: () => null },
      clone: () => {
        throw new TypeError(
          "Failed to execute 'clone' on 'Response': body is already used",
        );
      },
    } as unknown as Response;
    mockedFetch.mockResolvedValueOnce(consumed);

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    await vi.advanceTimersByTimeAsync(64_000);
    const res = await p;

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(403);
  });

  it("honors Retry-After: 5 on a 503 → waits a full 5s before the retry", async () => {
    const retryAfterResponse = {
      status: 503,
      ok: false,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "retry-after" ? "5" : null,
      },
      json: () => ({}),
    } as unknown as Response;
    mockedFetch
      .mockResolvedValueOnce(retryAfterResponse)
      .mockResolvedValueOnce(makeResponse(200));

    const p = driveFetch("https://www.googleapis.com/drive/v3/files");
    // backoffDelay(0, "5") is deterministic (no jitter): 5000ms. At t=4000 the
    // retry must NOT have fired yet — only the original call.
    await vi.advanceTimersByTimeAsync(4000);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    const res = await p;
    expect(res.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });
});
