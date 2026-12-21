import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAppConfig,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
import { captureError } from "./errorLog";
import { makeResponse, makeJsonResponse } from "./driveApi.testUtils";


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

describe("getAppConfig typed read result", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    vi.clearAllMocks();
  });

  // Only the LOGGED diagnostics are asserted: the Authorization header sent to
  // Drive legitimately contains the access token, nothing in captureError may.
  const expectNoTokenLeak = () => {
    const token = "tok-secret-123";
    for (const args of vi.mocked(captureError).mock.calls) {
      for (const arg of args) {
        expect(JSON.stringify(arg)).not.toContain(token);
      }
    }
  };

  it("reports found with the parsed config object", async () => {
    mockedFetch
      .mockResolvedValueOnce(
        makeJsonResponse(200, { files: [{ id: "file-1" }] }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse(200, { rootFolderId: "root-A", updatedAt: 7 }),
      );

    await expect(getAppConfig("tok-secret-123")).resolves.toEqual({
      status: "found",
      config: { rootFolderId: "root-A", updatedAt: 7 },
    });
    expectNoTokenLeak();
  });

  it("reports missing when the search succeeds but finds no config file", async () => {
    mockedFetch.mockResolvedValueOnce(makeJsonResponse(200, { files: [] }));

    await expect(getAppConfig("tok-secret-123")).resolves.toEqual({
      status: "missing",
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expectNoTokenLeak();
  });

  it("reports failed/search with the HTTP status when the search is non-ok", async () => {
    mockedFetch.mockResolvedValueOnce(makeResponse(403));

    await expect(getAppConfig("tok-secret-123")).resolves.toEqual({
      status: "failed",
      reason: "search",
      detail: "403",
    });
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: "get-config-search-failed (status=403)",
      }),
    );
    expectNoTokenLeak();
  });

  it("reports failed/download with the HTTP status when the download is non-ok", async () => {
    // A 5xx download is retried by driveFetch, so drive the bounded budget with
    // fake timers (the final response is what the read result reports).
    vi.useFakeTimers();
    try {
      mockedFetch
        .mockResolvedValueOnce(
          makeJsonResponse(200, { files: [{ id: "file-1" }] }),
        )
        .mockResolvedValue(makeResponse(500));

      const pending = getAppConfig("tok-secret-123");
      await vi.advanceTimersByTimeAsync(120_000);

      await expect(pending).resolves.toEqual({
        status: "failed",
        reason: "download",
        detail: "500",
      });
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          message: "get-config-download-failed (status=500)",
        }),
      );
      expectNoTokenLeak();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports failed/malformed when the body is not a plain object", async () => {
    mockedFetch
      .mockResolvedValueOnce(
        makeJsonResponse(200, { files: [{ id: "file-1" }] }),
      )
      .mockResolvedValueOnce(makeJsonResponse(200, [1, 2]));

    await expect(getAppConfig("tok-secret-123")).resolves.toEqual({
      status: "failed",
      reason: "malformed",
    });
    expectNoTokenLeak();
  });

  it("reports failed/network when the request throws a non-abort error", async () => {
    // driveFetch retries a transient network error, so drive the bounded retry
    // budget with fake timers instead of waiting out the real backoff.
    vi.useFakeTimers();
    try {
      mockedFetch.mockRejectedValue(new Error("network down"));

      const pending = getAppConfig("tok-secret-123");
      await vi.advanceTimersByTimeAsync(120_000);

      await expect(pending).resolves.toEqual({
        status: "failed",
        reason: "network",
      });
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          message: expect.stringContaining(
            "get-config-failed",
          ) as unknown as string,
        }),
      );
      expectNoTokenLeak();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports failed/aborted for a caller abort (no retry, no fault)", async () => {
    const controller = new AbortController();
    controller.abort();
    mockedFetch.mockImplementation((_url, opts) => {
      if (opts?.signal?.aborted) {
        return Promise.reject(new DOMException("aborted", "AbortError"));
      }
      return Promise.resolve(
        makeJsonResponse(200, { files: [{ id: "file-1" }] }),
      );
    });

    await expect(
      getAppConfig("tok-secret-123", controller.signal),
    ).resolves.toEqual({ status: "failed", reason: "aborted" });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expectNoTokenLeak();
  });
});
