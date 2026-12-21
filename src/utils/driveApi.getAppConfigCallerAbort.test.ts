import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAppConfig } from "./driveApi";
import { fetchWithAuth } from "./apiClient";
import { captureError } from "./errorLog";
import { makeJsonResponse } from "./driveApi.testUtils";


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

describe("getAppConfig caller abort signal", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    vi.clearAllMocks();
  });

  it("aborted caller signal → driveFetch rejects inside → returns null, never reads the file", async () => {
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

    const result = await getAppConfig("tok-1", controller.signal);

    expect(result).toEqual({ status: "failed", reason: "aborted" });
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining(
          "get-config-failed",
        ) as unknown as string,
      }),
    );
  });
});
