import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  saveAppConfig,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
import { captureError } from "./errorLog";
import { fetchCallAt, makeResponse, makeJsonResponse } from "./driveApi.testUtils";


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

describe("saveAppConfig search-failure guard (no blind POST)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    vi.clearAllMocks();
  });

  it("search fails (non-ok) → returns false WITHOUT POSTing a new file", async () => {
    mockedFetch
      .mockResolvedValueOnce(makeJsonResponse(400, {})) // search: non-ok
      .mockResolvedValueOnce(makeResponse(200)); // would-be upload — must NOT happen

    const saved = await saveAppConfig("tok-1", { a: 1 });

    expect(saved).toBe(false);
    // Only the search request happened — no upload call.
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(fetchCallAt(0)[0]).toContain("spaces=appDataFolder");
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: "config-search-failed, skip upload",
      }),
    );
  });
});
