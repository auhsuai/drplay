import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAppConfig,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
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

describe("getAppConfig non-object JSON body (B02-3)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    vi.clearAllMocks();
  });

  it.each([
    { label: "array", body: [1, 2] },
    { label: "string", body: "abc" },
    { label: "number", body: 42 },
  ])(
    "reports failed/malformed when the downloaded config JSON is a non-object ($label)",
    async ({ body }) => {
      mockedFetch
        .mockResolvedValueOnce(
          makeJsonResponse(200, { files: [{ id: "file-1" }] }),
        ) // search finds the config file
        .mockResolvedValueOnce(makeJsonResponse(200, body)); // alt=media download

      await expect(getAppConfig("tok-1")).resolves.toEqual({
        status: "failed",
        reason: "malformed",
      });
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    },
  );
});
