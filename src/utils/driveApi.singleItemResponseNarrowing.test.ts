import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFolder,
  deleteFile,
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

describe("single-item response narrowing", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("createFolder throws on a malformed body", async () => {
    mockedFetch.mockResolvedValueOnce(makeJsonResponse(200, {}));
    await expect(createFolder("tok", "Album", "root")).rejects.toThrow(
      /invalid response/,
    );
  });

  it("deleteFile throws on a malformed body", async () => {
    mockedFetch.mockResolvedValueOnce(makeJsonResponse(200, {}));
    await expect(deleteFile("tok", "f1")).rejects.toThrow(/invalid response/);
  });

  it("moveFile throws on a malformed body", async () => {
    mockedFetch
      .mockResolvedValueOnce(makeJsonResponse(200, { parents: ["root"] }))
      .mockResolvedValueOnce(makeJsonResponse(200, {}));
    await expect(moveFile("tok", "f1", "root", "target")).rejects.toThrow(
      /invalid response/,
    );
  });

  it("restoreFile throws on a malformed body", async () => {
    mockedFetch.mockResolvedValueOnce(makeJsonResponse(200, {}));
    await expect(restoreFile("tok", "f1")).rejects.toThrow(/invalid response/);
  });
});
