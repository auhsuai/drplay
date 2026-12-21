import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  searchFolders,
} from "./drivePagination";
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

describe("drivePagination malformed JSON body", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("searchFolders throws `Failed to search folders (malformed response)` when json() rejects", async () => {
    mockedFetch.mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: () => {
        throw new SyntaxError(
          "Unexpected token '<', \"<html>...\" is not valid JSON",
        );
      },
    } as unknown as Response);

    await expect(searchFolders("tok", "name contains 'foo'")).rejects.toThrow(
      "Failed to search folders (malformed response)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  // B02-2: `files` must be a real array — a 200 body with a non-array `files`
  // (server bug / truncated payload) must degrade to an empty page instead of
  // throwing a raw TypeError (number) or spreading garbage chars (string).
  it("ignores a non-array `files` field (number) instead of throwing a raw TypeError", async () => {
    mockedFetch.mockResolvedValueOnce(makeJsonResponse(200, { files: 7 }));

    await expect(searchFolders("tok", "name contains 'foo'")).resolves.toEqual(
      [],
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("ignores a string `files` field instead of pushing its characters", async () => {
    mockedFetch.mockResolvedValueOnce(makeJsonResponse(200, { files: "ab" }));

    await expect(searchFolders("tok", "name contains 'foo'")).resolves.toEqual(
      [],
    );
  });
});
