import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAppConfig,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
import { fetchCallAt, makeJsonResponse } from "./driveApi.testUtils";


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

describe("driveConfig encodes config fileId in download URL (getAppConfig mirror)", () => {
  const weirdId = "abc/def?id x";
  const encodedId = encodeURIComponent(weirdId);

  beforeEach(() => {
    mockedFetch.mockReset();
    vi.clearAllMocks();
  });

  it("getAppConfig downloads the config at an encoded path segment", async () => {
    mockedFetch
      .mockResolvedValueOnce(
        makeJsonResponse(200, { files: [{ id: weirdId }] }),
      ) // search finds existing config
      .mockResolvedValueOnce(makeJsonResponse(200, { ok: true })); // alt=media download

    await expect(getAppConfig("tok-1")).resolves.toEqual({
      status: "found",
      config: { ok: true },
    });

    expect(fetchCallAt(0)[0]).toContain("spaces=appDataFolder");
    expect(fetchCallAt(1)[0]).toBe(
      `https://www.googleapis.com/drive/v3/files/${encodedId}?alt=media`,
    );
  });
});
