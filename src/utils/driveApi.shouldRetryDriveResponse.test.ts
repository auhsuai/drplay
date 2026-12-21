import { describe, expect, it, vi } from "vitest";
import { shouldRetryDriveResponse } from "./driveApi";
import { makeResponse, makeRateLimitResponse } from "./driveApi.testUtils";


// Mock the auth-bound transport so we can simulate Drive API responses and
// exercise driveFetch's retry/backoff path without real network calls.
vi.mock("./apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock("./errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./errorLog")>()),
  captureError: vi.fn(),
}));


describe("shouldRetryDriveResponse", () => {
  it("returns true for 429 and 5xx statuses", async () => {
    expect(await shouldRetryDriveResponse(makeResponse(429), 0, 2)).toBe(true);
    expect(await shouldRetryDriveResponse(makeResponse(500), 0, 2)).toBe(true);
    expect(await shouldRetryDriveResponse(makeResponse(503), 0, 2)).toBe(true);
  });

  it("returns false for 2xx and non-retryable 4xx", async () => {
    expect(await shouldRetryDriveResponse(makeResponse(200), 0, 2)).toBe(false);
    expect(await shouldRetryDriveResponse(makeResponse(400), 0, 2)).toBe(false);
    expect(await shouldRetryDriveResponse(makeResponse(404), 0, 2)).toBe(false);
  });

  it("returns true for a 403 rate-limit body (rateLimitExceeded) while retries remain", async () => {
    expect(
      await shouldRetryDriveResponse(
        makeRateLimitResponse(403, "rateLimitExceeded"),
        0,
        2,
      ),
    ).toBe(true);
  });

  it("returns false for a 403 with a non-rate-limit reason (permission error)", async () => {
    expect(
      await shouldRetryDriveResponse(
        makeRateLimitResponse(403, "insufficientFilePermissions"),
        0,
        2,
      ),
    ).toBe(false);
  });

  it("never reads the 403 body on the final attempt (attempt >= maxRetries)", async () => {
    const clone = vi.fn(() => {
      throw new TypeError("body already used");
    });
    const response = {
      status: 403,
      ok: false,
      headers: { get: () => null },
      clone,
    } as unknown as Response;
    expect(await shouldRetryDriveResponse(response, 2, 2)).toBe(false);
    expect(clone).not.toHaveBeenCalled();
  });

  it("still reports 429 retryable on the final attempt — the caller decides exhausted behavior", async () => {
    expect(await shouldRetryDriveResponse(makeResponse(429), 2, 2)).toBe(true);
  });

  it("honors a caller-supplied status predicate (driveFetch's narrower whitelist)", async () => {
    const driveFetchWhitelist = (status: number): boolean =>
      status === 429 ||
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504;
    // 501 is retryable under driveFetch's 5xx range formula — the predicate
    // must preserve it.
    expect(
      await shouldRetryDriveResponse(
        makeResponse(501),
        0,
        4,
        driveFetchWhitelist,
      ),
    ).toBe(false);
    expect(await shouldRetryDriveResponse(makeResponse(501), 0, 4)).toBe(true);
  });
});
