import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFolder,
  deleteFile,
  getFileParents,
  getFileName,
  moveFile,
  restoreFile,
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

describe("driveFiles malformed JSON body", () => {
  function makeNonJsonResponse(): Response {
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: () => {
        throw new SyntaxError(
          "Unexpected token 'n', \"not-json{\" is not valid JSON",
        );
      },
    } as unknown as Response;
  }

  beforeEach(() => {
    mockedFetch.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("createFolder throws `Failed to create folder (invalid response)` when json() rejects", async () => {
    mockedFetch.mockResolvedValueOnce(makeNonJsonResponse());

    await expect(createFolder("tok", "Album", "root")).rejects.toThrow(
      "Failed to create folder (invalid response)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("deleteFile throws `Failed to delete file (invalid response)` when json() rejects", async () => {
    mockedFetch.mockResolvedValueOnce(makeNonJsonResponse());

    await expect(deleteFile("tok", "f1")).rejects.toThrow(
      "Failed to delete file (invalid response)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("moveFile throws `Failed to move file (invalid response)` when the parents GET json() rejects", async () => {
    mockedFetch.mockResolvedValueOnce(makeNonJsonResponse());

    await expect(moveFile("tok", "f1", "root", "target")).rejects.toThrow(
      "Failed to move file (invalid response)",
    );
    // The GET failed to parse — the PATCH move request must not be fired.
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("moveFile throws `Failed to move file (invalid response)` when the move PATCH json() rejects", async () => {
    mockedFetch
      .mockResolvedValueOnce(makeJsonResponse(200, { parents: ["root"] }))
      .mockResolvedValueOnce(makeNonJsonResponse());

    await expect(moveFile("tok", "f1", "root", "target")).rejects.toThrow(
      "Failed to move file (invalid response)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  it("restoreFile throws `Failed to restore file (invalid response)` when json() rejects", async () => {
    mockedFetch.mockResolvedValueOnce(makeNonJsonResponse());

    await expect(restoreFile("tok", "f1")).rejects.toThrow(
      "Failed to restore file (invalid response)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("getFileParents throws `Failed to get file parents (invalid response)` when json() rejects", async () => {
    mockedFetch.mockResolvedValueOnce(makeNonJsonResponse());

    await expect(getFileParents("tok", "f1")).rejects.toThrow(
      "Failed to get file parents (invalid response)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("getFileName throws `Failed to get file name (invalid response)` when json() rejects", async () => {
    mockedFetch.mockResolvedValueOnce(makeNonJsonResponse());

    await expect(getFileName("tok", "f1")).rejects.toThrow(
      "Failed to get file name (invalid response)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});
