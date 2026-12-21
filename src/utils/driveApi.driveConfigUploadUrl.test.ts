import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  saveAppConfig,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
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

describe("driveConfig encodes config fileId in upload URL (P1-1 mirror)", () => {
  const weirdId = "abc/def?id x";
  const encodedId = encodeURIComponent(weirdId);

  beforeEach(() => {
    mockedFetch.mockReset();
    vi.clearAllMocks();
  });

  it("saveAppConfig PATCHes the existing config at an encoded upload path segment", async () => {
    mockedFetch
      .mockResolvedValueOnce(
        makeJsonResponse(200, { files: [{ id: weirdId }] }),
      ) // search finds existing config
      .mockResolvedValueOnce(makeResponse(200)); // PATCH upload

    await expect(saveAppConfig("tok-1", { a: 1 })).resolves.toBe(true);

    expect(fetchCallAt(0)[0]).toContain("spaces=appDataFolder");
    expect(fetchCallAt(1)[0]).toBe(
      `https://www.googleapis.com/upload/drive/v3/files/${encodedId}?uploadType=multipart`,
    );
  });

  it("saveAppConfig first save POSTs the standard query-only upload URL", async () => {
    mockedFetch
      .mockResolvedValueOnce(makeJsonResponse(200, { files: [] })) // search: no file yet
      .mockResolvedValueOnce(makeResponse(200)); // POST upload

    await expect(saveAppConfig("tok-1", { a: 1 })).resolves.toBe(true);

    expect(fetchCallAt(1)[0]).toBe(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
    );
  });
});
